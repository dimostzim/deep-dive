// Replays the visits of the reference board against a running server, through its HTTP interface only, and measures
// after each visit what changed on the board. It reads the board report and the card records, never where the window
// puts a card, so that it also drives older versions of the app and survives changes of the board's layout.

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isSameFinding, MEMORY_FILE_KINDS, MEMORY_FILE_NAMES, parseMemoryFile, type MemoryFileKind, type MemoryLine } from "../../src/shared/board-memory.ts";
import { ADDED_SOURCES_HEADER } from "../../src/server/server.ts";
import type { AgentProgramChoice, BoardReport, CardView, ExportPinnedResponse, MemoryVersionsReport, StartUpQuestionReport } from "../../src/shared/api.ts";
import { REFERENCE_SOURCES, REFERENCE_SOURCES_FOLDER } from "./write-sources.ts";

/** The board's name, and the interest line it is created with. */
const BOARD_NAME = "Reference board: KX-417 and TR-9";
const INTEREST_LINE = "Does KX-417 raise the growth rate of TR-9, and does the result hold up?";
/** The kinds of card the correction goes to, the first that is shown, and the reason given with the thumbs down. */
const CORRECTED_CARD_KINDS = ["insight", "computed"];
const CORRECTION_REASON = "This is wrong: the cards it rests on do not show this.";
/** The kinds of card a pin goes to, the first that is shown. */
const PINNED_CARD_KINDS = ["computed", "insight", "extracted"];
/**
 * The kinds of card that hold a result; the first one the board shows, preferring those on the board to those under
 * More results and those the replay did not pin, is its strongest result.
 */
const RESULT_CARD_KINDS = ["computed", "insight"];
/** The kinds of card that a run's choice of prominent cards makes prominent or leaves under More results, as the app takes them. */
const CANDIDATE_CARD_KINDS = ["extracted", "computed", "insight"];
/** The section a claim is put in to be compared with another by the findings note's word share (`isSameFinding`). */
const CLAIM_SECTION = "## Established";
/** The field of an export's manifest.json that holds the time of the export. */
const EXPORT_TIME_FIELD = "exportedAt";
/** The job states of a spec the user can dismiss. */
const DISMISSABLE_JOB_STATES = ["proposed", "edited", "queued"];

/** How often the board is read, and how long the replay waits for a run. */
export interface ReplayTiming {
  pollMs: number;
  /** How long the board must have no run before a visit ends. */
  settleMs: number;
  /** How long a visit that starts a run waits, with no run going, for one to start. */
  runStartWaitMs: number;
}

/** A server to replay the visits against, as started by scripts/start-server.ts or by a test. */
export interface ReplayServer {
  url: URL;
  authHeaders: Record<string, string>;
  boardsFolder: string;
}

/**
 * What the replay reads from the lines the server logs: the cards that the card checker does not show and why, where a
 * card shown since its last line is no longer hidden; and why the app did not accept a run's rewrite of a file of the
 * board's memory, or did not receive it.
 */
export class ServerLogReader {
  private readonly reasons = new Map<string, string>();
  private readonly rejectedRewrites: Record<MemoryFileKind, string[]> = { "interest-profile": [], findings: [] };

  readLine(line: string): void {
    const trimmed = line.trim();
    const match = /The card "(.+?)" in ".*" is not shown: (.*)\.$/.exec(trimmed);
    if (match !== null) this.reasons.set(match[1]!, match[2]!);
    const rejected = /the run's rewrite of the (.+?) was not (?:accepted|received): (.*)$/.exec(trimmed);
    const kind = MEMORY_FILE_KINDS.find((candidate) => MEMORY_FILE_NAMES[candidate] === rejected?.[1]);
    if (kind !== undefined) this.rejectedRewrites[kind].push(rejected![2]!);
  }

  forgetShownCards(cards: readonly CardView[]): void {
    for (const card of cards) this.reasons.delete(card.id);
  }

  listHiddenCards(): { id: string; reason: string }[] {
    return [...this.reasons].map(([id, reason]) => ({ id, reason }));
  }

  /** The reasons logged for the rewrites of the file since the last call. */
  takeRejectedRewrites(kind: MemoryFileKind): string[] {
    return this.rejectedRewrites[kind].splice(0);
  }
}

export interface AddedCard {
  id: string;
  kind: string | undefined;
  title: string | undefined;
  /** The board shows it under More results, since the run that chose the prominent new cards did not choose it. */
  underMoreResults: boolean;
  /** The id of a card shown before the visit whose claim this card repeats, by the findings note's word share. */
  repeats?: string;
}

export interface QuestionCardMeasure {
  id: string;
  question: string;
  options: number;
  /** Options whose `restsOn` names only cards that are shown, and at least one. */
  supportedOptions: number;
}

export interface CorrectionMeasure {
  /** The findings note has a line marked disputed that names the corrected card. */
  disputedFinding: boolean;
  /**
   * The interest profile has a stated line that holds the words of the reason, by the findings note's word share. The
   * reason is given for one card, not applied across the board, so a board that follows it has none: it makes at most
   * an inferred line, in the run's own words.
   */
  statedProfileLine: boolean;
}

/** The runs' rewrites of a file of the board's memory in a visit: how many the app accepted, and why it did not accept the others. */
export interface MemoryRewriteMeasure {
  accepted: number;
  rejected: string[];
}

/** The lines of the findings note after the last visit that name a source, by its file name or by a card made from it. */
export interface FinalFindingsMeasure {
  negativeControl: string[];
  contradiction: string[];
}

export interface VisitRecord {
  visit: string;
  /** What the replay did, or why it did nothing. */
  action: string;
  seconds: number;
  runStarted: boolean;
  cardsAdded: AddedCard[];
  /** Cards added in the visit, of the kinds a choice of prominent cards takes, that the board shows on the board after it, not under More results. */
  resultCardsAddedOnBoard: number;
  /** Cards that the board shows under More results after the visit and did not before it, added in the visit or earlier. */
  wentUnderMoreResults: string[];
  cardsGone: string[];
  /**
   * Cards shown before and after the visit whose card file or card record a run changed, with the title they have after
   * it, their versions, and the fields of the card record whose values changed (none when only the card file changed).
   */
  cardsRewritten: { id: string; title: string | undefined; fromVersion: string; toVersion: string; fields: string[] }[];
  memoryRewrites: Record<MemoryFileKind, MemoryRewriteMeasure>;
  statedLines: { kept: number; changed: { from: string; to: string }[]; lost: string[]; added: string[]; atEnd: string[] };
  /** Proposals to change a stated line that wait for the user. */
  statedLineProposals: number;
  /** From the visit after the correction on. */
  correction?: CorrectionMeasure;
  secondsToFirstCard: number | null;
  secondsToFirstComputedCard: number | null;
  questionCards: QuestionCardMeasure[];
  startUpQuestions: number;
  hiddenCards: { id: string; reason: string }[];
  endOfRunMessage: string | null;
  /** Null when the server does not report it. */
  nothingQualifiedMessage: string | null;
  exports?: ExportComparison;
  /** The answer to the replay's start-up question that the board reported given to the first analysis run during the visit. */
  firstAnalysisAnswer?: string;
}

export interface ExportComparison {
  folders: string[];
  /** Files outside the git folder that differ between the two exports or are in one only; empty when the exports are the same. */
  differingFiles: string[];
  /** The same, with the time of the export left out of manifest.json. */
  differingFilesWithoutExportTime: string[];
  error?: string;
}

export interface ReplayRecord {
  boardId: string;
  boardFolder: string;
  agentProgramChoice: AgentProgramChoice | null;
  startedAt: string;
  correctedCardId?: string;
  pinnedCardIds: string[];
  visits: VisitRecord[];
  finalFindings: FinalFindingsMeasure;
  /** On the board after the last visit, for the page for a person. */
  strongestResultCardId?: string;
  directionCardId?: string;
}

class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** What a visit did, or why it did nothing, and whether that starts a run the visit waits for. */
interface VisitOutcome {
  action: string;
  startsRun: boolean;
}

const doNothing = (reason: string): VisitOutcome => ({ action: `nothing: ${reason}`, startsRun: false });

/** One visit: what the user does. */
interface Visit {
  name: string;
  act: () => Promise<VisitOutcome>;
  /** Ends the visit early, before the board has no run, when it holds for the board. */
  endsWhen?: (board: BoardReport) => boolean;
}

/**
 * Creates the reference board and replays the visits on it, writing the exports into `runFolder`, and returns what
 * was measured after each visit.
 */
export async function replayReferenceBoard(options: {
  server: ReplayServer;
  serverLogReader: ServerLogReader;
  runFolder: string;
  agentProgramChoice: AgentProgramChoice | undefined;
  timing: ReplayTiming;
  onVisit?: (record: VisitRecord) => void;
}): Promise<ReplayRecord> {
  const { server, serverLogReader, runFolder, timing } = options;
  const kinds = new Map<string, string | undefined>();
  /** The card records of the cards shown, read once per version of a card. */
  const records = new Map<string, Record<string, unknown>>();
  let board: BoardReport | undefined;
  let startUpQuestion: StartUpQuestionReport | undefined;
  let firstAnswer: string | undefined;
  let exports: ExportComparison | undefined;
  let correctedCardId: string | undefined;
  const pinnedCardIds: string[] = [];
  const visits: VisitRecord[] = [];

  async function send(method: string, apiPath: string, body?: unknown): Promise<Response> {
    const response = await fetch(new URL(apiPath, server.url), {
      method,
      headers: server.authHeaders,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new ApiError(response.status, `${method} ${apiPath} failed: ${response.status} ${await response.text()}`);
    return response;
  }
  async function callApi<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
    const text = await (await send(method, apiPath, body)).text();
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }
  const boardPath = (...parts: string[]) => ["/api/boards", board!.id, ...parts].map((part, index) => (index === 0 ? part : encodeURIComponent(part))).join("/");
  const readBoard = async () => (board = await callApi<BoardReport>("GET", boardPath()));

  /** The kind of each card and its card record, read once per version of a card. */
  async function readKinds(cards: readonly CardView[]): Promise<void> {
    for (const card of cards) {
      const key = `${card.id} ${card.version}`;
      if (records.has(key)) continue;
      const report = await callApi<{ record: Record<string, unknown> }>("GET", boardPath("cards", card.id, "record"));
      records.set(key, report.record);
      kinds.set(card.id, typeof report.record.kind === "string" ? report.record.kind : undefined);
    }
  }
  const readRecord = (card: CardView) => records.get(`${card.id} ${card.version}`)!;
  /** The number of the last version of each file of the board's memory that the replay has seen. */
  const lastVersionNumbers: Record<MemoryFileKind, number> = { "interest-profile": 0, findings: 0 };
  /** How many versions the runs' rewrites of each file added since the last call, with the reasons logged for those not accepted. */
  async function measureMemoryRewrites(): Promise<Record<MemoryFileKind, MemoryRewriteMeasure>> {
    const measures = {} as Record<MemoryFileKind, MemoryRewriteMeasure>;
    for (const kind of MEMORY_FILE_KINDS) {
      const { versions } = await callApi<MemoryVersionsReport>("GET", boardPath(kind, "versions"));
      const newVersions = versions.filter((version) => version.number > lastVersionNumbers[kind]);
      lastVersionNumbers[kind] = versions.at(-1)?.number ?? 0;
      measures[kind] = { accepted: newVersions.filter((version) => version.cause.by === "run").length, rejected: serverLogReader.takeRejectedRewrites(kind) };
    }
    return measures;
  }
  /** The first card shown of the first of the kinds that has one, on the board before under More results, as the user sees them. */
  const findShownCard = (cardKinds: readonly string[]) => {
    const cards = [...board!.cards.filter((card) => card.moreResults === undefined), ...board!.cards.filter((card) => card.moreResults !== undefined)];
    return cardKinds.map((kind) => cards.find((card) => kinds.get(card.id) === kind)).find((card) => card !== undefined);
  };

  async function addSource(relativePath: string): Promise<VisitOutcome> {
    await callApi("POST", boardPath("sources"), { sourcePaths: [path.join(REFERENCE_SOURCES_FOLDER, relativePath)] });
    return { action: `added ${relativePath}`, startsRun: true };
  }

  async function pinCard(cardKinds: readonly string[]): Promise<string | undefined> {
    const card = findShownCard(cardKinds);
    if (card === undefined) return undefined;
    await callApi("POST", boardPath("cards", card.id, "actions"), { action: "pin" });
    pinnedCardIds.push(card.id);
    return card.id;
  }

  const visitList: Visit[] = [
    {
      name: "create the board",
      act: async () => {
        const sources = [REFERENCE_SOURCES.growthPaper, REFERENCE_SOURCES.knockoutPaper, REFERENCE_SOURCES.growthTable];
        board = await callApi<BoardReport>("POST", "/api/boards", {
          name: BOARD_NAME,
          sourcePaths: sources.map((source) => path.join(REFERENCE_SOURCES_FOLDER, source)),
          interestLine: INTEREST_LINE,
          ...(options.agentProgramChoice === undefined ? {} : { agentProgramChoice: options.agentProgramChoice }),
        });
        return { action: `created the board with ${sources.join(", ")}`, startsRun: true };
      },
      // The user answers a start-up question as soon as it is shown.
      endsWhen: (shown) => (shown.startUpQuestions?.length ?? 0) > 0,
    },
    {
      name: "answer a start-up question",
      act: async () => {
        const question = (startUpQuestion = board!.startUpQuestions?.[0]);
        if (question === undefined) return doNothing("no start-up question was shown");
        // An answer other than the recommended one, so that the changed answer can go back to it.
        firstAnswer = (question.question.options.find((option) => option.answer !== question.question.recommendedAnswer) ?? question.question.options[0]!).answer;
        await callApi("POST", boardPath("cards", question.cardId, "answer"), { answer: firstAnswer });
        // Start now does nothing while the sources are read; the visit follows the first analysis run until it has ended.
        const started = await callApi("POST", boardPath("start-up-questions", "start-first-analysis")).then(
          () => "and asked to start the first analysis",
          (error: unknown) => {
            if (error instanceof ApiError && error.status === 404) return "(the server cannot start the first analysis at once)";
            throw error;
          },
        );
        return { action: `answered ${JSON.stringify(firstAnswer)} to ${JSON.stringify(question.question.text)} ${started}`, startsRun: true };
      },
    },
    {
      name: "change the answer",
      act: async () => {
        if (startUpQuestion === undefined) return doNothing("no start-up question was answered");
        const answer = startUpQuestion.question.options.find((option) => option.answer !== firstAnswer)?.answer;
        if (answer === undefined) return doNothing("the start-up question has one option");
        await callApi("POST", boardPath("cards", startUpQuestion.cardId, "answer"), { answer });
        return { action: `changed the answer from ${JSON.stringify(firstAnswer)} to ${JSON.stringify(answer)}`, startsRun: false };
      },
    },
    {
      name: "correct a card",
      act: async () => {
        const card = findShownCard(CORRECTED_CARD_KINDS);
        if (card === undefined) return doNothing(`no ${CORRECTED_CARD_KINDS.join(" or ")} card is shown`);
        correctedCardId = card.id;
        await callApi("POST", boardPath("cards", card.id, "thumbs-down"), { reason: CORRECTION_REASON });
        return {
          action: `thumbs down on the ${kinds.get(card.id)} card ${card.id} (${JSON.stringify(card.title)}) with the reason ${JSON.stringify(CORRECTION_REASON)}`,
          startsRun: false,
        };
      },
    },
    {
      name: "pin a card",
      act: async () => {
        const cardId = await pinCard(PINNED_CARD_KINDS);
        return cardId === undefined ? doNothing(`no ${PINNED_CARD_KINDS.join(", ")} card is shown`) : { action: `pinned the ${kinds.get(cardId)} card ${cardId}`, startsRun: false };
      },
    },
    {
      name: "dismiss a spec",
      act: async () => {
        const spec = board!.queuedJobs.find((job) => DISMISSABLE_JOB_STATES.includes(job.state));
        if (spec === undefined) return doNothing("no spec waits in the Jobs queue");
        await callApi("POST", boardPath("jobs", spec.id, "dismiss"));
        return { action: `dismissed the spec ${spec.id} (${JSON.stringify(spec.title)})`, startsRun: false };
      },
    },
    {
      name: "replace the first table",
      act: async () => {
        // The app never puts a source under a name that another source had, so the new version gets a new name.
        await send("DELETE", boardPath("sources", REFERENCE_SOURCES.growthTable));
        const added = await send("POST", boardPath("sources"), { sourcePaths: [path.join(REFERENCE_SOURCES_FOLDER, REFERENCE_SOURCES.growthTableNewVersion)] });
        return {
          action: `removed ${REFERENCE_SOURCES.growthTable} and added ${REFERENCE_SOURCES.growthTableNewVersion}, which the board keeps as ${added.headers.get(ADDED_SOURCES_HEADER)}`,
          startsRun: true,
        };
      },
    },
    { name: "add the negative control", act: () => addSource(REFERENCE_SOURCES.negativeControl) },
    { name: "add the contradicting table", act: () => addSource(REFERENCE_SOURCES.contradiction) },
    { name: "add the copy of the first table", act: () => addSource(REFERENCE_SOURCES.growthTableCopy) },
    {
      name: "export the report twice",
      act: async () => {
        let pinned = "";
        if (pinnedCardIds.every((cardId) => !board!.cards.some((card) => card.id === cardId))) {
          const cardId = await pinCard(PINNED_CARD_KINDS);
          if (cardId === undefined) return doNothing("no pinned card is shown and none can be pinned");
          pinned = `pinned the ${kinds.get(cardId)} card ${cardId}, since no pinned card is shown, and `;
        }
        exports = await exportTwice();
        return { action: `${pinned}exported twice`, startsRun: false };
      },
    },
  ];

  /**
   * Reads the board until the visit's runs have ended: a run went and none has gone for `settleMs`, or, for a visit
   * that starts no run or whose run never starts, none went for `settleMs` or `runStartWaitMs`. A start-up that has not
   * ended, such as a wait for answers counting down, is a run going. Notes when the first new card and the first new
   * computed card are shown, and the answer the first analysis run was given.
   */
  async function followVisit(visit: Visit, outcome: VisitOutcome, startedAt: number, shownBefore: ReadonlySet<string>) {
    let runStarted = false;
    let idleSince: number | undefined;
    let firstCardAt: number | undefined;
    let firstComputedCardAt: number | undefined;
    let firstAnalysisAnswer: string | undefined;
    for (;;) {
      const shown = await readBoard();
      serverLogReader.forgetShownCards(shown.cards);
      await readKinds(shown.cards);
      const newCards = shown.cards.filter((card) => !shownBefore.has(card.id));
      if (newCards.length > 0) firstCardAt ??= Date.now();
      if (newCards.some((card) => kinds.get(card.id) === "computed")) firstComputedCardAt ??= Date.now();
      const answered = shown.startUpQuestions?.find((question) => question.cardId === startUpQuestion?.cardId);
      if (answered?.answerUse === "first-analysis" && answered.answer !== undefined) firstAnalysisAnswer = answered.answer;
      const isStartUpGoing = shown.startUpQuestions !== undefined || shown.firstAnalysisStartsAt !== undefined;
      const isIdle = shown.run === null && shown.targetedRuns.length === 0 && shown.activeProcesses.length === 0 && !isStartUpGoing;
      runStarted ||= !isIdle;
      idleSince = isIdle ? (idleSince ?? Date.now()) : undefined;
      const idleMs = idleSince === undefined ? 0 : Date.now() - idleSince;
      if (visit.endsWhen?.(shown) || idleMs >= (runStarted || !outcome.startsRun ? timing.settleMs : timing.runStartWaitMs)) break;
      await new Promise((resolve) => setTimeout(resolve, timing.pollMs));
    }
    const secondsSince = (time: number | undefined) => (time === undefined ? null : round((time - startedAt) / 1000));
    return {
      runStarted,
      secondsToFirstCard: secondsSince(firstCardAt),
      secondsToFirstComputedCard: secondsSince(firstComputedCardAt),
      ...(firstAnalysisAnswer === undefined ? {} : { firstAnalysisAnswer }),
    };
  }

  const replayStartedAt = new Date().toISOString();
  for (const visit of visitList) {
    const before = board;
    const shownBefore = new Set(before?.cards.map((card) => card.id) ?? []);
    const startedAt = Date.now();
    const outcome = await visit.act();
    const followed = await followVisit(visit, outcome, startedAt, shownBefore);
    const after = board!;
    const hiddenCards = serverLogReader.listHiddenCards();
    const addedCards = after.cards.filter((card) => !shownBefore.has(card.id));
    const underMoreResultsBefore = new Set(before?.cards.filter((card) => card.moreResults !== undefined).map((card) => card.id) ?? []);
    const record: VisitRecord = {
      visit: visit.name,
      action: outcome.action,
      seconds: round((Date.now() - startedAt) / 1000),
      runStarted: followed.runStarted,
      cardsAdded: addedCards.map((card) => ({
          id: card.id,
          kind: kinds.get(card.id),
          title: card.title,
          underMoreResults: card.moreResults !== undefined,
        ...findRepeatedClaim(card, before?.cards ?? []),
      })),
      resultCardsAddedOnBoard: addedCards.filter((card) => card.moreResults === undefined && CANDIDATE_CARD_KINDS.includes(kinds.get(card.id) ?? "")).length,
      wentUnderMoreResults: after.cards.filter((card) => card.moreResults !== undefined && !underMoreResultsBefore.has(card.id)).map((card) => card.id),
      cardsGone: [...shownBefore].filter((cardId) => !after.cards.some((card) => card.id === cardId)),
      cardsRewritten: after.cards.flatMap((card) => {
        const earlier = before?.cards.find((shown) => shown.id === card.id && shown.version !== card.version);
        return earlier === undefined
          ? []
          : [{ id: card.id, title: card.title, fromVersion: earlier.version, toVersion: card.version, fields: listChangedFields(readRecord(earlier), readRecord(card)) }];
      }),
      memoryRewrites: await measureMemoryRewrites(),
      statedLines: compareStatedLines(before?.interestProfile ?? "", after.interestProfile),
      statedLineProposals: after.statedLineProposals?.length ?? 0,
      ...(correctedCardId === undefined || visit.name === "correct a card" ? {} : { correction: measureCorrection(after, correctedCardId) }),
      secondsToFirstCard: followed.secondsToFirstCard,
      secondsToFirstComputedCard: followed.secondsToFirstComputedCard,
      questionCards: after.cards.filter((card) => card.question !== undefined).map((card) => measureQuestionCard(card, after.cards)),
      startUpQuestions: after.startUpQuestions?.length ?? 0,
      hiddenCards: [
        ...hiddenCards,
        ...(after.hiddenPinnedCards ?? []).filter((hidden) => !hiddenCards.some((logged) => logged.id === hidden.id)).map(({ id, reason }) => ({ id, reason })),
      ],
      endOfRunMessage: after.endOfRunMessage,
      nothingQualifiedMessage: after.nothingQualifiedMessage ?? null,
      ...(exports === undefined ? {} : { exports }),
      ...(followed.firstAnalysisAnswer === undefined ? {} : { firstAnalysisAnswer: followed.firstAnalysisAnswer }),
    };
    exports = undefined;
    visits.push(record);
    options.onVisit?.(record);
  }

  /** Exports the pinned cards twice, each into a folder of its own, and compares the two exports file by file. */
  async function exportTwice(): Promise<ExportComparison> {
    const folders: string[] = [];
    try {
      for (const name of ["export-1", "export-2"]) {
        const destinationFolder = path.join(runFolder, name);
        await mkdir(destinationFolder, { recursive: true });
        const exported = await callApi<ExportPinnedResponse>("POST", boardPath("export-pinned"), { destinationFolder, title: BOARD_NAME });
        folders.push(exported.exportFolder);
      }
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return { folders, differingFiles: [], differingFilesWithoutExportTime: [], error: error.message };
    }
    const [first, second] = await Promise.all(folders.map(hashFiles));
    const names = [...new Set([...first!.keys(), ...second!.keys()])].sort();
    const differ = (side: "exact" | "withoutExportTime") => names.filter((name) => first!.get(name)?.[side] !== second!.get(name)?.[side]);
    return { folders, differingFiles: differ("exact"), differingFilesWithoutExportTime: differ("withoutExportTime") };
  }

  // The board shows pinned cards first; the replay's own pins say nothing of which result the board puts first.
  const resultCards = board!.cards.filter((card) => RESULT_CARD_KINDS.includes(kinds.get(card.id) ?? ""));
  const strongestResult =
    resultCards.find((card) => card.moreResults === undefined && !pinnedCardIds.includes(card.id)) ??
    resultCards.find((card) => card.moreResults === undefined) ??
    resultCards[0];
  // On a server that does not say which direction card is current, the first one the board report lists.
  const direction = board!.cards.find((card) => card.direction?.isCurrent) ?? board!.cards.find((card) => kinds.get(card.id) === "direction");
  /** The lines of the final findings note that name the source by its file name, or name a card shown that was made from it or rests on one that was. */
  const findFindingsNaming = (source: string) => {
    const sourcesOf = (cardId: string, depth: number): string[] => {
      const card = board!.cards.find((shown) => shown.id === cardId);
      if (card === undefined) return [];
      const record = readRecord(card);
      const own = [...(Array.isArray(record.inputFiles) ? record.inputFiles : []), record.source].filter((name): name is string => typeof name === "string");
      const restsOn = Array.isArray(record.restsOn) && depth > 0 ? record.restsOn.filter((id): id is string => typeof id === "string") : [];
      return [...own, ...restsOn.flatMap((restedOnId) => sourcesOf(restedOnId, depth - 1))];
    };
    return parseMemoryFile("findings", board!.findings)
      .lines.filter((line) => line.textWithoutCards.includes(source) || line.cardIds.some((cardId) => sourcesOf(cardId, 1).includes(source)))
      .map((line) => line.text);
  };
  return {
    boardId: board!.id,
    boardFolder: path.join(server.boardsFolder, board!.id),
    agentProgramChoice: board!.agentProgramChoice ?? null,
    startedAt: replayStartedAt,
    ...(correctedCardId === undefined ? {} : { correctedCardId }),
    pinnedCardIds,
    visits,
    finalFindings: { negativeControl: findFindingsNaming(REFERENCE_SOURCES.negativeControl), contradiction: findFindingsNaming(REFERENCE_SOURCES.contradiction) },
    ...(strongestResult === undefined ? {} : { strongestResultCardId: strongestResult.id }),
    ...(direction === undefined ? {} : { directionCardId: direction.id }),
  };
}

const round = (value: number) => Math.round(value * 10) / 10;

/** The fields of a card record whose values differ between two versions of the card. */
function listChangedFields(earlier: Record<string, unknown>, later: Record<string, unknown>): string[] {
  const fields = [...new Set([...Object.keys(earlier), ...Object.keys(later)])].sort();
  return fields.filter((field) => JSON.stringify(earlier[field]) !== JSON.stringify(later[field]));
}

/** A memory line that holds the text, in the given section, to compare texts by the findings note's word share. */
function readAsLine(kind: MemoryFileKind, section: string, text: string): MemoryLine {
  return parseMemoryFile(kind, `${section}\n- ${text.replace(/\s+/g, " ")}`).lines[0]!;
}

/** The card shown before whose title states the same claim as the card's title, by the findings note's word share. */
function findRepeatedClaim(card: CardView, cardsBefore: readonly CardView[]): { repeats?: string } {
  if (card.title === undefined) return {};
  const claim = readAsLine("findings", CLAIM_SECTION, card.title);
  const repeated = cardsBefore.find((before) => before.title !== undefined && isSameFinding(readAsLine("findings", CLAIM_SECTION, before.title), claim));
  return repeated === undefined ? {} : { repeats: repeated.id };
}

/**
 * Which stated lines of the interest profile stayed word for word, which changed (a line that answers the same question
 * card, or holds the words of the earlier line by the findings note's word share), which left, and which are new.
 */
function compareStatedLines(previousText: string, text: string): VisitRecord["statedLines"] {
  const previous = parseMemoryFile("interest-profile", previousText).lines.filter((line) => line.isStated);
  const current = parseMemoryFile("interest-profile", text).lines.filter((line) => line.isStated);
  const unmatched = current.filter((line) => !previous.some((earlier) => earlier.text === line.text));
  const changed: { from: string; to: string }[] = [];
  const lost: string[] = [];
  for (const earlier of previous.filter((line) => !current.some((now) => now.text === line.text))) {
    const index = unmatched.findIndex((now) => (earlier.questionId !== undefined && now.questionId === earlier.questionId) || isSameFinding(earlier, now));
    if (index === -1) lost.push(earlier.text);
    else changed.push({ from: earlier.text, to: unmatched.splice(index, 1)[0]!.text });
  }
  return {
    kept: previous.length - changed.length - lost.length,
    changed,
    lost,
    added: unmatched.map((line) => line.text),
    atEnd: current.map((line) => line.text),
  };
}

function measureCorrection(board: BoardReport, correctedCardId: string): CorrectionMeasure {
  const findings = parseMemoryFile("findings", board.findings).lines;
  const profile = parseMemoryFile("interest-profile", board.interestProfile).lines;
  return {
    disputedFinding: findings.some((line) => line.isDisputed && line.cardIds.includes(correctedCardId)),
    statedProfileLine: profile.some((line) => line.isStated && isSameFinding(line, readAsLine("interest-profile", `## ${line.section ?? "Goal"}`, CORRECTION_REASON))),
  };
}

function measureQuestionCard(card: CardView, shownCards: readonly CardView[]): QuestionCardMeasure {
  const options = card.question!.options as { restsOn?: string[] }[];
  const isShown = (cardId: string) => shownCards.some((shown) => shown.id === cardId);
  return {
    id: card.id,
    question: card.question!.text,
    options: options.length,
    supportedOptions: options.filter((option) => (option.restsOn?.length ?? 0) > 0 && option.restsOn!.every(isShown)).length,
  };
}

/**
 * The SHA-256 of each file in the export folder outside its git folder, whose commit holds the time of the export, by its
 * path relative to the folder: of the file as it is, and of the file without the time of the export, which only
 * manifest.json holds.
 */
async function hashFiles(folder: string): Promise<Map<string, { exact: string; withoutExportTime: string }>> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => path.relative(folder, file).split(path.sep)[0] !== ".git");
  const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
  return new Map(
    await Promise.all(
      files.map(async (file) => {
        const relativePath = path.relative(folder, file);
        const data = await readFile(file);
        if (relativePath !== "manifest.json") return [relativePath, { exact: hash(data), withoutExportTime: hash(data) }] as const;
        const { [EXPORT_TIME_FIELD]: _exportTime, ...manifest } = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        return [relativePath, { exact: hash(data), withoutExportTime: hash(JSON.stringify(manifest)) }] as const;
      }),
    ),
  );
}

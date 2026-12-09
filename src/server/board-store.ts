// The board folder format. A board is one folder; everything the app knows about a board is read
// from that folder, so a board survives a restart and can be copied without the app.

import { constants } from "node:fs";
import { appendFile, copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BoardReport, BoardSummary, CardAction, CardView, CardWidth, CreateBoardRequest, RunReport } from "../shared/api.ts";

export const BOARD_FILE = "board.json";
export const SOURCES_FOLDER = "sources";
export const CARDS_FOLDER = "cards";
export const CARD_ORDER_FILE = "card-order.json";
export const INTEREST_PROFILE_FILE = "interest-profile.md";
export const INTERACTION_LOG_FILE = "interaction-log.jsonl";
export const REMOVED_CARDS_FILE = "removed-cards.json";
/** The cards shown when the last run started; the cards shown now that it does not list are New. */
export const CARDS_BEFORE_LAST_RUN_FILE = "cards-before-last-run.json";
const CARD_FILE_EXTENSION = ".html";
const CARD_RECORD_EXTENSION = ".json";
const CARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** A card file is complete when it ends with its closing html tag; one still being written does not. */
const CARD_FILE_END_PATTERN = /<\/html>\s*$/i;
/** A card file asks for its width with `<meta name="card-width" content="2">`; without it a card is 1 column wide. */
const CARD_WIDTH_META_NAME = "card-width";
const CARD_WIDTHS: readonly CardWidth[] = [1, 2, 3];
const META_TAG_PATTERN = /<meta\b[^>]*>/gi;
const ATTRIBUTE_PATTERN = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
// The Mac allows 255 bytes in a file name; this leaves room for the number added to a repeated name.
const MAX_FOLDER_NAME_BYTES = 200;

interface BoardFile {
  name: string;
  createdAt: string;
}

/** A line of the log of interactions about one card. */
interface CardInteraction {
  time: string;
  action: CardAction;
  cardId: string;
}

/** A line of the log of interactions holding a prompt the user sent for the whole board. */
interface PromptInteraction {
  time: string;
  action: "prompt";
  text: string;
}

interface CardRecordBase {
  agentProgram: string;
  model: string;
  date: string;
  followUpQuestion: string;
}

/** What is kept about where a card came from and how it was made, one JSON file per card. */
export type CardRecord = CardRecordBase &
  (
    | { kind: "extracted"; source: string; page: number; figure: string }
    | { kind: "computed"; code: string; inputFiles: string[]; packageVersions: Record<string, string> }
    | { kind: "insight"; restsOn: string[]; reasoning: string }
    | { kind: "suggestion"; reason: string; link: string }
  );

export class InvalidBoardRequest extends Error {}
export class BoardNotFound extends Error {}

export function cardFilePath(boardFolder: string, cardId: string): string {
  return path.join(boardFolder, CARDS_FOLDER, cardId + CARD_FILE_EXTENSION);
}

export function cardRecordPath(boardFolder: string, cardId: string): string {
  return path.join(boardFolder, CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION);
}

/** Records the cards shown now as the cards before the run that is starting, so that the cards this run makes are New. */
export async function writeCardsBeforeRun(boardFolder: string): Promise<void> {
  const cardIds = (await readShownCards(boardFolder)).map((card) => card.id);
  await writeFileWhole(path.join(boardFolder, CARDS_BEFORE_LAST_RUN_FILE), JSON.stringify(cardIds, null, 2) + "\n");
}

/**
 * Checks the card files, card records, card order and interest profile every `intervalMs`, and calls
 * `onChange` at the first check and whenever they changed since the last one, until the returned function is called.
 */
export function watchRunFiles(boardFolder: string, intervalMs: number, onChange: () => void): () => void {
  // File events on the Mac now and then brought no event for a finished card record; checking
  // sizes and change times does not miss one.
  let isWatching = true;
  let lastState: string | undefined;
  let isChecking = false;
  const check = async () => {
    if (isChecking) return;
    isChecking = true;
    try {
      const state = await readRunFilesState(boardFolder);
      if (isWatching && state !== lastState) onChange();
      lastState = state;
    } finally {
      isChecking = false;
    }
  };
  const timer = setInterval(() => {
    check().catch((error: unknown) => console.error(`Checking the files of the run in "${boardFolder}" failed:`, error));
  }, intervalMs);
  return () => {
    isWatching = false;
    clearInterval(timer);
  };
}

/** Returns the text of every prompt in the board's log of interactions, oldest first; lines that are not JSON objects are left out. */
export async function readPrompts(boardFolder: string): Promise<string[]> {
  return (await readInteractionLog(boardFolder))
    .split("\n")
    .map(parseJson)
    .flatMap((interaction) => (isJsonObject(interaction) && interaction.action === "prompt" && typeof interaction.text === "string" ? [interaction.text] : []));
}

export class BoardStore {
  readonly boardsFolder: string;
  /** The user's actions are recorded one after another, so that two quick actions cannot overwrite each other. */
  private recording: Promise<void> = Promise.resolve();

  constructor(boardsFolder: string) {
    this.boardsFolder = boardsFolder;
  }

  /** Lists the boards, newest first. A folder whose board file cannot be read is left out. */
  async listBoards(): Promise<BoardSummary[]> {
    const entries = await readdir(this.boardsFolder, { withFileTypes: true });
    const boards: (BoardSummary & { createdAt: string })[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !(await isFile(path.join(this.boardsFolder, entry.name, BOARD_FILE)))) continue;
      const board = await readBoardFile(path.join(this.boardsFolder, entry.name));
      if (board === undefined) {
        console.warn(`The board folder "${entry.name}" is left out: its ${BOARD_FILE} cannot be read.`);
        continue;
      }
      boards.push({ id: entry.name, name: board.name, createdAt: board.createdAt });
    }
    boards.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return boards.map(({ id, name }) => ({ id, name }));
  }

  /** Creates the board folder, copies the dropped files into it as sources and returns the board id. */
  async createBoard(request: CreateBoardRequest): Promise<string> {
    const name = request.name.trim();
    const folderName = name.replace(/[/\\:]/g, "-").replace(/^[.\s]+/, "");
    if (folderName === "") throw new InvalidBoardRequest("A board needs a name.");
    if (Buffer.byteLength(folderName) > MAX_FOLDER_NAME_BYTES) throw new InvalidBoardRequest("The board name is too long.");
    if (request.sourcePaths.length === 0) throw new InvalidBoardRequest("A board needs at least one dropped file.");
    await validateSourcePaths(request.sourcePaths);

    const id = await this.makeBoardFolder(folderName);
    const boardFolder = path.join(this.boardsFolder, id);
    try {
      await mkdir(path.join(boardFolder, SOURCES_FOLDER));
      await mkdir(path.join(boardFolder, CARDS_FOLDER));
      for (const sourcePath of request.sourcePaths) {
        await copyFile(sourcePath, path.join(boardFolder, SOURCES_FOLDER, path.basename(sourcePath)), constants.COPYFILE_EXCL);
      }
      const interestLine = request.interestLine.trim();
      await writeFile(path.join(boardFolder, INTEREST_PROFILE_FILE), interestLine === "" ? "" : interestLine + "\n");
      const board: BoardFile = { name, createdAt: new Date().toISOString() };
      await writeFile(path.join(boardFolder, BOARD_FILE), JSON.stringify(board, null, 2) + "\n");
    } catch (error) {
      await rm(boardFolder, { recursive: true, force: true });
      throw error;
    }
    return id;
  }

  /** Returns the folder of an existing board, refusing any id that is not a board folder in the boards folder. */
  async boardFolder(boardId: string): Promise<string> {
    const isFolderName = boardId !== "" && !boardId.startsWith(".") && !/[/\\]/.test(boardId);
    const boardFolder = path.join(this.boardsFolder, boardId);
    if (!isFolderName || !(await isFile(path.join(boardFolder, BOARD_FILE)))) {
      throw new BoardNotFound(`No board "${boardId}".`);
    }
    return boardFolder;
  }

  async readBoard(boardId: string, run: RunReport | null): Promise<BoardReport> {
    const boardFolder = await this.boardFolder(boardId);
    const board = await readBoardFile(boardFolder);
    if (board === undefined) throw new BoardNotFound(`The ${BOARD_FILE} of board "${boardId}" cannot be read.`);
    // An agent program may delete the interest profile before it writes it again; until then it is empty.
    const interestProfile = (await readTextFile(path.join(boardFolder, INTEREST_PROFILE_FILE))) ?? "";
    return { id: boardId, name: board.name, interestProfile, run, cards: await readShownCards(boardFolder) };
  }

  /** Returns the HTML of a card that is shown; a card that is not shown is not served. */
  async readCardHtml(boardId: string, cardId: string): Promise<string> {
    const boardFolder = await this.boardFolder(boardId);
    const card = await readShownCard(boardFolder, cardId, await readRemovedCards(boardFolder));
    if (card === undefined) throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
    return card.html;
  }

  /**
   * Writes the action on a shown card to the board's log of interactions at once, unless it changes
   * nothing, such as a pin on a pinned card. A thumbs down also adds the card to the list of removed
   * cards; the files of a removed card are kept.
   */
  async recordCardAction(boardId: string, cardId: string, action: CardAction): Promise<void> {
    const boardFolder = await this.boardFolder(boardId);
    return this.recordInOrder(async () => {
      const removedCardIds = await readRemovedCards(boardFolder);
      if ((await readShownCard(boardFolder, cardId, removedCardIds)) === undefined) {
        throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      }
      const logText = await readInteractionLog(boardFolder);
      const { pinnedCardIds, thumbsUpCardIds } = findPinnedAndThumbsUpCards(logText, boardFolder);
      const changesNothing =
        (action === "thumbs-up" && thumbsUpCardIds.has(cardId)) ||
        (action === "withdraw-thumbs-up" && !thumbsUpCardIds.has(cardId)) ||
        (action === "pin" && pinnedCardIds.includes(cardId)) ||
        (action === "unpin" && !pinnedCardIds.includes(cardId));
      if (changesNothing) return;

      const interaction: CardInteraction = { time: new Date().toISOString(), action, cardId };
      await appendToInteractionLog(boardFolder, logText, interaction);
      if (action === "thumbs-down") await writeRemovedCards(boardFolder, [...removedCardIds, cardId]);
    });
  }

  /** Writes a prompt for the whole board to the board's log of interactions at once. */
  async recordPrompt(boardId: string, text: string): Promise<void> {
    const promptText = text.trim();
    if (promptText === "") throw new InvalidBoardRequest("A prompt needs text.");
    const boardFolder = await this.boardFolder(boardId);
    return this.recordInOrder(async () => {
      const interaction: PromptInteraction = { time: new Date().toISOString(), action: "prompt", text: promptText };
      await appendToInteractionLog(boardFolder, await readInteractionLog(boardFolder), interaction);
    });
  }

  /** Replaces the interest profile with the user's edit, after the actions sent before it. */
  async writeInterestProfile(boardId: string, text: string): Promise<void> {
    const boardFolder = await this.boardFolder(boardId);
    return this.recordInOrder(() => writeFileWhole(path.join(boardFolder, INTEREST_PROFILE_FILE), text));
  }

  /** Records an action of the user after the actions sent before it. */
  private recordInOrder(record: () => Promise<void>): Promise<void> {
    const recorded = this.recording.then(record);
    // A refused action has already been reported to its caller and does not hold up the next one.
    this.recording = recorded.catch(() => {});
    return recorded;
  }

  private async makeBoardFolder(folderName: string): Promise<string> {
    for (let copy = 1; ; copy++) {
      const id = copy === 1 ? folderName : `${folderName} ${copy}`;
      try {
        await mkdir(path.join(this.boardsFolder, id));
        return id;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      }
    }
  }
}

async function validateSourcePaths(sourcePaths: string[]): Promise<void> {
  // The Mac's disk ignores case in file names, so "Data.csv" and "data.csv" would collide in sources/.
  const names = new Set<string>();
  for (const sourcePath of sourcePaths) {
    if (!path.isAbsolute(sourcePath) || !(await isFile(sourcePath))) {
      throw new InvalidBoardRequest(`"${sourcePath}" is not a file.`);
    }
    const name = path.basename(sourcePath);
    if (names.has(name.toLowerCase())) throw new InvalidBoardRequest(`Two dropped files are named "${name}".`);
    names.add(name.toLowerCase());
  }
}

/**
 * Returns the cards that are shown: the pinned cards, most recently pinned first, then the others in
 * the card order. Shown cards missing from the card order follow it, by id. Without a list of the
 * cards before the last run, no card is New.
 */
async function readShownCards(boardFolder: string): Promise<CardView[]> {
  const cardIds = (await readdir(path.join(boardFolder, CARDS_FOLDER)))
    .filter((fileName) => fileName.endsWith(CARD_FILE_EXTENSION))
    .map((fileName) => fileName.slice(0, -CARD_FILE_EXTENSION.length))
    .sort();
  const order = (await readCardIdList(boardFolder, CARD_ORDER_FILE)) ?? [];
  const cardsBeforeLastRun = await readCardIdList(boardFolder, CARDS_BEFORE_LAST_RUN_FILE);
  const { pinnedCardIds, thumbsUpCardIds } = findPinnedAndThumbsUpCards(await readInteractionLog(boardFolder), boardFolder);
  const removedCardIds = await readRemovedCards(boardFolder);
  const orderedIds = new Set([...pinnedCardIds, ...order, ...cardIds].filter((cardId) => cardIds.includes(cardId)));

  const cards: CardView[] = [];
  for (const cardId of orderedIds) {
    const card = await readShownCard(boardFolder, cardId, removedCardIds);
    if (card !== undefined) {
      cards.push({
        id: cardId,
        width: card.width,
        pinned: pinnedCardIds.includes(cardId),
        thumbsUp: thumbsUpCardIds.has(cardId),
        isNew: cardsBeforeLastRun !== undefined && !cardsBeforeLastRun.includes(cardId),
      });
    }
  }
  return cards;
}

/**
 * The one place that decides whether a card is shown: it needs a card file that ends with </html>, a
 * card record that is a JSON object, and a width of 1, 2 or 3 columns, and it must not be in the list
 * of removed cards.
 * Returns undefined for a card that is not shown.
 */
async function readShownCard(
  boardFolder: string,
  cardId: string,
  removedCardIds: string[],
): Promise<{ width: CardWidth; html: string } | undefined> {
  if (!CARD_ID_PATTERN.test(cardId) || removedCardIds.includes(cardId)) return undefined;
  const html = await readTextFile(cardFilePath(boardFolder, cardId));
  const recordText = await readTextFile(cardRecordPath(boardFolder, cardId));
  if (html === undefined || recordText === undefined || !CARD_FILE_END_PATTERN.test(html)) return undefined;
  const record = parseJson(recordText);
  if (!isJsonObject(record)) return undefined;

  const widthText = readMetaContent(html, CARD_WIDTH_META_NAME);
  const width = widthText === undefined ? 1 : CARD_WIDTHS.find((width) => String(width) === widthText.trim());
  if (width === undefined) {
    console.warn(`The card "${cardId}" in "${boardFolder}" is not shown: it asks for width "${widthText}", not 1, 2 or 3.`);
    return undefined;
  }
  return { width, html };
}

/** Returns the size and change time of the card order, the interest profile and every file in the cards folder, as one text. */
async function readRunFilesState(boardFolder: string): Promise<string> {
  const cardsFolder = path.join(boardFolder, CARDS_FOLDER);
  const cardFileNames = (await readdir(cardsFolder)).sort();
  const filePaths = [
    path.join(boardFolder, CARD_ORDER_FILE),
    path.join(boardFolder, INTEREST_PROFILE_FILE),
    ...cardFileNames.map((name) => path.join(cardsFolder, name)),
  ];
  const fileStates = await Promise.all(
    filePaths.map(async (filePath) => {
      try {
        const { size, mtimeMs } = await stat(filePath);
        return `${filePath} ${size} ${mtimeMs}`;
      } catch (error) {
        if (isMissingFileError(error)) return `${filePath} missing`;
        throw error;
      }
    }),
  );
  return fileStates.join("\n");
}

/** Reads a file that holds a JSON list of card ids; one that is missing, or is not such a list, counts as missing. */
async function readCardIdList(boardFolder: string, fileName: string): Promise<string[] | undefined> {
  const listText = await readTextFile(path.join(boardFolder, fileName));
  if (listText === undefined) return undefined;
  const cardIds = parseJson(listText);
  if (!isCardIdList(cardIds)) {
    console.warn(`The ${fileName} in "${boardFolder}" is not a JSON list of card ids; it counts as missing.`);
    return undefined;
  }
  return cardIds;
}

/**
 * Reads the list of removed cards. The server adds to it, and a run may take a card out of it to bring
 * the card back; a list that cannot be read is an error, so that removed cards never come back by accident.
 */
async function readRemovedCards(boardFolder: string): Promise<string[]> {
  const removedText = await readTextFile(path.join(boardFolder, REMOVED_CARDS_FILE));
  if (removedText === undefined) return [];
  const removed = parseJson(removedText);
  if (!isCardIdList(removed)) throw new Error(`The ${REMOVED_CARDS_FILE} in "${boardFolder}" is not a JSON list of card ids.`);
  return removed;
}

async function writeRemovedCards(boardFolder: string, cardIds: string[]): Promise<void> {
  await writeFileWhole(path.join(boardFolder, REMOVED_CARDS_FILE), JSON.stringify(cardIds, null, 2) + "\n");
}

/** Writes the file whole and then renames it into place, so that no read and no interrupted write meets half a file. */
async function writeFileWhole(filePath: string, text: string): Promise<void> {
  await writeFile(filePath + ".tmp", text);
  await rename(filePath + ".tmp", filePath);
}

async function readInteractionLog(boardFolder: string): Promise<string> {
  return (await readTextFile(path.join(boardFolder, INTERACTION_LOG_FILE))) ?? "";
}

/** Appends one line to the log of interactions, whose text now is `logText`. */
async function appendToInteractionLog(boardFolder: string, logText: string, interaction: CardInteraction | PromptInteraction): Promise<void> {
  // A last line without a line break, from an interrupted write or an edit by hand, keeps its own line.
  const lineBreak = logText === "" || logText.endsWith("\n") ? "" : "\n";
  await appendFile(path.join(boardFolder, INTERACTION_LOG_FILE), lineBreak + JSON.stringify(interaction) + "\n");
}

/**
 * Replays the log of interactions into the pinned cards, most recently pinned first, and the cards
 * with a thumbs up. A thumbs down takes away the card's pin and thumbs up, so a card brought back
 * starts without them.
 */
function findPinnedAndThumbsUpCards(logText: string, boardFolder: string): { pinnedCardIds: string[]; thumbsUpCardIds: Set<string> } {
  let pinnedCardIds: string[] = [];
  const thumbsUpCardIds = new Set<string>();
  for (const line of logText.split("\n").filter((line) => line !== "")) {
    const interaction = parseJson(line);
    if (!isJsonObject(interaction)) {
      console.warn(`A line of the ${INTERACTION_LOG_FILE} in "${boardFolder}" is not a JSON object and is left out: ${line}`);
      continue;
    }
    const { action, cardId } = interaction as Partial<CardInteraction>;
    // A line about no card changes no pin and no thumbs up.
    if (typeof cardId !== "string") continue;
    if (action === "pin") pinnedCardIds = [cardId, ...pinnedCardIds.filter((pinnedId) => pinnedId !== cardId)];
    if (action === "unpin" || action === "thumbs-down") pinnedCardIds = pinnedCardIds.filter((pinnedId) => pinnedId !== cardId);
    if (action === "thumbs-up") thumbsUpCardIds.add(cardId);
    if (action === "withdraw-thumbs-up" || action === "thumbs-down") thumbsUpCardIds.delete(cardId);
  }
  return { pinnedCardIds, thumbsUpCardIds };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCardIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((cardId) => typeof cardId === "string");
}

/** Returns the content of the first meta tag with this name, with its attributes in any order. */
function readMetaContent(html: string, name: string): string | undefined {
  for (const [tag] of html.matchAll(META_TAG_PATTERN)) {
    const attributes = new Map(
      [...tag.matchAll(ATTRIBUTE_PATTERN)].map((match) => [match[1]!.toLowerCase(), match[2] ?? match[3] ?? match[4] ?? ""]),
    );
    if (attributes.get("name") === name) return attributes.get("content") ?? "";
  }
  return undefined;
}

/** Reads the board file, or returns undefined when it is not a JSON object with a name and a creation time. */
async function readBoardFile(boardFolder: string): Promise<BoardFile | undefined> {
  const board = parseJson(await readFile(path.join(boardFolder, BOARD_FILE), "utf8"));
  if (typeof board !== "object" || board === null || !("name" in board) || !("createdAt" in board)) return undefined;
  if (typeof board.name !== "string" || typeof board.createdAt !== "string") return undefined;
  return { name: board.name, createdAt: board.createdAt };
}

/** Parses JSON written by an agent program or the user, returning undefined when it is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function readTextFile(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

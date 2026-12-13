// Exports pinned cards of a board into a clean, self-contained, reproducible repository and scientific report.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Parser as CommonMarkParser, type Node as CommonMarkNode } from "commonmark";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import {
  MAX_USER_CARD_IMAGE_BYTES,
  type BoardReport,
  type CardView,
  type ExportPackageConflict,
  type ExportPinnedRequest,
  type ExportPinnedResponse,
  type ExportSkippedPackage,
  type UserCardImageMimeType,
} from "../shared/api.ts";
import { FINDINGS_SECTIONS_WITH_CARDS, parseMemoryFile, type MemoryLine } from "../shared/board-memory.ts";
import { listCardSources, readCardRecordFields, type CardRecordFields } from "../shared/card-record.ts";
import {
  BOARD_FILE,
  CARDS_FOLDER,
  copyConfinedFileToPath,
  hashCardVersion,
  isSafePathSegment,
  isValidCardId,
  listConfinedDirectoryEntries,
  readAcceptedMemorySnapshot,
  readCheckedCards,
  listCardsRestedOn,
  readConfinedFileResult,
  readRemadeCardMarks,
  readSourceVersionsAtRunStart,
  SOURCES_FOLDER,
  verifyConfinedPath,
} from "./board-store.ts";
import { createFigureStylePythonModule, FIGURE_STYLE_MODULE, namesFigureStyleModule } from "./figure-style.ts";
import { findWorkingGit, type GitLookup } from "./git-program.ts";
import { findSpecRunFolderOfScript, isCompiledPythonFile, readSpecRunOutputs, SPEC_RUN_RESULTS_FOLDER } from "./job-store.ts";
import { writeLineOfOrigin } from "./line-of-origin.ts";
import { PYTHON_VERSION } from "./python-environment.ts";
import { ExportSynthesisSecurityError, type ExportSynthesisCard, type ExportSynthesisResult } from "./run-controller.ts";
import {
  createExportReportInstruction,
  EXPORT_DISCUSSION_PART,
  EXPORT_INTRODUCTION_PART,
  MAX_SOURCE_LINE_WORDS,
  EXPORT_SUMMARY_PART,
  type ExportCardBrief,
  type ExportReportPart,
} from "./run-instruction.ts";
import { InvalidUserCardRequest, matchesRasterMagicBytes, validateAndNormalizeSvg } from "./user-card.ts";

const execFileAsync = promisify(execFile);

const MAX_TITLE_LENGTH = 500;
const MAX_NOTES_LENGTH = 100_000;
const MAX_CARD_FILE_BYTES = 32 * 1024 * 1024;
const MAX_EXPORT_STEM_LENGTH = 80;
const GIT_TIMEOUT_MS = 30_000;
const INITIAL_COMMIT_MESSAGE = "initial export of pinned deep dive cards";
const GIT_NOT_INSTALLED_WARNING = "git is not installed; the files were exported without a git repository.";
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const SAFE_PEP508_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const SAFE_VERSION_VALUE = /^[A-Za-z0-9._+-]+$/;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>\n';
const MACOS_ROOT_SYMLINK_SEGMENTS = new Set(["var", "tmp", "etc"]);
/**
 * Script stems reserved so exported card scripts can never collide with run_all.py, figure_style.py,
 * or shadow Python standard library modules when PYTHONPATH=scripts is set.
 */
const RESERVED_SCRIPT_STEMS: ReadonlySet<string> = new Set([
  "run_all",
  FIGURE_STYLE_MODULE.toLowerCase(),
  "abc",
  "antigravity",
  "argparse",
  "array",
  "ast",
  "asyncio",
  "atexit",
  "base64",
  "bdb",
  "binascii",
  "bisect",
  "builtins",
  "bz2",
  "calendar",
  "cmath",
  "cmd",
  "code",
  "codecs",
  "codeop",
  "collections",
  "colorsys",
  "compileall",
  "concurrent",
  "configparser",
  "contextlib",
  "contextvars",
  "copy",
  "copyreg",
  "cprofile",
  "csv",
  "ctypes",
  "curses",
  "dataclasses",
  "datetime",
  "dbm",
  "decimal",
  "difflib",
  "dis",
  "doctest",
  "email",
  "encodings",
  "ensurepip",
  "enum",
  "errno",
  "faulthandler",
  "fcntl",
  "filecmp",
  "fileinput",
  "fnmatch",
  "fractions",
  "ftplib",
  "functools",
  "gc",
  "genericpath",
  "getopt",
  "getpass",
  "gettext",
  "glob",
  "graphlib",
  "grp",
  "gzip",
  "hashlib",
  "heapq",
  "hmac",
  "html",
  "http",
  "idlelib",
  "imaplib",
  "importlib",
  "inspect",
  "io",
  "ipaddress",
  "itertools",
  "json",
  "keyword",
  "linecache",
  "locale",
  "logging",
  "lzma",
  "mailbox",
  "marshal",
  "math",
  "mimetypes",
  "mmap",
  "modulefinder",
  "msvcrt",
  "multiprocessing",
  "netrc",
  "nt",
  "ntpath",
  "nturl2path",
  "numbers",
  "opcode",
  "operator",
  "optparse",
  "os",
  "pathlib",
  "pdb",
  "pickle",
  "pickletools",
  "pkgutil",
  "platform",
  "plistlib",
  "poplib",
  "posix",
  "posixpath",
  "pprint",
  "profile",
  "pstats",
  "pty",
  "pwd",
  "py_compile",
  "pyclbr",
  "pydoc",
  "pydoc_data",
  "pyexpat",
  "queue",
  "quopri",
  "random",
  "re",
  "readline",
  "reprlib",
  "resource",
  "rlcompleter",
  "runpy",
  "sched",
  "secrets",
  "select",
  "selectors",
  "shelve",
  "shlex",
  "shutil",
  "signal",
  "site",
  "smtplib",
  "socket",
  "socketserver",
  "sqlite3",
  "sre_compile",
  "sre_constants",
  "sre_parse",
  "ssl",
  "stat",
  "statistics",
  "string",
  "stringprep",
  "struct",
  "subprocess",
  "symtable",
  "sys",
  "sysconfig",
  "syslog",
  "tabnanny",
  "tarfile",
  "tempfile",
  "termios",
  "test",
  "textwrap",
  "this",
  "threading",
  "time",
  "timeit",
  "tkinter",
  "token",
  "tokenize",
  "tomllib",
  "trace",
  "traceback",
  "tracemalloc",
  "tty",
  "turtle",
  "turtledemo",
  "types",
  "typing",
  "unicodedata",
  "unittest",
  "urllib",
  "uuid",
  "venv",
  "warnings",
  "wave",
  "weakref",
  "webbrowser",
  "winreg",
  "winsound",
  "wsgiref",
  "xml",
  "xmlrpc",
  "zipapp",
  "zipfile",
  "zipimport",
  "zlib",
  "zoneinfo",
]);

const MIME_TO_EXTENSION: Readonly<Record<string, { ext: string; canonicalMime: UserCardImageMimeType }>> = {
  "image/png": { ext: "png", canonicalMime: "image/png" },
  "image/jpeg": { ext: "jpg", canonicalMime: "image/jpeg" },
  "image/jpg": { ext: "jpg", canonicalMime: "image/jpeg" },
  "image/webp": { ext: "webp", canonicalMime: "image/webp" },
  "image/svg+xml": { ext: "svg", canonicalMime: "image/svg+xml" },
};

export class InvalidExportRequest extends Error {}
export class ExportAbortedError extends Error {}

export interface ExportPinnedOptions {
  boardId: string;
  boardFolder: string;
  /** Optional parent boards folder to refuse as an export destination (defaults to boardFolder's parent when its basename matches boardId). */
  boardsFolder?: string;
  boardReport: BoardReport;
  appDataFolder: string;
  request: ExportPinnedRequest;
  /** Asks for the narrative report, giving the writer the copies of the cards, the interest profile and the sources (by their paths) that the export holds. */
  synthesizeNarrative?: (
    instruction: string,
    pinnedCards: readonly ExportSynthesisCard[],
    interestProfile: string,
    sourcePaths: readonly string[],
  ) => Promise<ExportSynthesisResult>;
  signal?: AbortSignal;
  /** Optional PATH/env override (used in tests to verify git hook isolation and missing-git fallback). */
  gitEnv?: NodeJS.ProcessEnv;
  /** How a working git is found; by default on the PATH of `gitEnv` or of the app. */
  gitLookup?: GitLookup;
  date?: Date;
}

interface ExtractedFigure {
  /** Export-relative path, e.g. `figures/growth-curves.svg`. */
  relativePath: string;
  bytes: Buffer;
}

interface OmittedFigure {
  cardId: string;
  reason: string;
}

interface PreparedPinnedCard {
  view: CardView;
  record: Record<string, unknown>;
  fields: CardRecordFields;
  title: string;
  paragraphs: string[];
  summary: string;
  lineOfOrigin: string;
  figures: ExtractedFigure[];
  omittedFigures: OmittedFigure[];
  /** Disk file names inside `sources/` referenced by this card. */
  referencedSources: string[];
  /** Export-relative script path (`scripts/<stem>.py`) of the card's code, set only for a computed card whose spec run scripts are not exported in its place. */
  scriptPath?: string;
  scriptContent?: string;
  /** The spec run scripts that made the card, at their paths in the board folder, in the order they run. */
  specScripts?: string[];
  /** Why the export cannot run the spec run scripts that made the card. */
  incomplete?: string;
}

/** A finding in the report. */
interface ReportFinding {
  /** The heading of the part of the agent's text that writes it up, such as "Result 2". */
  partHeading: string;
  /** The finding without its marks and card ids. */
  text: string;
  /** The finding as the findings note holds it, with its card ids. */
  noteText: string;
  /** The pinned cards it names, in its order; a direction card among them is shown under Conclusion and next steps. */
  cards: PreparedPinnedCard[];
  /** The cards it names that are not in the export. */
  unpinnedCardIds: string[];
  /** What changed in those cards since the finding was written, one sentence each. */
  changesSinceFinding: string[];
}

/** What goes into each section of the report that comes from the board's memory and its pinned cards. */
interface FindingsReport {
  /** The Goal of the interest profile; empty when it has none. */
  question: string;
  results: ReportFinding[];
  negativeResults: ReportFinding[];
  /** Pinned cards that no finding in the report names, other than direction cards, in board order. */
  otherCards: PreparedPinnedCard[];
  /** Every pinned direction card, in board order. */
  directionCards: PreparedPinnedCard[];
  /** True when the board has a current direction card and the export does not hold it. */
  isCurrentDirectionLeftOut: boolean;
  /** By pinned card: the line that says which remade cards it rests on, for a card the board marks so. */
  remadeLines: Map<PreparedPinnedCard, string>;
  /** By pinned card: a line for each disputed finding of the findings note that names it. */
  disputedLines: Map<PreparedPinnedCard, string[]>;
  openQuestions: string[];
  /** Findings of the note that are not in the report. */
  notIncluded: MemoryLine[];
  /** Every pinned card, in the order it appears in the report. */
  cardsInOrder: PreparedPinnedCard[];
  /** The figure number of every pinned card with a picture, counted in the order the cards appear. */
  figureNumbers: Map<PreparedPinnedCard, number>;
}

/** A source in the export, as the Sources section of the report identifies it. */
interface ReportSource {
  /** Its file name in the sources folder. */
  name: string;
  /** The SHA-256 of its contents, as the board takes the digest of a source. */
  digest: string;
  /** The link of the suggestion card it was added from, while the board holds that card. */
  link?: string;
}

interface MergedPackages {
  requiresPython: string;
  pythonVersions: Record<string, string>;
  /** Normalized package name -> selected version (from first pinned card in board order). */
  packages: Record<string, string>;
  /** Normalized package name -> cards that declared it. */
  packageCards: Record<string, string[]>;
  conflicts: ExportPackageConflict[];
  /** Non-standard packageVersions entries omitted from requirements.txt / pyproject.toml, recorded transparently. */
  skippedPackages: ExportSkippedPackage[];
}

/** Converts a report title into a safe lowercase directory slug. */
export function makeExportSlug(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug === "" ? "deep-dive-export" : slug;
}

/**
 * Exports all pinned cards on a board into a dedicated new subfolder inside `destinationFolder`.
 * Performs strictly confined reads from `boardFolder`, never overwrites existing files, and
 * optionally runs the active agent program inside `boardFolder` to synthesize a narrative report.
 */
export async function exportPinnedCards(options: ExportPinnedOptions): Promise<ExportPinnedResponse> {
  const { boardId, boardFolder, boardReport, appDataFolder, request, synthesizeNarrative, signal, gitEnv, gitLookup } = options;
  const now = options.date ?? new Date();

  checkSomePinnedCardIsShown(boardReport);
  const pinnedViews = boardReport.cards.filter((card) => card.pinned);

  const rawTitle = toWellFormedString(request.title === undefined ? boardReport.name : request.title)
    .replace(/[\r\n]+/g, " ")
    .trim();
  const title = rawTitle === "" ? toWellFormedString(boardReport.name).replace(/[\r\n]+/g, " ").trim() || boardId : rawTitle;
  if (title.length > MAX_TITLE_LENGTH) {
    throw new InvalidExportRequest(`The report title must be at most ${MAX_TITLE_LENGTH} characters.`);
  }

  const notes = toWellFormedString(request.notes ?? "").replace(/\r\n?/g, "\n").trim();
  if (notes.length > MAX_NOTES_LENGTH) {
    throw new InvalidExportRequest(`Research notes must be at most ${MAX_NOTES_LENGTH} characters.`);
  }

  const initGit = request.initGit ?? true;
  const synthesizeReport = request.synthesizeReport ?? false;

  const forbiddenFolders = [boardFolder, appDataFolder];
  if (options.boardsFolder !== undefined) {
    forbiddenFolders.push(options.boardsFolder);
  } else {
    const resolvedBoard = path.resolve(boardFolder);
    if (path.basename(resolvedBoard) === boardId) {
      forbiddenFolders.push(path.dirname(resolvedBoard));
    }
  }
  const verifiedDest = await validateExportDestinationFolder(request.destinationFolder, forbiddenFolders);
  const realDest = verifiedDest.realDest;
  const boardMetadata = await readConfinedBoardMetadata(boardFolder, boardReport.name);
  const { interestProfile, findings } = await readAcceptedMemorySnapshot(boardFolder, appDataFolder);
  const sourceIndex = await indexConfinedSources(boardFolder);

  const slug = makeExportSlug(title);
  const stagingDir = await createPrivateExportStagingDir(appDataFolder);
  const frozenDir = await createPrivateExportStagingDir(appDataFolder);
  let exportFolder: string | undefined;

  try {
    const sourcesDir = path.join(stagingDir, "sources");
    const scriptsDir = path.join(stagingDir, "scripts");
    const figuresDir = path.join(stagingDir, "figures");
    await Promise.all([mkdir(sourcesDir), mkdir(scriptsDir), mkdir(figuresDir)]);

    // Everything the export holds comes from these copies, made and checked before the report text is asked for.
    const frozen = await freezePinnedCards(boardFolder, appDataFolder, pinnedViews, sourceIndex, frozenDir);
    const frozenCards = frozen.frozenCards;
    const leftOutCards = [
      ...(boardReport.hiddenPinnedCards ?? []).map(({ id, title, reason }) => ({ id, title: title ?? id, reason })),
      ...frozen.leftOutCards,
    ];
    if (frozenCards.size === 0) throw describeNoShownPinnedCard(leftOutCards);
    await moveFrozenFilesIntoExport(frozenDir, stagingDir, frozenCards.values());

    const usedScriptStems = new Set<string>(RESERVED_SCRIPT_STEMS);
    const usedFigureNames = new Set<string>();
    const preparedCards = pinnedViews
      .filter((view) => frozenCards.has(view.id))
      .map((view) => preparePinnedCard(view, frozenCards.get(view.id)!, usedScriptStems, usedFigureNames));

    const allOmittedFigures: OmittedFigure[] = preparedCards.flatMap((card) => card.omittedFigures);
    const mergedPackages = mergePackageVersions(preparedCards);
    const exportedSources = [...new Set(preparedCards.flatMap((card) => card.referencedSources))].sort((a, b) => a.localeCompare(b));
    const computedCards = preparedCards.filter((card) => card.scriptPath !== undefined || card.specScripts !== undefined);
    // The scripts run_all.py runs, by their paths in the export: each card's own, in board order, a spec run script once.
    const runAllScripts = [...new Set(computedCards.flatMap((card) => card.specScripts ?? [card.scriptPath!]))];
    const isCurrentDirectionLeftOut =
      boardReport.cards.some((card) => card.direction?.isCurrent === true) && !preparedCards.some((card) => isDirectionCard(card) && !isEarlierDirection(card));
    const findingsReport = planFindingsReport(findings, interestProfile, preparedCards, isCurrentDirectionLeftOut);
    const includedFindings = [...findingsReport.results, ...findingsReport.negativeResults];
    const changes = await readChangesSinceFindings(boardFolder, appDataFolder, includedFindings);
    for (const finding of includedFindings) finding.changesSinceFinding = changes.findings.get(finding) ?? [];
    for (const card of preparedCards) if (changes.cards.has(card.view.id)) findingsReport.remadeLines.set(card, changes.cards.get(card.view.id)!);
    const suggestionLinks = new Map(
      boardReport.cards.flatMap((card) => (card.suggestion?.addedSources ?? []).map((name) => [name.normalize("NFC"), card.suggestion!.link] as const)),
    );
    const reportSources: ReportSource[] = exportedSources.map((name) => {
      const link = suggestionLinks.get(name.normalize("NFC"));
      return { name, digest: frozen.sourceDigests.get(name)!, ...(link === undefined ? {} : { link }) };
    });

    let narrativeParts = new Map<string, string>();
    let synthesisWarning: string | undefined;
    let introductionLines: string[] = [];
    const introductionWarnings: string[] = [];
    if (synthesizeReport) {
      if (synthesizeNarrative === undefined) {
        synthesisWarning = "Narrative report synthesis is not available in this server configuration.";
      } else {
        const briefs: ExportCardBrief[] = preparedCards.map((card) => ({
          id: card.view.id,
          kind: card.fields.kind ?? "unknown",
          title: card.title,
          summary: card.summary,
          lineOfOrigin: card.lineOfOrigin,
          figures: card.figures.map((figure) => figure.relativePath),
          ...(card.scriptPath === undefined ? {} : { script: card.scriptPath }),
          sources: card.referencedSources.map((name) => `${SOURCES_FOLDER}/${name}`),
          ...(card.fields.caption === undefined ? {} : { caption: card.fields.caption }),
          ...(card.fields.reasoning === undefined ? {} : { reasoning: card.fields.reasoning }),
          ...(findingsReport.figureNumbers.has(card) ? { figureNumber: findingsReport.figureNumbers.get(card)! } : {}),
          ...(isDirectionCard(card) && card.view.direction !== undefined
            ? { direction: { isCurrent: card.view.direction.isCurrent, made: card.view.direction.date } }
            : {}),
          ...(findingsReport.remadeLines.has(card) ? { restsOnRemade: findingsReport.remadeLines.get(card)! } : {}),
          ...(findingsReport.disputedLines.has(card) ? { disputedFindings: findingsReport.disputedLines.get(card)! } : {}),
        }));
        const parts = listReportParts(findingsReport, exportedSources);
        const instruction = createExportReportInstruction({
          reportTitle: title,
          boardName: boardMetadata.name,
          notes,
          interestProfile,
          pinnedCards: briefs,
          parts,
          isCurrentDirectionLeftOut,
        });
        try {
          const result = await synthesizeNarrative(
            instruction,
            preparedCards.map(({ view }) => ({ id: view.id, html: frozenCards.get(view.id)!.html, recordText: frozenCards.get(view.id)!.recordText })),
            interestProfile,
            exportedSources.map((name) => path.join(stagingDir, SOURCES_FOLDER, name)),
          );
          if (result.ok) {
            const sanitized = sanitizeSynthesizedNarrative(toWellFormedString(result.markdown));
            const split = splitNarrativeParts(sanitized, parts.map((part) => part.heading));
            if (hasUnsafeCommonMarkNodes(sanitized) || [...split.parts.values()].some(hasUnsafeCommonMarkNodes)) {
              synthesisWarning = "Omitted synthesized narrative because it contained disallowed HTML or link schemes after sanitization.";
            } else {
              narrativeParts = split.parts;
              if (split.leftOutHeadings.length > 0) {
                synthesisWarning = `Left out synthesized text under headings that are not parts of the report: ${split.leftOutHeadings.map((heading) => `"${heading}"`).join(", ")}.`;
              }
              if (result.sourcesProblem !== undefined) {
                introductionWarnings.push(`The report writer could not read the sources, so the Introduction names none of them: ${result.sourcesProblem}`);
              } else {
                const kept = keepSourceLines(narrativeParts.get(EXPORT_INTRODUCTION_PART) ?? "", exportedSources);
                introductionLines = kept.lines;
                introductionWarnings.push(
                  ...kept.longSources.map(
                    (name) => `The report writer's line about "${name}" in the Introduction has more than ${MAX_SOURCE_LINE_WORDS} words, so the report shows only its path.`,
                  ),
                );
              }
            }
          } else {
            synthesisWarning = result.reason;
          }
        } catch (error) {
          if (error instanceof ExportSynthesisSecurityError) {
            throw new InvalidExportRequest(error.message);
          }
          throw error;
        }
      }
    }

    const reportSynthesized = narrativeParts.size > 0;

    if (signal?.aborted) {
      throw new ExportAbortedError("Export was cancelled before writing files.");
    }

    // Write extracted figures.
    const allFigurePaths: string[] = [];
    for (const card of preparedCards) {
      for (const figure of card.figures) {
        await writeExclusiveFile(path.join(stagingDir, figure.relativePath), figure.bytes);
        allFigurePaths.push(figure.relativePath);
      }
    }

    // Write computed card scripts, figure_style.py (when any computed card is exported), and run_all.py; the spec run scripts are copied already.
    const exportedScripts: string[] = [...new Set(preparedCards.flatMap((card) => frozenCards.get(card.view.id)!.specRun?.scripts ?? []))];
    for (const card of computedCards) {
      if (card.scriptPath === undefined) continue;
      await writeExclusiveFile(path.join(stagingDir, card.scriptPath), card.scriptContent!, 0o644);
      exportedScripts.push(card.scriptPath);
    }
    if (computedCards.length > 0) {
      const styleScriptRel = `scripts/${FIGURE_STYLE_MODULE}.py`;
      await writeExclusiveFile(path.join(stagingDir, styleScriptRel), createFigureStylePythonModule(), 0o644);
      exportedScripts.push(styleScriptRel);
    }
    const runAllRel = "scripts/run_all.py";
    await writeExclusiveFile(
      path.join(stagingDir, runAllRel),
      buildRunAllScript(runAllScripts),
      0o755,
    );
    exportedScripts.push(runAllRel);

    await writeExclusiveFile(path.join(stagingDir, "requirements.txt"), buildRequirementsTxt(mergedPackages));
    await writeExclusiveFile(path.join(stagingDir, "pyproject.toml"), buildPyprojectToml(slug, title, mergedPackages));
    // Everything under work/ but the spec run scripts is made by running the scripts.
    await writeExclusiveFile(
      path.join(stagingDir, ".gitignore"),
      ".venv/\n__pycache__/\n*.pyc\n.DS_Store\n/work/**\n!/work/**/\n!/work/analyses/*/runs/*/scripts/**\n/cards/\n",
    );

    await writeExclusiveFile(
      path.join(stagingDir, "README.md"),
      buildReadmeMarkdown({
        title,
        boardName: boardMetadata.name,
        exportedDate: formatLocalDate(now),
        notes,
        pinnedCount: preparedCards.length,
        sourcesCount: exportedSources.length,
        computedCount: computedCards.length,
        figuresCount: allFigurePaths.length,
        mergedPackages,
        hasSpecRunScripts: computedCards.some((card) => card.specScripts !== undefined),
      }),
    );

    await writeExclusiveFile(
      path.join(stagingDir, "REPORT.md"),
      buildReportMarkdown({
        title,
        boardName: boardMetadata.name,
        exportedDate: formatLocalDate(now),
        notes,
        findingsReport,
        narrativeParts,
        introductionLines,
        sources: reportSources,
        cards: preparedCards,
        leftOutCards,
        mergedPackages,
      }),
    );

    const manifest = {
      schemaVersion: 1,
      exportedAt: now.toISOString(),
      title,
      board: {
        id: boardId,
        name: boardMetadata.name,
        createdAt: boardMetadata.createdAt,
      },
      notes,
      interestProfile,
      reportSynthesized,
      cards: preparedCards.map((card) => ({
        id: card.view.id,
        kind: card.fields.kind ?? "unknown",
        title: card.title,
        summary: card.summary,
        lineOfOrigin: card.lineOfOrigin,
        width: card.view.width,
        figures: card.figures.map((figure) => figure.relativePath),
        ...(card.omittedFigures.length === 0 ? {} : { omittedFigures: card.omittedFigures.map((item) => item.reason) }),
        ...(card.scriptPath === undefined ? {} : { script: card.scriptPath }),
        ...(card.specScripts === undefined ? {} : { scripts: card.specScripts }),
        ...(card.incomplete === undefined ? {} : { incomplete: card.incomplete }),
        sources: card.referencedSources.map((name) => `${SOURCES_FOLDER}/${name}`),
        record: card.record,
      })),
      sources: exportedSources.map((sourceName) => `${SOURCES_FOLDER}/${sourceName}`),
      scripts: exportedScripts,
      figures: allFigurePaths,
      omittedFigures: allOmittedFigures,
      pythonVersions: mergedPackages.pythonVersions,
      packages: mergedPackages.packages,
      packageConflicts: mergedPackages.conflicts,
      skippedPackages: mergedPackages.skippedPackages,
    };
    await writeExclusiveFile(path.join(stagingDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

    let gitInitialized = false;
    let gitWarning: string | undefined;
    if (initGit) {
      const gitResult = await initializeGitRepository(stagingDir, gitEnv, gitLookup);
      gitInitialized = gitResult.initialized;
      gitWarning = gitResult.warning;
    }

    if (signal?.aborted) {
      throw new ExportAbortedError("Export was cancelled before completing.");
    }

    exportFolder = await publishStagedExportFolder(stagingDir, verifiedDest, slug);
    const readmePath = path.join(exportFolder, "README.md");
    const reportPath = path.join(exportFolder, "REPORT.md");
    const manifestPath = path.join(exportFolder, "manifest.json");

    if (signal?.aborted) {
      throw new ExportAbortedError("Export was cancelled before completing.");
    }

    const warnings: string[] = leftOutCards.map(({ title, reason }) => `Pinned card ${JSON.stringify(title)} is not in the export: ${reason}.`);
    if (gitWarning !== undefined) warnings.push(gitWarning);
    if (synthesisWarning !== undefined) warnings.push(synthesisWarning);
    warnings.push(...introductionWarnings);
    for (const omitted of allOmittedFigures) {
      warnings.push(`Omitted unsafe SVG figure from card "${omitted.cardId}": ${omitted.reason}`);
    }
    for (const card of preparedCards) {
      if (card.incomplete !== undefined) warnings.push(`The export cannot run the scripts of the analysis plan that made card "${card.view.id}": ${card.incomplete}.`);
    }
    if (mergedPackages.skippedPackages.length > 0) {
      const names = mergedPackages.skippedPackages.map((entry) => `${entry.name} (${entry.version})`).join(", ");
      warnings.push(
        `Skipped ${mergedPackages.skippedPackages.length} non-standard packageVersions ${mergedPackages.skippedPackages.length === 1 ? "entry" : "entries"} from requirements.txt and pyproject.toml: ${names}. See README.md and manifest.json.`,
      );
    }

    return {
      exportFolder,
      reportPath,
      readmePath,
      manifestPath,
      pinnedCount: preparedCards.length,
      sourcesCount: exportedSources.length,
      scriptsCount: runAllScripts.length,
      figuresCount: allFigurePaths.length,
      gitInitialized,
      ...(gitWarning === undefined ? {} : { gitWarning }),
      reportSynthesized,
      ...(synthesisWarning === undefined ? {} : { synthesisWarning }),
      packageConflicts: mergedPackages.conflicts,
      skippedPackages: mergedPackages.skippedPackages,
      warnings,
    };
  } catch (error) {
    if (exportFolder !== undefined) {
      await rm(exportFolder, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    await rm(frozenDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Validates that `rawDestination` is an absolute, existing, real (non-symlinked) directory that does
 * not contain `..` segments and is not the same as or inside any forbidden folder (board folder or app data folder).
 */
export interface VerifiedExportDestination {
  realDest: string;
  dev: number;
  ino: number;
}

export async function validateExportDestinationFolder(
  rawDestination: string,
  forbiddenFolders: readonly string[],
): Promise<VerifiedExportDestination> {
  const trimmed = rawDestination.trim();
  if (trimmed === "" || trimmed.includes("\0")) {
    throw new InvalidExportRequest("Choose an absolute destination folder path.");
  }
  if (!path.isAbsolute(trimmed)) {
    throw new InvalidExportRequest("The destination folder must be an absolute path.");
  }
  const rawSegments = trimmed.split(/[\\/]/);
  if (rawSegments.includes("..")) {
    throw new InvalidExportRequest("The destination folder path cannot contain '..' segments.");
  }

  const normalized = path.resolve(trimmed);
  const { root } = path.parse(normalized);
  const relativeFromRoot = normalized.slice(root.length);
  const segments = relativeFromRoot === "" ? [] : relativeFromRoot.split(path.sep).filter((segment) => segment !== "");

  let current = root;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    const next = path.join(current, segment);
    const stats = await lstat(next).catch((error: unknown) => {
      if (hasErrorCode(error, "ENOENT", "ENOTDIR")) return undefined;
      throw error;
    });
    if (stats === undefined) {
      throw new InvalidExportRequest("The destination folder does not exist.");
    }
    if (stats.isSymbolicLink()) {
      const isMacOsRootLink =
        process.platform === "darwin" &&
        index === 0 &&
        MACOS_ROOT_SYMLINK_SEGMENTS.has(segment) &&
        (await realpath(next).catch(() => undefined)) === `/private/${segment}`;
      if (!isMacOsRootLink) {
        throw new InvalidExportRequest("The destination folder cannot be or pass through a symbolic link.");
      }
      current = `/private/${segment}`;
      continue;
    }
    if (!stats.isDirectory()) {
      throw new InvalidExportRequest("The destination path must be an existing directory.");
    }
    current = next;
  }

  const realDest = await realpath(normalized).catch(() => {
    throw new InvalidExportRequest("The destination folder could not be resolved.");
  });
  const finalStats = await lstat(realDest).catch(() => undefined);
  if (finalStats === undefined || finalStats.isSymbolicLink() || !finalStats.isDirectory()) {
    throw new InvalidExportRequest("The destination path must be an existing directory.");
  }

  const forbiddenInodes = new Set<string>();
  for (const forbidden of forbiddenFolders) {
    const realForbidden = await realpath(forbidden).catch(() => path.resolve(forbidden));
    if (isSameOrInside(realDest, realForbidden)) {
      throw new InvalidExportRequest(
        "The destination folder cannot be inside the boards folder or the Deep Dive app data folder.",
      );
    }
    const fStats = await lstat(realForbidden).catch(() => undefined);
    if (fStats !== undefined) {
      forbiddenInodes.add(`${fStats.dev}:${fStats.ino}`);
    }
  }
  // Also compare (dev, ino) along every ancestor of realDest so firmlink/alias spellings
  // such as macOS `/System/Volumes/Data/...` cannot bypass the forbidden-folder check.
  if (forbiddenInodes.size > 0) {
    let cursor = realDest;
    for (;;) {
      const cStats = await lstat(cursor).catch(() => undefined);
      if (cStats !== undefined && forbiddenInodes.has(`${cStats.dev}:${cStats.ino}`)) {
        throw new InvalidExportRequest(
          "The destination folder cannot be inside the boards folder or the Deep Dive app data folder.",
        );
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  return { realDest, dev: finalStats.dev, ino: finalStats.ino };
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function createPrivateExportStagingDir(appDataFolder: string): Promise<string> {
  const realAppData = await realpath(appDataFolder).catch(() => path.resolve(appDataFolder));
  const stagingRoot = path.join(realAppData, "export-staging");
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  const rootStats = await lstat(stagingRoot);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new InvalidExportRequest("The private export staging folder is not a real directory.");
  }
  const stagingDir = await mkdtemp(path.join(stagingRoot, "export-"));
  await chmod(stagingDir, 0o700);
  return stagingDir;
}

async function publishStagedExportFolder(
  stagingDir: string,
  verifiedDest: VerifiedExportDestination,
  slug: string,
): Promise<string> {
  const { realDest, dev: expectedDev, ino: expectedIno } = verifiedDest;
  const destStats = await lstat(realDest).catch(() => undefined);
  if (
    destStats === undefined ||
    destStats.isSymbolicLink() ||
    !destStats.isDirectory() ||
    destStats.dev !== expectedDev ||
    destStats.ino !== expectedIno ||
    (await realpath(realDest).catch(() => undefined)) !== realDest
  ) {
    throw new InvalidExportRequest("The destination folder changed unexpectedly before publishing the export.");
  }

  for (let suffix = 1; ; suffix++) {
    const folderName = suffix === 1 ? slug : `${slug}-${suffix}`;
    const candidate = path.join(realDest, folderName);
    const existing = await lstat(candidate).catch((error: unknown) => {
      if (hasErrorCode(error, "ENOENT")) return undefined;
      throw error;
    });
    if (existing !== undefined) continue;

    try {
      await rename(stagingDir, candidate);
      await chmod(candidate, 0o755);
      const stats = await lstat(candidate);
      if (stats.isSymbolicLink() || !stats.isDirectory() || (await realpath(candidate)) !== candidate) {
        throw new InvalidExportRequest("The destination folder changed unexpectedly while publishing the export.");
      }
      return candidate;
    } catch (error) {
      if (hasErrorCode(error, "EEXIST", "ENOTEMPTY", "ENOTDIR")) continue;
      if (hasErrorCode(error, "EXDEV")) {
        return await copyStagedDirectoryToDestination(stagingDir, realDest, slug);
      }
      if (hasErrorCode(error, "EACCES", "EPERM", "EROFS")) {
        throw new InvalidExportRequest("Cannot create the export folder in the selected destination (permission denied or read-only).");
      }
      throw error;
    }
  }
}

async function copyStagedDirectoryToDestination(stagingDir: string, realDest: string, slug: string): Promise<string> {
  let targetFolder: string | undefined;
  for (let suffix = 1; ; suffix++) {
    const folderName = suffix === 1 ? slug : `${slug}-${suffix}`;
    const candidate = path.join(realDest, folderName);
    try {
      await mkdir(candidate, 0o755);
      const stats = await lstat(candidate);
      if (stats.isSymbolicLink() || !stats.isDirectory() || (await realpath(candidate)) !== candidate) {
        throw new InvalidExportRequest("The destination folder changed unexpectedly while creating the export.");
      }
      targetFolder = candidate;
      break;
    } catch (error) {
      if (hasErrorCode(error, "EEXIST")) continue;
      if (hasErrorCode(error, "EACCES", "EPERM", "EROFS")) {
        throw new InvalidExportRequest("Cannot create the export folder in the selected destination (permission denied or read-only).");
      }
      throw error;
    }
  }

  try {
    const stack: { src: string; dst: string }[] = [{ src: stagingDir, dst: targetFolder }];
    while (stack.length > 0) {
      const { src, dst } = stack.pop()!;
      for (const entry of await readdir(src, { withFileTypes: true })) {
        const srcEntry = path.join(src, entry.name);
        const dstEntry = path.join(dst, entry.name);
        const entryStats = await lstat(srcEntry);
        if (entryStats.isSymbolicLink()) {
          throw new InvalidExportRequest("Refused to publish symbolic link from export staging.");
        }
        if (entryStats.isDirectory()) {
          await mkdir(dstEntry, entryStats.mode & 0o777);
          const createdDir = await lstat(dstEntry);
          if (createdDir.isSymbolicLink() || !createdDir.isDirectory()) {
            throw new InvalidExportRequest("The export folder changed unexpectedly while copying.");
          }
          stack.push({ src: srcEntry, dst: dstEntry });
        } else if (entryStats.isFile()) {
          await copySingleFileExclusive(srcEntry, dstEntry, entryStats.mode & 0o777);
        }
      }
    }
    return targetFolder;
  } catch (error) {
    await rm(targetFolder, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function copySingleFileExclusive(srcPath: string, dstPath: string, mode: number): Promise<void> {
  let srcHandle: Awaited<ReturnType<typeof open>> | undefined;
  let dstHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    srcHandle = await open(srcPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    dstHandle = await open(dstPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      await dstHandle.write(buffer, 0, bytesRead);
    }
  } finally {
    await srcHandle?.close().catch(() => {});
    await dstHandle?.close().catch(() => {});
  }
}

async function readConfinedBoardMetadata(boardFolder: string, fallbackName: string): Promise<{ name: string; createdAt: string }> {
  const text = await readConfinedTextFile(boardFolder, BOARD_FILE);
  try {
    const parsed = JSON.parse(text) as { name?: unknown; createdAt?: unknown };
    return {
      name: typeof parsed.name === "string" && parsed.name.trim() !== "" ? parsed.name : fallbackName,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
    };
  } catch {
    return { name: fallbackName, createdAt: "" };
  }
}

async function readConfinedTextFile(boardFolder: string, relativePath: string): Promise<string> {
  if (relativePath === "" || relativePath.startsWith("/") || relativePath.includes("\\")) {
    throw new InvalidExportRequest(`Refused to read "${relativePath}": file is missing, symlinked, or outside the board folder.`);
  }
  const segments = relativePath.split("/");
  const result = await readConfinedFileResult(boardFolder, segments, MAX_CARD_FILE_BYTES);
  if (result.status === "ok") return result.data.toString("utf8");
  if (result.status === "hardlink") {
    throw new InvalidExportRequest(`Refused to read "${relativePath}": hard-linked files are not allowed.`);
  }
  if (result.status === "too_large") {
    throw new InvalidExportRequest(`"${relativePath}" exceeds the maximum readable file size.`);
  }
  if (result.status === "not_regular") {
    throw new InvalidExportRequest(`Refused to read "${relativePath}": not a regular file.`);
  }
  throw new InvalidExportRequest(`Refused to read "${relativePath}": file is missing, symlinked, or outside the board folder.`);
}

async function indexConfinedSources(
  boardFolder: string,
): Promise<{ exact: Map<string, { diskName: string; isSymlink: boolean; isFile: boolean }>; byNfc: Map<string, string> }> {
  const entries = await listConfinedDirectoryEntries(boardFolder, [SOURCES_FOLDER]);
  if (entries === undefined) {
    throw new InvalidExportRequest(`Board folder is missing a real "${SOURCES_FOLDER}" directory.`);
  }
  const exact = new Map<string, { diskName: string; isSymlink: boolean; isFile: boolean }>();
  const byNfc = new Map<string, string>();
  for (const entry of entries) {
    exact.set(entry.name, { diskName: entry.name, isSymlink: entry.kind === "symlink", isFile: entry.kind === "file" });
    if (entry.kind === "file") byNfc.set(entry.name.normalize("NFC"), entry.name);
  }
  return { exact, byNfc };
}

async function resolveReferencedSource(
  boardFolder: string,
  requestedName: string,
  sourceIndex: { exact: Map<string, { diskName: string; isSymlink: boolean; isFile: boolean }>; byNfc: Map<string, string> },
): Promise<string> {
  if (
    requestedName === "" ||
    requestedName === "." ||
    requestedName === ".." ||
    requestedName.startsWith(".") ||
    requestedName.includes("/") ||
    requestedName.includes("\\") ||
    requestedName.includes("\0")
  ) {
    throw new InvalidExportRequest(`Refused invalid source file name "${requestedName}".`);
  }
  const exactEntry = sourceIndex.exact.get(requestedName);
  if (exactEntry !== undefined) {
    if (exactEntry.isSymlink || !exactEntry.isFile) {
      throw new InvalidExportRequest(`Refused to export source "${requestedName}": symbolic links and non-files are not allowed.`);
    }
  }
  const diskName = exactEntry?.diskName ?? sourceIndex.byNfc.get(requestedName.normalize("NFC"));
  if (diskName === undefined) {
    throw new InvalidExportRequest(`Referenced source "${requestedName}" was not found in the board's sources folder.`);
  }
  const verified = await verifyConfinedPath(boardFolder, `${SOURCES_FOLDER}/${diskName}`, [SOURCES_FOLDER]);
  if (verified === undefined) {
    throw new InvalidExportRequest(`Refused to export source "${requestedName}": path escapes the board folder.`);
  }
  return diskName;
}

/** Copies a board file out of the board through the descriptor of its verified folder, never by its pathname. */
async function copyBoardFile(boardFolder: string, segments: readonly string[], destinationPath: string, maxBytes: number): Promise<void> {
  const relativePath = segments.join("/");
  const status = await copyConfinedFileToPath(boardFolder, segments, destinationPath, maxBytes, 0o644);
  if (status === "ok") return;
  if (status === "hardlink") throw new InvalidExportRequest(`Refused to copy "${relativePath}": hard-linked files are not allowed.`);
  if (status === "not_regular") throw new InvalidExportRequest(`Refused to copy "${relativePath}": not a regular file.`);
  if (status === "too_large") throw new InvalidExportRequest(`"${relativePath}" exceeds the maximum readable file size.`);
  throw new InvalidExportRequest(`Refused to copy "${relativePath}": file is missing, symlinked, or outside the board folder.`);
}

/** Hex SHA-256 of a file the export made, as the filesystem worker takes the digest of a source. */
async function digestFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function writeExclusiveFile(filePath: string, content: string | Buffer, mode = 0o644): Promise<void> {
  await writeFile(filePath, content, { flag: "wx", mode });
}

/** Bounds an exported script or figure filename stem to MAX_EXPORT_STEM_LENGTH with a deterministic hash suffix when truncated. */
function capFileStem(rawStem: string, maxLength = MAX_EXPORT_STEM_LENGTH): string {
  if (rawStem.length <= maxLength) return rawStem;
  const hash = createHash("sha256").update(rawStem).digest("hex").slice(0, 8);
  const prefixLen = Math.max(1, maxLength - hash.length - 1);
  const prefix = rawStem.slice(0, prefixLen).replace(/[-_]+$/, "") || rawStem.slice(0, prefixLen);
  return `${prefix}-${hash}`;
}

function allocateUniqueFileStem(desiredStem: string, usedLower: Set<string>): string {
  if (!usedLower.has(desiredStem.toLowerCase())) {
    usedLower.add(desiredStem.toLowerCase());
    return desiredStem;
  }
  for (let suffix = 2; ; suffix++) {
    const candidate = `${desiredStem}-${suffix}`;
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

function allocateUniqueFigureFileName(desiredStem: string, ext: string, usedLower: Set<string>): string {
  const initial = `${desiredStem}.${ext}`;
  if (!usedLower.has(initial.toLowerCase())) {
    usedLower.add(initial.toLowerCase());
    return initial;
  }
  for (let suffix = 2; ; suffix++) {
    const candidate = `${desiredStem}-${suffix}.${ext}`;
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

/** A pinned card as copied out of the board for an export. */
interface FrozenPinnedCard {
  html: string;
  recordText: string;
  record: Record<string, unknown>;
  /** The file names in the export's sources folder of the sources the card names. */
  sources: string[];
  /** For a card of a spec run: the scripts its record lists that the export holds, and why they cannot make the card, if they cannot. */
  specRun?: { scripts: string[]; incomplete?: string };
}

/** A pinned card that the export leaves out, with why: the card check does not show it. */
interface LeftOutCard {
  id: string;
  title: string;
  reason: string;
}

/**
 * Copies the pinned cards' card files, card records, sources and spec run scripts out of the board into the frozen
 * folder, and checks the copies against the versions the card check accepts once they are made: a copy that differs
 * ends the export, and a card the check does not show is left out. Returns the digest of each copied source too.
 */
async function freezePinnedCards(
  boardFolder: string,
  appDataFolder: string,
  views: readonly CardView[],
  sourceIndex: { exact: Map<string, { diskName: string; isSymlink: boolean; isFile: boolean }>; byNfc: Map<string, string> },
  frozenDir: string,
): Promise<{ frozenCards: Map<string, FrozenPinnedCard>; leftOutCards: LeftOutCard[]; sourceDigests: Map<string, string> }> {
  const cardsDir = path.join(frozenDir, CARDS_FOLDER);
  await mkdir(path.join(frozenDir, SOURCES_FOLDER));
  await mkdir(cardsDir);
  const frozenCards = new Map<string, FrozenPinnedCard>();
  const sourceDigests = new Map<string, string>();
  const specScriptTexts = new Map<string, string | undefined>();
  for (const view of views) {
    if (!isValidCardId(view.id)) {
      throw new InvalidExportRequest(`Refused invalid card id "${view.id}".`);
    }
    const [html, recordText] = await Promise.all(
      [`${view.id}.html`, `${view.id}.json`].map(async (fileName) => {
        await copyBoardFile(boardFolder, [CARDS_FOLDER, fileName], path.join(cardsDir, fileName), MAX_CARD_FILE_BYTES);
        return readFile(path.join(cardsDir, fileName), "utf8");
      }),
    );
    let parsedRecord: unknown;
    try {
      parsedRecord = JSON.parse(recordText!);
    } catch {
      throw new InvalidExportRequest(`Card record for "${view.id}" is not valid JSON.`);
    }
    if (typeof parsedRecord !== "object" || parsedRecord === null || Array.isArray(parsedRecord)) {
      throw new InvalidExportRequest(`Card record for "${view.id}" is not a JSON object.`);
    }
    const record = parsedRecord as Record<string, unknown>;
    const fields = readCardRecordFields(record);
    const sources: string[] = [];
    for (const requested of listCardSources(fields)) {
      const diskName = await resolveReferencedSource(boardFolder, requested, sourceIndex);
      if (!sourceDigests.has(diskName)) {
        const copyPath = path.join(frozenDir, SOURCES_FOLDER, diskName);
        await copyBoardFile(boardFolder, [SOURCES_FOLDER, diskName], copyPath, Number.MAX_SAFE_INTEGER);
        sourceDigests.set(diskName, await digestFile(copyPath));
      }
      if (!sources.includes(diskName)) sources.push(diskName);
    }
    const specRun =
      fields.kind === "computed" && fields.scripts !== undefined && fields.scripts.length > 0
        ? await freezeSpecRunScripts(boardFolder, fields.scripts, frozenDir, specScriptTexts)
        : undefined;
    frozenCards.set(view.id, { html: html!, recordText: recordText!, record, sources, ...(specRun === undefined ? {} : { specRun }) });
  }

  const checkedCards = await readCheckedCards(boardFolder, appDataFolder, [...frozenCards.keys()]);
  const leftOutCards: LeftOutCard[] = [];
  for (const [cardId, card] of frozenCards) {
    const checked = checkedCards.get(cardId)!;
    const madeFrom = checked.madeFrom;
    const version = hashCardVersion(card.recordText, sha256Text(card.html));
    if (madeFrom?.version === version) {
      const changedSource = card.sources.find((name) => madeFrom.sources[name.normalize("NFC")] !== sourceDigests.get(name));
      if (changedSource !== undefined) throw describeChangedFile(`${SOURCES_FOLDER}/${changedSource}`);
    }
    if ("problem" in checked) {
      leftOutCards.push({ id: cardId, title: extractCardHtmlContent(card.html, cardId, new Set()).title || cardId, reason: checked.problem });
      frozenCards.delete(cardId);
      continue;
    }
    if (checked.htmlSha256 !== sha256Text(card.html)) throw describeChangedFile(`${CARDS_FOLDER}/${cardId}.html`);
    if (checked.madeFrom.version !== version) throw describeChangedFile(`${CARDS_FOLDER}/${cardId}.json`);
  }
  return { frozenCards, leftOutCards, sourceDigests };
}

/** Moves the frozen sources and spec run scripts of the cards the export holds into the export, at their paths there. */
async function moveFrozenFilesIntoExport(frozenDir: string, stagingDir: string, cards: Iterable<FrozenPinnedCard>): Promise<void> {
  const relativePaths = new Set<string>();
  for (const card of cards) {
    for (const name of card.sources) relativePaths.add(path.join(SOURCES_FOLDER, name));
    for (const script of card.specRun?.scripts ?? []) relativePaths.add(path.join(...script.split("/")));
  }
  for (const relativePath of relativePaths) {
    await mkdir(path.dirname(path.join(stagingDir, relativePath)), { recursive: true });
    await rename(path.join(frozenDir, relativePath), path.join(stagingDir, relativePath));
  }
}

/**
 * Copies the spec run scripts that a card record lists, leaving out compiled Python, into the frozen folder, at their paths in the board folder, and says
 * why they cannot make the card when a script is not in the board folder, or when one reads a file of its run that,
 * as the run's manifest says, a script the record does not list made.
 */
async function freezeSpecRunScripts(
  boardFolder: string,
  scripts: readonly string[],
  frozenDir: string,
  scriptTexts: Map<string, string | undefined>,
): Promise<{ scripts: string[]; incomplete?: string }> {
  let incomplete: string | undefined;
  const listedScripts = scripts.filter((script) => !isCompiledPythonFile(script));
  for (const script of listedScripts) {
    if (!scriptTexts.has(script)) scriptTexts.set(script, await copySpecRunScript(boardFolder, script, frozenDir));
    if (scriptTexts.get(script) === undefined) incomplete ??= `the script "${script}" is not in the board folder`;
  }
  const copied = listedScripts.filter((script) => scriptTexts.get(script) !== undefined);
  for (const script of copied) {
    const runFolder = findSpecRunFolderOfScript(script)!;
    const outputs = await readSpecRunOutputs(boardFolder, runFolder);
    if (outputs === undefined) {
      incomplete ??= `neither the manifest nor the outputs file of the run "${runFolder}" lists all its files with the scripts that made them`;
      continue;
    }
    for (const output of outputs) {
      const isMadeByListedScript = output.scripts.length === 0 || output.scripts.some((maker) => listedScripts.includes(maker));
      if (!isMadeByListedScript && scriptTexts.get(script)!.includes(path.posix.basename(output.file))) {
        incomplete ??= `"${script}" reads "${output.file}", which "${output.scripts[0]}" made, and the card record does not list that script`;
      }
    }
  }
  return { scripts: copied, ...(incomplete === undefined ? {} : { incomplete }) };
}

/** Copies a spec run script into the given folder at its path in the board folder and returns its text, or undefined when it is not a file there. */
async function copySpecRunScript(boardFolder: string, script: string, frozenDir: string): Promise<string | undefined> {
  const segments = script.split("/");
  if (findSpecRunFolderOfScript(script) === undefined || !segments.every(isSafePathSegment)) return undefined;
  const copyPath = path.join(frozenDir, ...segments);
  await mkdir(path.dirname(copyPath), { recursive: true });
  const status = await copyConfinedFileToPath(boardFolder, segments, copyPath, MAX_CARD_FILE_BYTES, 0o644);
  return status === "ok" ? readFile(copyPath, "utf8") : undefined;
}

/** Refuses an export of a board with no pinned card shown, and says why each pinned card is not shown. */
export function checkSomePinnedCardIsShown(boardReport: BoardReport): void {
  if (boardReport.cards.some((card) => card.pinned)) return;
  const hiddenPinnedCards = (boardReport.hiddenPinnedCards ?? []).map(({ id, title, reason }) => ({ id, title: title ?? id, reason }));
  if (hiddenPinnedCards.length > 0) throw describeNoShownPinnedCard(hiddenPinnedCards);
  throw new InvalidExportRequest("Pin at least one card before exporting.");
}

function describeNoShownPinnedCard(leftOutCards: readonly LeftOutCard[]): InvalidExportRequest {
  const reasons = leftOutCards.map(({ title, reason }) => `Pinned card ${JSON.stringify(title)} is not shown: ${reason}.`);
  return new InvalidExportRequest(`No pinned card is shown, so nothing was exported. ${reasons.join(" ")}`);
}

function describeChangedFile(relativePath: string): InvalidExportRequest {
  return new InvalidExportRequest(`"${relativePath}" changed during the export, so nothing was exported.`);
}

function preparePinnedCard(
  view: CardView,
  frozen: FrozenPinnedCard,
  usedScriptStems: Set<string>,
  usedFigureNames: Set<string>,
): PreparedPinnedCard {
  const { html, record, sources: cardSources, specRun } = frozen;
  const fields = readCardRecordFields(record);

  const parsedHtml = extractCardHtmlContent(html, view.id, usedFigureNames);
  const title = parsedHtml.title || view.id;
  const paragraphs = parsedHtml.paragraphs;
  const summary = paragraphs.join("\n\n");
  const lineOfOrigin = writeLineOfOrigin(record);

  const specScripts = specRun !== undefined && specRun.incomplete === undefined ? specRun.scripts : undefined;
  let scriptPath: string | undefined;
  let scriptContent: string | undefined;
  if (fields.kind === "computed" && fields.code !== undefined && specScripts === undefined) {
    const scriptStem = allocateUniqueFileStem(capFileStem(view.id), usedScriptStems);
    const scriptFileName = `${scriptStem}.py`;
    scriptPath = `scripts/${scriptFileName}`;
    scriptContent = buildStandalonePythonScript(view.id, scriptFileName, title, cardSources, fields.code);
  }

  return {
    view,
    record,
    fields,
    title,
    paragraphs,
    summary,
    lineOfOrigin,
    figures: parsedHtml.figures,
    omittedFigures: parsedHtml.omittedFigures,
    referencedSources: cardSources,
    ...(scriptPath === undefined ? {} : { scriptPath, scriptContent }),
    ...(specScripts === undefined ? {} : { specScripts }),
    ...(specRun?.incomplete === undefined ? {} : { incomplete: specRun.incomplete }),
  };
}

function extractCardHtmlContent(
  html: string,
  cardId: string,
  usedFigureNames: Set<string>,
): { title: string; paragraphs: string[]; figures: ExtractedFigure[]; omittedFigures: OmittedFigure[] } {
  const doc = parse(html);
  const htmlEl = findChildElement(doc, "html");
  const headEl = htmlEl === undefined ? undefined : findChildElement(htmlEl, "head");
  const bodyEl = htmlEl === undefined ? undefined : findChildElement(htmlEl, "body");

  const h1El = bodyEl === undefined ? undefined : findFirstDescendant(bodyEl, "h1");
  const headTitleEl = headEl === undefined ? undefined : findFirstDescendant(headEl, "title");
  const title = normalizeWhitespace(collectTextContent(h1El) || collectTextContent(headTitleEl));

  const paragraphs: string[] = [];
  if (bodyEl !== undefined) {
    for (const p of collectDescendants(bodyEl, "p", "li")) {
      const text = collectParagraphText(p).trim();
      if (text !== "") paragraphs.push(text);
    }
  }

  const { figures, omittedFigures } =
    bodyEl === undefined ? { figures: [], omittedFigures: [] } : extractFiguresFromBody(bodyEl, cardId, usedFigureNames);
  return { title, paragraphs, figures, omittedFigures };
}

function sanitizeExportedSvg(bytes: Buffer): { ok: true; bytes: Buffer } | { ok: false; reason: string } {
  try {
    let safeSvg = validateAndNormalizeSvg(bytes);
    if (!/^<\?xml\b/i.test(safeSvg)) {
      safeSvg = XML_HEADER + safeSvg;
    }
    if (!safeSvg.endsWith("\n")) {
      safeSvg += "\n";
    }
    return { ok: true, bytes: Buffer.from(safeSvg, "utf8") };
  } catch (error) {
    if (error instanceof InvalidUserCardRequest) {
      return { ok: false, reason: error.message };
    }
    throw error;
  }
}

function extractFiguresFromBody(
  bodyEl: DefaultTreeAdapterTypes.Element,
  cardId: string,
  usedFigureNames: Set<string>,
): { figures: ExtractedFigure[]; omittedFigures: OmittedFigure[] } {
  const figureContainer = findFigureContainer(bodyEl) ?? bodyEl;
  const omittedFigures: OmittedFigure[] = [];
  const svgs = collectDescendants(figureContainer, "svg");
  if (svgs.length > 0) {
    const validSvgs: Buffer[] = [];
    for (const svgEl of svgs) {
      const svgXml = serializeSvgNodeToXml(svgEl);
      const checked = sanitizeExportedSvg(Buffer.from(svgXml, "utf8"));
      if (checked.ok) {
        validSvgs.push(checked.bytes);
      } else {
        omittedFigures.push({ cardId, reason: checked.reason });
      }
    }
    const baseStem = capFileStem(cardId);
    const figures = validSvgs.map((bytes, index) => {
      const desiredStem = validSvgs.length === 1 ? baseStem : `${baseStem}-${index + 1}`;
      const fileName = allocateUniqueFigureFileName(desiredStem, "svg", usedFigureNames);
      return {
        relativePath: `figures/${fileName}`,
        bytes,
      };
    });
    return { figures, omittedFigures };
  }

  const imgs = collectDescendants(figureContainer, "img");
  const decodedImages: { ext: string; bytes: Buffer }[] = [];
  for (const imgEl of imgs) {
    const src = getAttr(imgEl, "src");
    if (src === undefined) continue;
    const decoded = decodeEmbeddedImageDataUri(src, cardId);
    if (decoded === undefined) continue;
    if ("omittedReason" in decoded) {
      omittedFigures.push({ cardId, reason: decoded.omittedReason });
    } else {
      decodedImages.push(decoded);
    }
  }
  const baseStem = capFileStem(cardId);
  const figures = decodedImages.map((image, index) => {
    const desiredStem = decodedImages.length === 1 ? baseStem : `${baseStem}-${index + 1}`;
    const fileName = allocateUniqueFigureFileName(desiredStem, image.ext, usedFigureNames);
    return {
      relativePath: `figures/${fileName}`,
      bytes: image.bytes,
    };
  });
  return { figures, omittedFigures };
}

function decodeEmbeddedImageDataUri(
  src: string,
  cardId: string,
): { ext: string; bytes: Buffer } | { omittedReason: string } | undefined {
  const trimmed = src.trim();
  if (!trimmed.toLowerCase().startsWith("data:")) return undefined;
  const commaIndex = trimmed.indexOf(",");
  if (commaIndex === -1) {
    throw new InvalidExportRequest(`Card "${cardId}" contains a malformed embedded image data URI.`);
  }
  const header = trimmed.slice(5, commaIndex);
  const payload = trimmed.slice(commaIndex + 1);
  const headerParts = header.split(";").map((part) => part.trim().toLowerCase()).filter((part) => part !== "");
  const rawMime = headerParts[0] ?? "";
  const mimeInfo = MIME_TO_EXTENSION[rawMime];
  if (mimeInfo === undefined) {
    throw new InvalidExportRequest(`Card "${cardId}" embeds an unsupported image MIME type "${rawMime}".`);
  }
  const isBase64 = headerParts.includes("base64");

  if (mimeInfo.canonicalMime === "image/svg+xml") {
    let svgBytes: Buffer;
    if (isBase64) {
      svgBytes = decodeStrictBase64(payload, cardId);
    } else {
      try {
        svgBytes = Buffer.from(decodeURIComponent(payload), "utf8");
      } catch {
        throw new InvalidExportRequest(`Card "${cardId}" contains a malformed URL-encoded SVG image.`);
      }
      if (svgBytes.length === 0 || svgBytes.length > MAX_USER_CARD_IMAGE_BYTES) {
        throw new InvalidExportRequest(`Card "${cardId}" embedded SVG image has an invalid size.`);
      }
    }
    const checked = sanitizeExportedSvg(svgBytes);
    if (!checked.ok) {
      return { omittedReason: checked.reason };
    }
    return { ext: "svg", bytes: checked.bytes };
  }

  if (!isBase64) {
    throw new InvalidExportRequest(`Card "${cardId}" embeds a non-base64 raster image.`);
  }
  const bytes = decodeStrictBase64(payload, cardId);
  if (!matchesRasterMagicBytes(bytes, mimeInfo.canonicalMime)) {
    throw new InvalidExportRequest(`Card "${cardId}" embedded image bytes do not match declared MIME type "${mimeInfo.canonicalMime}".`);
  }
  return { ext: mimeInfo.ext, bytes };
}

function decodeStrictBase64(rawBase64: string, cardId: string): Buffer {
  const cleaned = rawBase64.replace(/\s+/g, "");
  if (cleaned === "" || cleaned.length % 4 !== 0 || !BASE64_PATTERN.test(cleaned)) {
    throw new InvalidExportRequest(`Card "${cardId}" contains invalid base64 image data.`);
  }
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const decodedLength = (cleaned.length / 4) * 3 - padding;
  if (decodedLength <= 0 || decodedLength > MAX_USER_CARD_IMAGE_BYTES) {
    throw new InvalidExportRequest(`Card "${cardId}" embedded image exceeds the 20 MiB export limit.`);
  }
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.length === 0 || bytes.length > MAX_USER_CARD_IMAGE_BYTES) {
    throw new InvalidExportRequest(`Card "${cardId}" embedded image exceeds the 20 MiB export limit.`);
  }
  return bytes;
}

/** Serializes a parse5 `<svg>` element node into clean, well-formed standalone XML with `xmlns`. */
function serializeSvgNodeToXml(svgEl: DefaultTreeAdapterTypes.Element): string {
  let needsXlinkNamespace = false;
  const inspectStack: DefaultTreeAdapterTypes.Node[] = [svgEl];
  while (inspectStack.length > 0) {
    const node = inspectStack.pop()!;
    if ("attrs" in node && Array.isArray(node.attrs)) {
      for (const attr of node.attrs) {
        if (attr.prefix === "xlink" || attr.name === "xlink:href") needsXlinkNamespace = true;
      }
    }
    if ("childNodes" in node && Array.isArray(node.childNodes)) {
      for (let index = node.childNodes.length - 1; index >= 0; index--) {
        inspectStack.push(node.childNodes[index]!);
      }
    }
  }

  const parts: string[] = [];
  const renderStack: ({ kind: "node"; node: DefaultTreeAdapterTypes.Node; isRoot: boolean } | { kind: "close"; tag: string })[] = [
    { kind: "node", node: svgEl, isRoot: true },
  ];
  while (renderStack.length > 0) {
    const item = renderStack.pop()!;
    if (item.kind === "close") {
      parts.push(`</${item.tag}>`);
      continue;
    }
    const { node, isRoot } = item;
    if (node.nodeName === "#text") {
      parts.push(escapeXmlText((node as DefaultTreeAdapterTypes.TextNode).value));
      continue;
    }
    if (node.nodeName === "#comment") {
      const comment = (node as DefaultTreeAdapterTypes.CommentNode).data.replace(/--+/g, "-").replace(/-+$/, "");
      parts.push(`<!--${comment}-->`);
      continue;
    }
    if (!("tagName" in node)) continue;
    const element = node as DefaultTreeAdapterTypes.Element;
    const tag = element.tagName;
    const attrs = [...element.attrs];
    if (isRoot) {
      if (!attrs.some((attr) => attr.name === "xmlns" && !attr.prefix)) {
        attrs.unshift({ name: "xmlns", value: SVG_NAMESPACE });
      }
      if (needsXlinkNamespace && !attrs.some((attr) => (attr.prefix === "xmlns" && attr.name === "xlink") || attr.name === "xmlns:xlink")) {
        attrs.push({ name: "xmlns:xlink", value: "http://www.w3.org/1999/xlink" });
      }
    }
    const attrText = attrs
      .map((attr) => {
        const fullName = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
        return ` ${fullName}="${escapeXmlAttr(attr.value)}"`;
      })
      .join("");
    if (element.childNodes.length === 0) {
      parts.push(`<${tag}${attrText}/>`);
      continue;
    }
    parts.push(`<${tag}${attrText}>`);
    renderStack.push({ kind: "close", tag });
    for (let index = element.childNodes.length - 1; index >= 0; index--) {
      renderStack.push({ kind: "node", node: element.childNodes[index]!, isRoot: false });
    }
  }

  return parts.join("");
}

function escapeXmlText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeXmlAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function findFigureContainer(bodyEl: DefaultTreeAdapterTypes.Element): DefaultTreeAdapterTypes.Element | undefined {
  for (const child of bodyEl.childNodes) {
    if (!("tagName" in child)) continue;
    const el = child as DefaultTreeAdapterTypes.Element;
    const cls = getAttr(el, "class") ?? "";
    if (el.tagName === "div" && cls.split(/\s+/).includes("figure")) return el;
  }
  return undefined;
}

function findChildElement(
  parent: DefaultTreeAdapterTypes.ParentNode,
  tagName: string,
): DefaultTreeAdapterTypes.Element | undefined {
  for (const child of parent.childNodes) {
    if ("tagName" in child && (child as DefaultTreeAdapterTypes.Element).tagName === tagName) {
      return child as DefaultTreeAdapterTypes.Element;
    }
  }
  return undefined;
}

function findFirstDescendant(
  root: DefaultTreeAdapterTypes.ParentNode,
  tagName: string,
): DefaultTreeAdapterTypes.Element | undefined {
  const stack: DefaultTreeAdapterTypes.Node[] = [];
  for (let index = root.childNodes.length - 1; index >= 0; index--) {
    stack.push(root.childNodes[index]!);
  }
  while (stack.length > 0) {
    const child = stack.pop()!;
    if (!("tagName" in child)) continue;
    const el = child as DefaultTreeAdapterTypes.Element;
    if (el.tagName === tagName) return el;
    for (let index = el.childNodes.length - 1; index >= 0; index--) {
      stack.push(el.childNodes[index]!);
    }
  }
  return undefined;
}

function collectDescendants(root: DefaultTreeAdapterTypes.ParentNode, ...tagNames: string[]): DefaultTreeAdapterTypes.Element[] {
  const results: DefaultTreeAdapterTypes.Element[] = [];
  const stack: DefaultTreeAdapterTypes.Node[] = [];
  for (let index = root.childNodes.length - 1; index >= 0; index--) {
    stack.push(root.childNodes[index]!);
  }
  while (stack.length > 0) {
    const child = stack.pop()!;
    if (!("tagName" in child)) continue;
    const el = child as DefaultTreeAdapterTypes.Element;
    if (el.tagName === "script" || el.tagName === "style") continue;
    if (tagNames.includes(el.tagName)) {
      results.push(el);
    } else {
      for (let index = el.childNodes.length - 1; index >= 0; index--) {
        stack.push(el.childNodes[index]!);
      }
    }
  }
  return results;
}

function getAttr(element: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  return element.attrs.find((attr) => attr.name === name)?.value;
}

function collectTextContent(root: DefaultTreeAdapterTypes.Node | undefined): string {
  if (root === undefined) return "";
  let out = "";
  const stack: DefaultTreeAdapterTypes.Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.nodeName === "#text") {
      out += (node as DefaultTreeAdapterTypes.TextNode).value;
      continue;
    }
    if (!("childNodes" in node)) continue;
    if ("tagName" in node && ((node as DefaultTreeAdapterTypes.Element).tagName === "script" || (node as DefaultTreeAdapterTypes.Element).tagName === "style")) {
      continue;
    }
    const children = (node as DefaultTreeAdapterTypes.ParentNode).childNodes;
    for (let index = children.length - 1; index >= 0; index--) {
      stack.push(children[index]!);
    }
  }
  return out;
}

function collectParagraphText(root: DefaultTreeAdapterTypes.Node): string {
  let out = "";
  const stack: DefaultTreeAdapterTypes.Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.nodeName === "#text") {
      out += (node as DefaultTreeAdapterTypes.TextNode).value;
      continue;
    }
    if (!("tagName" in node)) continue;
    const el = node as DefaultTreeAdapterTypes.Element;
    if (el.tagName === "br") {
      out += "\n";
      continue;
    }
    if (el.tagName === "script" || el.tagName === "style") continue;
    for (let index = el.childNodes.length - 1; index >= 0; index--) {
      stack.push(el.childNodes[index]!);
    }
  }
  return out;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function buildStandalonePythonScript(
  cardId: string,
  scriptFileName: string,
  title: string,
  inputFiles: readonly string[],
  code: string,
): string {
  const normalizedCode = code.replace(/\r\n?/g, "\n");
  const lines = normalizedCode.split("\n");
  const hasShebang = lines[0]?.startsWith("#!") ?? false;
  const shebang = hasShebang ? lines[0]! : "#!/usr/bin/env python3";
  const body = hasShebang ? lines.slice(1).join("\n") : normalizedCode;
  const inputsComment = inputFiles.length > 0 ? inputFiles.map((file) => `sources/${file}`).join(", ") : "(none)";
  const header = [
    shebang,
    `# Deep Dive computed card: ${cardId}`,
    `# Title: ${title.replace(/[\r\n]+/g, " ")}`,
    `# Input files: ${inputsComment}`,
    `# Run from the repository root with: PYTHONPATH=scripts python scripts/${scriptFileName}`,
    "",
  ].join("\n");
  const trimmedBody = body.replace(/^\n+/, "");
  const ending = trimmedBody.endsWith("\n") ? "" : "\n";
  return header + trimmedBody + ending;
}

/** Builds run_all.py, which runs the scripts, given by their paths in the export, in order; a spec run script gets its run's outputs folder first. */
function buildRunAllScript(scripts: readonly string[]): string {
  const listLiteral = JSON.stringify(scripts, null, 4);
  const outputFolders = [...new Set(scripts.flatMap((script) => findSpecRunFolderOfScript(script) ?? []))].map((runFolder) => `${runFolder}/${SPEC_RUN_RESULTS_FOLDER}`);
  return `#!/usr/bin/env python3
"""Run all exported Deep Dive computed-card scripts in board order from the repository root."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = Path(__file__).resolve().parent
SCRIPTS = ${listLiteral}
OUTPUT_FOLDERS = ${JSON.stringify(outputFolders, null, 4)}


def main() -> int:
    if not SCRIPTS:
        print("No computed card scripts to run.")
        return 0

    # Ensure standard board-relative scratch directories exist for scripts that write card HTML or work files.
    (REPO_ROOT / "cards").mkdir(exist_ok=True)
    (REPO_ROOT / "work").mkdir(exist_ok=True)
    for folder in OUTPUT_FOLDERS:
        (REPO_ROOT / folder).mkdir(parents=True, exist_ok=True)

    env = os.environ.copy()
    existing_pythonpath = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = (
        f"{SCRIPTS_DIR}{os.pathsep}{existing_pythonpath}" if existing_pythonpath else str(SCRIPTS_DIR)
    )

    for script in SCRIPTS:
        print(f"==> Running {script}")
        subprocess.run([sys.executable, str(REPO_ROOT / script)], cwd=REPO_ROOT, env=env, check=True)

    print(f"Finished {len(SCRIPTS)} script(s).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

function normalizePackageName(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, "-");
}

function mergePackageVersions(cards: readonly PreparedPinnedCard[]): MergedPackages {
  const pythonVersions: Record<string, string> = {};
  const entriesByPkg = new Map<string, { cardId: string; version: string }[]>();
  const skippedPackages: ExportSkippedPackage[] = [];

  for (const card of cards) {
    if (card.fields.kind !== "computed" || card.fields.packageVersions === undefined) continue;
    for (const [rawName, rawVersion] of Object.entries(card.fields.packageVersions)) {
      const trimmedName = toWellFormedString(rawName).trim();
      const trimmedVersion = toWellFormedString(rawVersion).trim();
      if (trimmedName.toLowerCase() === "python") {
        if (!SAFE_VERSION_VALUE.test(trimmedVersion)) {
          skippedPackages.push({
            cardId: card.view.id,
            name: trimmedName,
            version: trimmedVersion,
            reason: "Python version is not a plain version string (for example, contains whitespace or invalid characters).",
          });
          continue;
        }
        pythonVersions[card.view.id] = trimmedVersion;
        continue;
      }
      if (!SAFE_PEP508_NAME.test(trimmedName)) {
        skippedPackages.push({
          cardId: card.view.id,
          name: trimmedName,
          version: trimmedVersion,
          reason: "Package name is not a plain PEP 508 distribution name (for example, contains extras or invalid characters).",
        });
        continue;
      }
      if (!SAFE_VERSION_VALUE.test(trimmedVersion)) {
        skippedPackages.push({
          cardId: card.view.id,
          name: trimmedName,
          version: trimmedVersion,
          reason: "Version is not a plain exact PEP 440 version pin (for example, contains version operators or environment markers).",
        });
        continue;
      }
      if (namesFigureStyleModule(trimmedName)) continue;
      const normalized = normalizePackageName(trimmedName);
      const list = entriesByPkg.get(normalized) ?? [];
      list.push({ cardId: card.view.id, version: trimmedVersion });
      entriesByPkg.set(normalized, list);
    }
  }

  const packages: Record<string, string> = {};
  const packageCards: Record<string, string[]> = {};
  const conflicts: ExportPackageConflict[] = [];

  for (const pkgName of [...entriesByPkg.keys()].sort()) {
    const entries = entriesByPkg.get(pkgName)!;
    const selectedVersion = entries[0]!.version;
    packages[pkgName] = selectedVersion;
    packageCards[pkgName] = entries.map((entry) => entry.cardId);
    const distinctVersions = new Set(entries.map((entry) => entry.version));
    if (distinctVersions.size > 1) {
      conflicts.push({
        packageName: pkgName,
        versions: entries.map(({ cardId, version }) => ({ cardId, version })),
      });
    }
  }

  const detectedMinors = Object.values(pythonVersions)
    .map((version) => /^(\d+\.\d+)/.exec(version)?.[1])
    .filter((minor): minor is string => minor !== undefined);
  const requiresPython = `>=${detectedMinors[0] ?? PYTHON_VERSION}`;

  return { requiresPython, pythonVersions, packages, packageCards, conflicts, skippedPackages };
}

function buildRequirementsTxt(merged: MergedPackages): string {
  const names = Object.keys(merged.packages);
  if (names.length === 0) {
    return "# No third-party Python packages were required by the exported computed cards (Python standard library only).\n";
  }
  const conflictMap = new Map(merged.conflicts.map((conflict) => [conflict.packageName, conflict]));
  const lines = ["# Pinned Python packages merged from exported Deep Dive computed cards."];
  for (const name of names) {
    const version = merged.packages[name]!;
    const conflict = conflictMap.get(name);
    if (conflict !== undefined) {
      const detail = conflict.versions.map((entry) => `${entry.cardId}==${entry.version}`).join(", ");
      lines.push(`# Version conflict across cards (${detail}); pinned to ${conflict.versions[0]!.cardId}`);
    }
    lines.push(`${name}==${version}`);
  }
  return lines.join("\n") + "\n";
}

/** Uses Node's native String.prototype.toWellFormed() to replace unpaired UTF-16 surrogates with U+FFFD. */
function toWellFormedString(value: string): string {
  return (value as string & { toWellFormed(): string }).toWellFormed();
}

/** Encodes a string as a valid TOML v1.0.0 basic string, normalizing lone surrogates and escaping all control characters including U+007F. */
function escapeTomlBasicString(value: string): string {
  const wellFormed = toWellFormedString(value);
  let result = '"';
  for (let index = 0; index < wellFormed.length; index++) {
    const code = wellFormed.charCodeAt(index);
    if (code === 0x5c) result += "\\\\";
    else if (code === 0x22) result += '\\"';
    else if (code === 0x08) result += "\\b";
    else if (code === 0x09) result += "\\t";
    else if (code === 0x0a) result += "\\n";
    else if (code === 0x0c) result += "\\f";
    else if (code === 0x0d) result += "\\r";
    else if (code <= 0x1f || code === 0x7f) result += `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
    else result += wellFormed[index]!;
  }
  return result + '"';
}

function sanitizeTomlComment(text: string): string {
  return toWellFormedString(text).replace(/[\u0000-\u0008\u000a-\u001f\u007f]+/g, " ");
}

function buildPyprojectToml(slug: string, title: string, merged: MergedPackages): string {
  const conflictMap = new Map(merged.conflicts.map((conflict) => [conflict.packageName, conflict]));
  const names = Object.keys(merged.packages);
  const depLines =
    names.length === 0
      ? "dependencies = []"
      : [
          "dependencies = [",
          ...names.map((name) => {
            const spec = escapeTomlBasicString(`${name}==${merged.packages[name]!}`);
            const conflict = conflictMap.get(name);
            const comment =
              conflict === undefined
                ? ""
                : `  # ${sanitizeTomlComment(`conflict: ${conflict.versions.map((v) => `${v.cardId}=${v.version}`).join(", ")}`)}`;
            return `  ${spec},${comment}`;
          }),
          "]",
        ].join("\n");

  return `[project]
name = ${escapeTomlBasicString(slug)}
version = "0.1.0"
description = ${escapeTomlBasicString(title)}
readme = "README.md"
requires-python = ${escapeTomlBasicString(merged.requiresPython)}
${depLines}
`;
}

function buildReadmeMarkdown(params: {
  title: string;
  boardName: string;
  exportedDate: string;
  notes: string;
  pinnedCount: number;
  sourcesCount: number;
  computedCount: number;
  figuresCount: number;
  mergedPackages: MergedPackages;
  hasSpecRunScripts: boolean;
}): string {
  const { title, boardName, exportedDate, notes, pinnedCount, sourcesCount, computedCount, figuresCount, mergedPackages, hasSpecRunScripts } = params;
  const lines: string[] = [
    `# ${escapeMarkdownInline(title)}`,
    "",
    `Exported from Deep Dive board **${escapeMarkdownInline(boardName)}** on ${exportedDate} (${pinnedCount} pinned ${pinnedCount === 1 ? "card" : "cards"}, ${sourcesCount} ${sourcesCount === 1 ? "source" : "sources"}, ${computedCount} computed ${computedCount === 1 ? "script" : "scripts"}, ${figuresCount} ${figuresCount === 1 ? "figure" : "figures"}).`,
    "",
  ];

  if (notes !== "") {
    lines.push("## Notes", "", escapeMarkdownBlock(notes), "");
  }

  lines.push(
    "## Directory Guide",
    "",
    "- `REPORT.md` — Scientific report of the pinned cards with the sections of a short paper, built from the board's findings note with the cards as figures, with provenance and reproducibility tables.",
    "- `manifest.json` — Machine-readable manifest of exported board metadata, cards, sources, scripts, figures, and package versions.",
    "- `sources/` — Copies of the source files referenced by the pinned cards.",
    "- `figures/` — Extracted figures (`.svg`, `.png`, `.jpg`, `.webp`) from the pinned cards.",
    `- \`scripts/\` — Standalone Python scripts (\`<cardId>.py\`), ${computedCount > 0 ? "`figure_style.py`, " : ""}and \`run_all.py\` to run every script in order from the repository root.`,
    ...(hasSpecRunScripts ? ["- `work/analyses/` — The scripts of the analysis plans that made computed cards, at their paths in the board folder; `run_all.py` runs them too."] : []),
    "- `requirements.txt` and `pyproject.toml` — Merged Python package requirements across exported computed cards.",
    "",
    "## Reproducing Computed Analyses with `uv`",
    "",
    "From this repository root:",
    "",
    "```bash",
    `uv venv --python ${PYTHON_VERSION}`,
    "uv pip install -r requirements.txt",
    ".venv/bin/python scripts/run_all.py",
    "```",
    "",
    "To run a single computed card script directly:",
    "",
    "```bash",
    "PYTHONPATH=scripts .venv/bin/python scripts/<cardId>.py",
    "```",
    "",
  );

  if (mergedPackages.conflicts.length > 0) {
    lines.push(
      "## Package Version Conflicts",
      "",
      "The following packages appeared with different versions across exported computed cards. `requirements.txt` and `pyproject.toml` pin the version from the earliest pinned card in board order:",
      "",
      "| Package | Selected | Conflicting card versions |",
      "| --- | --- | --- |",
    );
    for (const conflict of mergedPackages.conflicts) {
      const selected = mergedPackages.packages[conflict.packageName]!;
      const detail = conflict.versions
        .map((entry) => `${formatTableInlineCode(entry.cardId)}: ${formatTableInlineCode(entry.version)}`)
        .join("; ");
      lines.push(`| ${formatTableInlineCode(conflict.packageName)} | ${formatTableInlineCode(selected)} | ${detail} |`);
    }
    lines.push("");
  }

  if (mergedPackages.skippedPackages.length > 0) {
    lines.push(
      "## Skipped Package Entries",
      "",
      "The following `packageVersions` entries could not be written as plain `name==version` pins in `requirements.txt` and `pyproject.toml`, and were omitted so automated installs stay valid. Install or review them manually if needed:",
      "",
      "| Card ID | Package | Version | Reason |",
      "| --- | --- | --- | --- |",
    );
    for (const skipped of mergedPackages.skippedPackages) {
      lines.push(
        `| ${formatTableInlineCode(skipped.cardId)} | ${formatTableInlineCode(skipped.name)} | ${formatTableInlineCode(skipped.version)} | ${escapeTableCell(skipped.reason)} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

function buildReportMarkdown(params: {
  title: string;
  boardName: string;
  exportedDate: string;
  notes: string;
  findingsReport: FindingsReport;
  /** The agent's text, by part heading. */
  narrativeParts: ReadonlyMap<string, string>;
  /** The lines of the agent's introduction that the report keeps, one per source. */
  introductionLines: readonly string[];
  sources: readonly ReportSource[];
  cards: readonly PreparedPinnedCard[];
  leftOutCards: readonly LeftOutCard[];
  mergedPackages: MergedPackages;
}): string {
  const { title, boardName, exportedDate, notes, findingsReport, narrativeParts, introductionLines, sources, cards, leftOutCards, mergedPackages } = params;
  const lines: string[] = [
    `# ${escapeMarkdownInline(title)}`,
    "",
    `> **Board:** ${escapeMarkdownInline(boardName)}  `,
    `> **Exported:** ${exportedDate}  `,
    `> **Pinned cards:** ${cards.length}`,
    "",
  ];

  pushFindingsReport(lines, findingsReport, narrativeParts, introductionLines);

  lines.push(
    "## Methods and reproducibility",
    "",
    "| # | Card ID | Kind | Origin | Created by | Date | Sources | Script | Figure |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  const methodsCards = findingsReport.cardsInOrder;
  // The number is the card's figure number.
  const numberCard = (card: PreparedPinnedCard) => String(findingsReport.figureNumbers.get(card) ?? "—");
  methodsCards.forEach((card) => {
    const sourcesCell =
      card.referencedSources.length > 0
        ? card.referencedSources.map((s) => formatTableInlineCode(`sources/${s}`)).join(", ")
        : "—";
    const scriptCell = card.scriptPath !== undefined ? formatTableInlineCode(card.scriptPath) : "—";
    const figureCell =
      card.figures.length > 0 ? card.figures.map((f) => formatTableInlineCode(f.relativePath)).join(", ") : "—";
    const { agentProgram, model, date } = card.fields;
    const makerCell = agentProgram === undefined ? "—" : escapeTableCell(model ? `${agentProgram} (${model})` : agentProgram);
    lines.push(
      `| ${numberCard(card)} | ${formatTableInlineCode(card.view.id)} | ${escapeTableCell(card.fields.kind ?? "unknown")} | ${escapeTableCell(card.lineOfOrigin)} | ${makerCell} | ${date === undefined ? "—" : escapeTableCell(date)} | ${sourcesCell} | ${scriptCell} | ${figureCell} |`,
    );
  });
  lines.push("");

  const cardMethods = methodsCards.map((card) => ({ card, details: describeCardMethods(card) })).filter(({ details }) => details.length > 0);
  if (cardMethods.length > 0) {
    lines.push("### Card Details", "", ...cardMethods.map(({ card, details }) => `- ${formatInlineCode(card.view.id)}: ${details.join("; ")}`), "");
  }

  const packageNames = Object.keys(mergedPackages.packages);
  if (packageNames.length > 0 || Object.keys(mergedPackages.pythonVersions).length > 0) {
    lines.push("### Python Environment", "");
    lines.push(`- **Required Python:** ${formatInlineCode(mergedPackages.requiresPython)}`);
    if (Object.keys(mergedPackages.pythonVersions).length > 0) {
      const pySummary = Object.entries(mergedPackages.pythonVersions)
        .map(([cardId, version]) => `${formatInlineCode(cardId)}: ${formatInlineCode(version)}`)
        .join(", ");
      lines.push(`- **Recorded Python versions:** ${pySummary}`);
    }
    lines.push("");
    if (packageNames.length > 0) {
      const conflictSet = new Set(mergedPackages.conflicts.map((conflict) => conflict.packageName));
      lines.push("| Package | Pinned Version | Cards | Notes |", "| --- | --- | --- | --- |");
      for (const pkg of packageNames) {
        const version = mergedPackages.packages[pkg]!;
        const cardList = (mergedPackages.packageCards[pkg] ?? []).map((id) => formatTableInlineCode(id)).join(", ");
        const note = conflictSet.has(pkg) ? "Version conflict (see README.md and manifest.json)" : "—";
        lines.push(`| ${formatTableInlineCode(pkg)} | ${formatTableInlineCode(version)} | ${cardList} | ${escapeTableCell(note)} |`);
      }
      lines.push("");
    }
  }

  lines.push("See `README.md` for `uv` environment setup and `scripts/run_all.py` execution steps.", "");

  if (sources.length > 0) {
    lines.push(
      "## Sources",
      "",
      ...sources.map(
        ({ name, digest, link }) =>
          `- ${formatInlineCode(`${SOURCES_FOLDER}/${name}`)}, SHA-256 ${formatInlineCode(digest)}${link === undefined ? "" : `, added from a suggestion card: ${formatSafeExternalUrl(link)}`}`,
      ),
      "",
    );
  }

  if (notes !== "") {
    lines.push("## Research Notes", "", escapeMarkdownBlock(notes), "");
  }

  const notIncludedFindings = findingsReport.notIncluded;
  if (notIncludedFindings.length > 0 || leftOutCards.length > 0) {
    lines.push("## Not included in this report", "");
    if (notIncludedFindings.length > 0) {
      lines.push(
        "Findings of the board that this report leaves out, and why:",
        "",
        ...notIncludedFindings.map((line) => `- ${escapeMarkdownInline(line.textWithoutCards)} *(${describeWhyLeftOut(line)})*`),
        "",
      );
    }
    if (leftOutCards.length > 0) {
      lines.push(
        "Pinned cards that this report leaves out, because they are not shown on the board:",
        "",
        ...leftOutCards.map(({ title, reason }) => `- ${escapeMarkdownInline(title)} *(${escapeMarkdownInline(reason)})*`),
        "",
      );
    }
  }
  return lines.join("\n");
}

function isDirectionCard(card: PreparedPinnedCard): boolean {
  return card.fields.kind === "direction";
}

/** Whether a card is an earlier direction card: one that a newer direction card replaced, as the window labels it. */
function isEarlierDirection(card: PreparedPinnedCard): boolean {
  return isDirectionCard(card) && card.view.direction?.isCurrent === false;
}

/**
 * What changed since each of the included `findings` was written, one sentence each, and the line for each pinned card
 * that rests on a remade card, by card id.
 *
 * A finding gets: for each card it names outside the export, a source replaced or removed of that card or of a card it
 * rests on, directly or through other cards, and why that card is not shown when it is not; and each remade card that
 * the board marks the finding with (see `readRemadeCardMarks`), set when Remake or Redo these put a remade card in place,
 * whether that card is in the export or not.
 */
async function readChangesSinceFindings(
  boardFolder: string,
  appDataFolder: string,
  findings: readonly ReportFinding[],
): Promise<{ findings: Map<ReportFinding, string[]>; cards: Map<string, string> }> {
  const marks = await readRemadeCardMarks(boardFolder, appDataFolder);
  const markedFindings = new Map(marks.findings.map(({ finding, restsOnRemade }) => [finding, restsOnRemade]));
  const cardIds = [...new Set(findings.flatMap((finding) => finding.unpinnedCardIds))];
  const cardChanges = new Map<string, string[]>();
  if (cardIds.length > 0) {
    const { sourceDigests, cardVersions } = await readSourceVersionsAtRunStart(boardFolder, appDataFolder, 0);
    const cardFileIds = new Set(cardVersions.keys());
    const restedOn = new Map<string, string[]>();
    for (const cardId of cardIds) restedOn.set(cardId, (await listCardsRestedOn(boardFolder, [cardId], cardFileIds)).filter((id) => id !== cardId));
    const checkedCards = await readCheckedCards(boardFolder, appDataFolder, [...new Set([...cardIds, ...[...restedOn.values()].flat()])]);
    const titleOf = (cardId: string) => `"${checkedCards.get(cardId)?.title ?? cardId}"`;
    const describeSourceChanges = (cardId: string, namedCardId: string) =>
      Object.entries(checkedCards.get(cardId)?.madeFrom?.sources ?? {}).flatMap(([name, digest]) => {
        const current = sourceDigests.get(name);
        if (current === digest || (current === undefined && digest === null)) return [];
        const owner = cardId === namedCardId ? titleOf(cardId) : `${titleOf(cardId)}, which ${titleOf(namedCardId)} rests on,`;
        return [`Since this finding was written, the source "${name}" of ${owner} was ${current === undefined ? "removed" : "replaced"}.`];
      });
    for (const cardId of cardIds) {
      const checked = checkedCards.get(cardId);
      cardChanges.set(cardId, [
        ...(checked !== undefined && "problem" in checked && cardFileIds.has(cardId) ? [`${titleOf(cardId)} is not shown on the board: ${checked.problem}.`] : []),
        ...[cardId, ...restedOn.get(cardId)!].flatMap((id) => describeSourceChanges(id, cardId)),
      ]);
    }
  }
  return {
    findings: new Map(
      findings.map((finding) => {
        const marked = markedFindings.get(finding.noteText) ?? [];
        const sourceChanges = [...new Set(finding.unpinnedCardIds.flatMap((cardId) => cardChanges.get(cardId) ?? []))];
        const markedChanges = marked.map((remade) => `Since this finding was written, "${remade.title ?? remade.id}" was remade on ${remade.date}.`);
        return [finding, [...sourceChanges, ...markedChanges]];
      }),
    ),
    // The same words as the window's line on a marked card.
    cards: new Map(
      marks.cards.map(({ cardId, restsOnRemade }) => [
        cardId,
        `${restsOnRemade
          .map((remade, index) => `${index === 0 ? "Rests on" : "It also rests on"} ${remade.title ?? remade.id}, which was remade on ${remade.date}`)
          .join(". ")}; it has not been checked again since.`,
      ]),
    ),
  };
}

/**
 * The sections of the report from the summary to the conclusion, as in a short paper: the agent's text of each part
 * under its heading, the findings with their pinned cards as figures, and the direction cards and the open questions,
 * word for word.
 */
function pushFindingsReport(
  lines: string[],
  report: FindingsReport,
  narrativeParts: ReadonlyMap<string, string>,
  introductionLines: readonly string[],
): void {
  const { figureNumbers } = report;
  const shownCards = new Set<PreparedPinnedCard>();
  const pushPart = (heading: string) => {
    const text = narrativeParts.get(heading);
    if (text !== undefined) lines.push(text, "");
  };
  // A card with a picture is a numbered figure; a text card, such as a direction card, is a titled paragraph.
  const pushCard = (card: PreparedPinnedCard, headingMark = "####") => {
    shownCards.add(card);
    const figureNumber = figureNumbers.get(card);
    const title = escapeMarkdownInline(card.title);
    lines.push(figureNumber === undefined ? `${headingMark} ${title}` : `${headingMark} Figure ${figureNumber}. ${title}`, "");
    const remadeLine = report.remadeLines.get(card);
    if (remadeLine !== undefined) lines.push(`*${escapeMarkdownInline(remadeLine)}*`, "");
    for (const disputedLine of report.disputedLines.get(card) ?? []) lines.push(`*${escapeMarkdownInline(disputedLine)}*`, "");
    pushCardBody(lines, card);
  };
  const nameShownCard = (card: PreparedPinnedCard) => {
    const figureNumber = figureNumbers.get(card);
    return figureNumber === undefined ? `"${escapeMarkdownInline(card.title)}"` : `Figure ${figureNumber}`;
  };
  const pushFinding = (finding: ReportFinding) => {
    lines.push(`### ${escapeMarkdownInline(finding.text)}`, "");
    const shownCardNames = finding.cards.filter((card) => shownCards.has(card)).map(nameShownCard);
    const directionCardNames = finding.cards.filter(isDirectionCard).map((card) => `"${escapeMarkdownInline(card.title)}"`);
    const notes = [
      ...(shownCardNames.length === 0 ? [] : [`See ${shownCardNames.join(", ")} above.`]),
      ...(directionCardNames.length === 0 ? [] : [`See ${directionCardNames.join(", ")} under Conclusion and next steps.`]),
      ...(finding.unpinnedCardIds.length === 0
        ? []
        : [`Also rests on ${finding.unpinnedCardIds.length} ${finding.unpinnedCardIds.length === 1 ? "card" : "cards"} not in this export.`]),
      ...finding.changesSinceFinding.map(escapeMarkdownInline),
      ...(finding.changesSinceFinding.length === 0 ? [] : ["The finding has not been checked again since."]),
    ];
    if (notes.length > 0) lines.push(`*${notes.join(" ")}*`, "");
    pushPart(finding.partHeading);
    for (const card of finding.cards) {
      if (!shownCards.has(card) && !isDirectionCard(card)) pushCard(card);
    }
  };

  if (narrativeParts.has(EXPORT_SUMMARY_PART)) {
    lines.push(`## ${EXPORT_SUMMARY_PART}`, "");
    pushPart(EXPORT_SUMMARY_PART);
  }
  if (report.question !== "" || introductionLines.length > 0) {
    lines.push(`## ${EXPORT_INTRODUCTION_PART}`, "");
    if (report.question !== "") lines.push(escapeMarkdownBlock(report.question), "");
    if (introductionLines.length > 0) lines.push(...introductionLines, "");
  }
  if (report.results.length > 0 || report.otherCards.length > 0) {
    lines.push("## Results", "");
    report.results.forEach(pushFinding);
    if (report.otherCards.length > 0 && report.results.length > 0) lines.push("### Other pinned cards", "");
    report.otherCards.forEach((card) => pushCard(card));
  }
  if (report.negativeResults.length > 0) {
    lines.push("## Negative results", "");
    report.negativeResults.forEach(pushFinding);
  }
  const limitations = report.directionCards.filter((card) => !isEarlierDirection(card)).flatMap((card) => card.fields.limitation ?? []);
  if (narrativeParts.has(EXPORT_DISCUSSION_PART) || limitations.length > 0) {
    lines.push(`## ${EXPORT_DISCUSSION_PART}`, "");
    pushPart(EXPORT_DISCUSSION_PART);
    if (limitations.length > 0) lines.push("**Limitations**", "", ...limitations.flatMap((limitation) => [escapeMarkdownBlock(limitation), ""]));
  }
  if (report.directionCards.length > 0 || report.openQuestions.length > 0 || report.isCurrentDirectionLeftOut) {
    lines.push("## Conclusion and next steps", "");
    if (report.isCurrentDirectionLeftOut) lines.push("The board's current direction is not in this report.", "");
    // The current direction first, then the earlier ones, each marked as earlier with its date and its own limitation.
    report.directionCards.filter((card) => !isEarlierDirection(card)).forEach((card) => pushCard(card, "###"));
    report.directionCards.filter(isEarlierDirection).forEach((card) => pushCard(card, "###"));
    if (report.openQuestions.length > 0) {
      lines.push("**Open questions**", "", ...report.openQuestions.map((question) => `- ${escapeMarkdownInline(question)}`), "");
    }
  }
}

/**
 * The lines of the agent's introduction that start with the path of a source in the export as inline code, as list
 * items, one line per source; every other line is left out. A line with more than MAX_SOURCE_LINE_WORDS words after
 * the path shows only the path, and its source is named in `longSources`.
 */
function keepSourceLines(introduction: string, sourceNames: readonly string[]): { lines: string[]; longSources: string[] } {
  const namedSources = new Set<string>();
  const longSources: string[] = [];
  const lines = introduction.split("\n").flatMap((line) => {
    const match = /^\s*(?:[-*+]\s+)?`([^`]+)`/.exec(line);
    if (match === null) return [];
    const name = match[1]!.startsWith(`${SOURCES_FOLDER}/`) ? match[1]!.slice(SOURCES_FOLDER.length + 1) : match[1]!;
    if (!sourceNames.includes(name) || namedSources.has(name)) return [];
    namedSources.add(name);
    const wordCount = line.slice(match[0].length).replace(/^\s*:/, "").split(/\s+/).filter((word) => word !== "").length;
    if (wordCount <= MAX_SOURCE_LINE_WORDS) return [line.replace(/^\s*(?:[-*+]\s+)?/, "- ")];
    longSources.push(name);
    return [`- ${formatInlineCode(`${SOURCES_FOLDER}/${name}`)}`];
  });
  return { lines, longSources };
}

/** Names a figure or table of a source as "Figure 2b on page 3 of `sources/paper.pdf`", so that its number reads as the source's. */
function nameSourceFigure(source: string, page: number | undefined, figure: string | undefined): string {
  const place = [...(figure === undefined ? [] : [escapeMarkdownInline(figure)]), ...(page === undefined ? [] : [`page ${page}`])].join(" on ");
  const path = formatInlineCode(`${SOURCES_FOLDER}/${source}`);
  return place === "" ? path : `${place} of ${path}`;
}

/** Why a line of the findings note is left out of the report; the other section than those with cards is the dead ends. */
function describeWhyLeftOut(line: MemoryLine): string {
  if (line.isDisputed) return "disputed";
  if (line.section === undefined) return "outside the sections of the findings note";
  if (!FINDINGS_SECTIONS_WITH_CARDS.includes(line.section)) return "dead end";
  return "names no pinned card";
}

/**
 * The card below its heading: its pictures, its text, and the citation of the source it was cut from or suggests. A
 * direction card whose card record holds its conclusion and next step shows them word for word in place of its text.
 */
function pushCardBody(lines: string[], card: PreparedPinnedCard): void {
  for (const figure of card.figures) {
    lines.push(`![${escapeMarkdownAlt(card.title)}](${figure.relativePath})`, "");
  }
  for (const omitted of card.omittedFigures) {
    lines.push(`> *Figure omitted during export for safety: ${escapeMarkdownInline(omitted.reason)}*`, "");
  }
  const { conclusion, limitation, nextTest } = card.fields;
  const isEarlier = isEarlierDirection(card);
  if (isEarlier) lines.push(`*Earlier direction, made ${escapeMarkdownInline(card.view.direction!.date)}.*`, "");
  if (isDirectionCard(card) && conclusion !== undefined && nextTest !== undefined) {
    lines.push(escapeMarkdownBlock(conclusion), "");
    if (isEarlier && limitation !== undefined) lines.push(`**Limitation:** ${escapeMarkdownInline(limitation)}`, "");
    lines.push(`**Next step:** ${escapeMarkdownInline(nextTest)}`, "");
    return;
  }
  if (card.summary !== "") {
    lines.push(escapeMarkdownBlock(card.summary), "");
  }
  if (card.fields.kind === "extracted") {
    if (card.fields.source !== undefined) {
      lines.push(`- **Source:** ${nameSourceFigure(card.fields.source, card.fields.page, card.fields.figure)}`);
    }
    if (card.fields.caption !== undefined) {
      lines.push(`- **Source caption:** ${escapeMarkdownInline(card.fields.caption)}`);
    }
    lines.push("");
  } else if (card.fields.kind === "suggestion") {
    const rawLink = card.fields.link ?? (typeof card.record.link === "string" ? card.record.link : undefined);
    if (rawLink !== undefined) {
      lines.push(`- **Link:** ${formatSafeExternalUrl(rawLink)}`, "");
    }
  }
}

/**
 * How the card was made, beyond the columns of the methods table: the cards it rests on, its reasoning, the figure it
 * recreates, the spec run scripts that made it or why the export cannot run them, why it was suggested.
 */
function describeCardMethods(card: PreparedPinnedCard): string[] {
  const { restsOn, reasoning, originalFigure, reason } = card.fields;
  return [
    ...(restsOn === undefined || restsOn.length === 0 ? [] : [`**Rests on:** ${restsOn.map((id) => formatInlineCode(id)).join(", ")}`]),
    ...(reasoning === undefined ? [] : [`**Reasoning:** ${escapeMarkdownInline(reasoning)}`]),
    ...(originalFigure === undefined
      ? []
      : [`**Recreates:** ${nameSourceFigure(originalFigure.source, originalFigure.page, originalFigure.figure)}`]),
    ...(card.specScripts === undefined ? [] : [`**Scripts, in the order they run:** ${card.specScripts.map((script) => formatInlineCode(script)).join(", ")}`]),
    ...(card.incomplete === undefined
      ? []
      : [`**Incomplete:** the export cannot run the scripts of the analysis plan that made this card: ${escapeMarkdownInline(card.incomplete)}.`]),
    ...(card.fields.kind === "suggestion" && reason !== undefined ? [`**Reason:** ${escapeMarkdownInline(reason)}`] : []),
  ];
}

/**
 * Plans the report from the findings note and the interest profile. A finding goes in when it names at least one
 * pinned card and the user did not dispute it; every other line of the note is listed as not included. The pinned
 * cards that no finding names, other than direction cards, go under Results in board order. The question is the Goal
 * of the interest profile, or, when it has none, its lines outside the sections, as the interest line a board starts with.
 */
function planFindingsReport(
  findingsText: string,
  interestProfileText: string,
  cards: readonly PreparedPinnedCard[],
  isCurrentDirectionLeftOut: boolean,
): FindingsReport {
  const findings = parseMemoryFile("findings", findingsText).lines;
  const cardsById = new Map(cards.map((card) => [card.view.id, card]));
  const isIncluded = (line: MemoryLine) =>
    !line.isDisputed &&
    line.section !== undefined &&
    FINDINGS_SECTIONS_WITH_CARDS.includes(line.section) &&
    line.cardIds.some((cardId) => cardsById.has(cardId));
  const planFindings = (section: string, partName: string): ReportFinding[] =>
    findings
      .filter((line) => line.section === section && isIncluded(line))
      .map((line, index) => {
        const cardIds = [...new Set(line.cardIds)];
        return {
          partHeading: `${partName} ${index + 1}`,
          text: line.textWithoutCards,
          noteText: line.text,
          cards: cardIds.flatMap((cardId) => cardsById.get(cardId) ?? []),
          unpinnedCardIds: cardIds.filter((cardId) => !cardsById.has(cardId)),
          changesSinceFinding: [],
        };
      });
  const results = planFindings("Established", "Result");
  const negativeResults = planFindings("Negative results", "Negative result");
  const namedCards = new Set([...results, ...negativeResults].flatMap((finding) => finding.cards));
  const directionCards = cards.filter(isDirectionCard);
  const otherCards = cards.filter((card) => !namedCards.has(card) && !isDirectionCard(card));

  const profile = parseMemoryFile("interest-profile", interestProfileText).lines;
  const goal = profile.filter((line) => line.section === "Goal");
  const question = (goal.length > 0 ? goal : profile.filter((line) => line.section === undefined)).map((line) => line.text).join(" ");

  const cardsInOrder = [
    ...new Set(
      [...results.flatMap((finding) => finding.cards), ...otherCards, ...negativeResults.flatMap((finding) => finding.cards)].filter(
        (card) => !isDirectionCard(card),
      ),
    ),
    ...directionCards,
  ];
  return {
    question,
    results,
    negativeResults,
    otherCards,
    directionCards,
    isCurrentDirectionLeftOut,
    remadeLines: new Map(),
    // A dispute is about the interpretation, so the card stays in the report, with the disputed finding beside it.
    disputedLines: new Map(
      cards.flatMap((card) => {
        const disputed = findings.filter((line) => line.isDisputed && line.cardIds.includes(card.view.id));
        return disputed.length === 0
          ? []
          : [[card, disputed.map((line) => `A finding that names this card is disputed: ${line.textWithoutCards.replace(/[.!?]?$/, (end) => end || ".")}`)] as const];
      }),
    ),
    openQuestions: profile.filter((line) => line.section === "Open questions").map((line) => line.textWithoutCards),
    notIncluded: findings.filter((line) => !isIncluded(line)),
    cardsInOrder,
    figureNumbers: new Map(
      cardsInOrder.filter((card) => card.figures.length > 0 || card.omittedFigures.length > 0).map((card, index) => [card, index + 1]),
    ),
  };
}

/** The parts of the agent's text, in report order; the introduction names the sources in the export, when there are any. */
function listReportParts(report: FindingsReport, sourceNames: readonly string[]): ExportReportPart[] {
  const describeFinding = (finding: ReportFinding): ExportReportPart => ({
    heading: finding.partHeading,
    finding: finding.text,
    cards: finding.cards.map((card) => card.view.id),
    ...(finding.unpinnedCardIds.length === 0 ? {} : { cardsNotInExport: finding.unpinnedCardIds.length }),
    ...(finding.changesSinceFinding.length === 0 ? {} : { changesSinceFinding: finding.changesSinceFinding }),
  });
  return [
    { heading: EXPORT_SUMMARY_PART },
    ...(sourceNames.length === 0 ? [] : [{ heading: EXPORT_INTRODUCTION_PART, sources: sourceNames.map((name) => `${SOURCES_FOLDER}/${name}`) }]),
    ...report.results.map(describeFinding),
    ...report.negativeResults.map(describeFinding),
    { heading: EXPORT_DISCUSSION_PART },
  ];
}

/**
 * Splits the agent's sanitized text at its first- and second-level headings outside containers and code: the text
 * under each part heading, and the headings of text that is not a part, a repeated part, or before the first heading.
 */
function splitNarrativeParts(markdown: string, partHeadings: readonly string[]): { parts: Map<string, string>; leftOutHeadings: string[] } {
  const sourceLines = markdown.split("\n");
  const parts = new Map<string, string>();
  const leftOutHeadings: string[] = [];
  const keepText = (heading: string | undefined, fromLine: number, toLine: number) => {
    const text = sourceLines.slice(fromLine, toLine).join("\n").trim();
    if (text === "") return;
    if (heading !== undefined && partHeadings.includes(heading) && !parts.has(heading)) parts.set(heading, text);
    else leftOutHeadings.push(heading ?? "(no heading)");
  };
  let heading: string | undefined;
  let textStartLine = 0;
  for (let node = COMMONMARK_PARSER.parse(markdown).firstChild; node !== null; node = node.next) {
    if (node.type !== "heading" || node.level > 2) continue;
    const [[startLine], [endLine]] = node.sourcepos;
    keepText(heading, textStartLine, startLine - 1);
    heading = collectCommonMarkText(node).trim();
    textStartLine = endLine;
  }
  keepText(heading, textStartLine, sourceLines.length);
  return { parts, leftOutHeadings };
}

function collectCommonMarkText(root: CommonMarkNode): string {
  const texts: string[] = [];
  const walker = root.walker();
  for (let step = walker.next(); step !== null; step = walker.next()) {
    if (step.entering && step.node.literal !== null) texts.push(step.node.literal);
  }
  return texts.join("");
}

/**
 * Sanitizes an agent-synthesized Markdown narrative before embedding it into REPORT.md:
 * - demotes top-level `# ` headings to `## ` outside fenced code blocks
 * - closes any unclosed fenced code block so it cannot swallow the appendix
 * - preserves fenced and inline code spans verbatim
 * - neutralizes unsafe Markdown link/image targets (anything other than relative paths or http/https URLs)
 *   in both inline links/images and reference link definitions
 * - escapes raw `<` outside code blocks/spans so raw HTML tags cannot execute or inject content
 */
function sanitizeSynthesizedNarrative(markdown: string): string {
  const rawLines = toWellFormedString(markdown).replace(/\r\n?/g, "\n").split("\n");
  const outputBlocks: string[] = [];
  let pendingTextLines: string[] = [];
  let pendingEmptyRefDef: { indent: string; label: string } | undefined;
  let openFence: { char: string; len: number } | undefined;

  const flushTextLines = () => {
    if (pendingEmptyRefDef !== undefined) {
      pendingTextLines.push(`${pendingEmptyRefDef.indent}[${pendingEmptyRefDef.label}]:`);
      pendingEmptyRefDef = undefined;
    }
    if (pendingTextLines.length === 0) return;
    outputBlocks.push(sanitizeNarrativeInlineChunk(pendingTextLines.join("\n")));
    pendingTextLines = [];
  };

  for (const rawLine of rawLines) {
    if (openFence !== undefined) {
      outputBlocks.push(rawLine);
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
      if (closeMatch !== null && closeMatch[1]![0] === openFence.char && closeMatch[1]!.length >= openFence.len) {
        openFence = undefined;
      }
      continue;
    }

    const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (openMatch !== null) {
      const fence = openMatch[1]!;
      const info = openMatch[2]!;
      if (fence[0] === "~" || !info.includes("`")) {
        flushTextLines();
        openFence = { char: fence[0]!, len: fence.length };
        outputBlocks.push(rawLine);
        continue;
      }
    }

    if (pendingEmptyRefDef !== undefined) {
      const destLineMatch = /^[ \t]*(\S.*)$/.exec(rawLine);
      if (destLineMatch !== null) {
        const sanitizedRef = sanitizeReferenceDefinition(pendingEmptyRefDef.indent, pendingEmptyRefDef.label, destLineMatch[1]!);
        pendingEmptyRefDef = undefined;
        flushTextLines();
        outputBlocks.push(sanitizedRef);
        continue;
      }
      pendingTextLines.push(`${pendingEmptyRefDef.indent}[${pendingEmptyRefDef.label}]:`);
      pendingEmptyRefDef = undefined;
    }

    const refDefMatch = /^((?:[ \t]*>[ \t]?|[ \t]*(?:[-*+]|\d+[.)])[ \t]+)*)( {0,3})\[((?:\\.|[^\]\n])+)\]:[ \t]*(.*)$/.exec(rawLine);
    if (refDefMatch !== null) {
      const [, containerPrefix, indent, label, rest] = refDefMatch as unknown as [string, string, string, string, string];
      const fullIndent = `${containerPrefix}${indent}`;
      if (rest.trim() === "") {
        pendingEmptyRefDef = { indent: fullIndent, label };
        continue;
      }
      flushTextLines();
      outputBlocks.push(sanitizeReferenceDefinition(fullIndent, label, rest));
      continue;
    }

    // Neutralize the closing line of any multi-line reference definition (e.g. "[ref\nC]: javascript:...")
    const multiLineRefEnd = /^((?:[ \t]*>[ \t]?|[ \t]*(?:[-*+]|\d+[.)])[ \t]+)*)( {0,3})((?:\\.|[^\[\]\n])+)\]:[ \t]*(.*)$/.exec(rawLine);
    if (multiLineRefEnd !== null) {
      const [, containerPrefix, indent, tail, rest] = multiLineRefEnd as unknown as [string, string, string, string, string];
      const { dest } = extractReferenceDestination(rest);
      if (dest === undefined || !isSafeNarrativeUrl(dest)) {
        flushTextLines();
        outputBlocks.push(`${containerPrefix}${indent}${escapeMarkdownInline(tail)}\\]: (omitted unsafe link)`);
        continue;
      }
    }

    const line = /^#\s+/.test(rawLine) ? `#${rawLine}` : rawLine;
    pendingTextLines.push(line);
  }

  flushTextLines();
  if (openFence !== undefined) {
    outputBlocks.push(openFence.char.repeat(openFence.len));
  }
  return outputBlocks.join("\n");
}

const COMMONMARK_PARSER = new CommonMarkParser();

/**
 * Safety-net AST check using a real CommonMark parser: returns true if ANY raw HTML block/inline node
 * or ANY link/image node with a disallowed destination survives sanitization (including multi-line
 * reference labels, blockquote/list reference definitions, or parser edge cases).
 */
export function hasUnsafeCommonMarkNodes(markdown: string): boolean {
  const doc = COMMONMARK_PARSER.parse(markdown);
  const walker = doc.walker();
  let step = walker.next();
  while (step !== null) {
    if (step.entering) {
      const node = step.node;
      if (node.type === "html_block" || node.type === "html_inline") {
        return true;
      }
      if ((node.type === "link" || node.type === "image") && node.destination !== null && node.destination !== "") {
        if (!isSafeNarrativeUrl(node.destination)) {
          return true;
        }
      }
    }
    step = walker.next();
  }
  return false;
}

function sanitizeReferenceDefinition(indent: string, label: string, rest: string): string {
  const { dest, trailing } = extractReferenceDestination(rest);
  if (dest === undefined || !isSafeNarrativeUrl(dest)) {
    return `${indent}\\[${escapeMarkdownInline(label)}\\]: (omitted unsafe link)`;
  }
  const cleanDest = dest.startsWith("<") && dest.endsWith(">") ? dest.slice(1, -1).trim() : dest;
  const safeTrailing = trailing.replaceAll("<", "&lt;");
  return `${indent}[${label.replaceAll("<", "&lt;")}]: ${cleanDest}${safeTrailing}`;
}

function extractReferenceDestination(rest: string): { dest: string | undefined; trailing: string } {
  const trimmedStart = rest.trimStart();
  if (trimmedStart.startsWith("<")) {
    let i = 1;
    while (i < trimmedStart.length) {
      if (trimmedStart[i] === "\\" && i + 1 < trimmedStart.length) {
        i += 2;
        continue;
      }
      if (trimmedStart[i] === ">") {
        return { dest: trimmedStart.slice(0, i + 1), trailing: trimmedStart.slice(i + 1) };
      }
      if (trimmedStart[i] === "<" || trimmedStart[i] === "\n") {
        return { dest: undefined, trailing: "" };
      }
      i++;
    }
    return { dest: undefined, trailing: "" };
  }
  const spaceIdx = trimmedStart.search(/\s/);
  if (spaceIdx === -1) return { dest: trimmedStart, trailing: "" };
  return { dest: trimmedStart.slice(0, spaceIdx), trailing: trimmedStart.slice(spaceIdx) };
}

function sanitizeNarrativeInlineChunk(chunk: string): string {
  let out = "";
  let i = 0;
  const len = chunk.length;

  while (i < len) {
    const ch = chunk[i]!;
    if (ch === "\\" && i + 1 < len) {
      const next = chunk[i + 1]!;
      if (next === "<") {
        out += "&lt;";
      } else {
        out += ch + next;
      }
      i += 2;
      continue;
    }

    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < len && chunk[i + tickLen] === "`") tickLen++;
      const closeIndex = findMatchingCodeSpanEnd(chunk, i + tickLen, tickLen);
      if (closeIndex !== -1) {
        out += chunk.slice(i, closeIndex + tickLen);
        i = closeIndex + tickLen;
        continue;
      }
      out += chunk.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }

    if (ch === "<") {
      out += "&lt;";
      i += 1;
      continue;
    }

    if ((ch === "!" && chunk[i + 1] === "[") || ch === "[") {
      const parsed = parseInlineMarkdownLink(chunk, i);
      if (parsed !== undefined) {
        const safeLabel = sanitizeNarrativeInlineChunk(parsed.label);
        if (!isSafeNarrativeUrl(parsed.dest)) {
          if (parsed.isImage) {
            out += "(omitted unsafe image)";
          } else {
            out += safeLabel.trim() === "" ? "(omitted unsafe link)" : `${safeLabel} (omitted unsafe link)`;
          }
        } else {
          const isAngleDest = parsed.dest.startsWith("<") && parsed.dest.endsWith(">");
          const innerDest = isAngleDest ? parsed.dest.slice(1, -1).trim() : parsed.dest.trim();
          // Never strip <...> when the destination contains parentheses or whitespace (would split the link
          // and let a smuggled markdown link execute).
          if (/[()\s<>]/.test(innerDest)) {
            if (parsed.isImage) {
              out += "(omitted unsafe image)";
            } else {
              out += safeLabel.trim() === "" ? "(omitted unsafe link)" : `${safeLabel} (omitted unsafe link)`;
            }
          } else {
            const safeTitle = parsed.title === "" ? "" : parsed.title.replaceAll("<", "&lt;");
            out += `${parsed.isImage ? "!" : ""}[${safeLabel}](${innerDest}${safeTitle})`;
          }
        }
        i = parsed.endIndex;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function findMatchingCodeSpanEnd(text: string, startIndex: number, tickLen: number): number {
  let i = startIndex;
  const len = text.length;
  while (i < len) {
    // Disallow code spans crossing newlines so an unclosed backtick cannot shield a subsequent
    // paragraph containing raw HTML or unsafe links.
    if (text[i] === "\n") return -1;
    if (text[i] === "`") {
      let run = 1;
      while (i + run < len && text[i + run] === "`") run++;
      if (run === tickLen) return i;
      i += run;
    } else {
      i += 1;
    }
  }
  return -1;
}

function parseInlineMarkdownLink(
  text: string,
  startIndex: number,
): { isImage: boolean; label: string; dest: string; title: string; endIndex: number } | undefined {
  const isImage = text[startIndex] === "!";
  const openBracket = isImage ? startIndex + 1 : startIndex;
  if (text[openBracket] !== "[") return undefined;

  let i = openBracket + 1;
  let bracketDepth = 1;
  const len = text.length;
  while (i < len && bracketDepth > 0) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < len && text[i + tickLen] === "`") tickLen++;
      const closeTick = findMatchingCodeSpanEnd(text, i + tickLen, tickLen);
      i = closeTick === -1 ? i + tickLen : closeTick + tickLen;
      continue;
    }
    if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth--;
    i++;
  }
  if (bracketDepth !== 0) return undefined;
  const closeBracket = i - 1;
  if (text[closeBracket + 1] !== "(") return undefined;

  const label = text.slice(openBracket + 1, closeBracket);
  let cursor = closeBracket + 2;
  while (cursor < len && /[ \t\n]/.test(text[cursor]!)) cursor++;
  if (cursor >= len) return undefined;

  let dest = "";
  if (text[cursor] === "<") {
    const destStart = cursor;
    cursor++;
    let closed = false;
    while (cursor < len) {
      if (text[cursor] === "\\" && cursor + 1 < len) {
        cursor += 2;
        continue;
      }
      if (text[cursor] === ">") {
        cursor++;
        closed = true;
        break;
      }
      if (text[cursor] === "<" || text[cursor] === "\n") return undefined;
      cursor++;
    }
    if (!closed) return undefined;
    dest = text.slice(destStart, cursor);
  } else {
    const destStart = cursor;
    let parenDepth = 0;
    while (cursor < len) {
      const ch = text[cursor]!;
      if (ch === "\\" && cursor + 1 < len) {
        cursor += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth++;
        cursor++;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
        cursor++;
        continue;
      }
      if (/[ \t\n]/.test(ch)) break;
      cursor++;
    }
    dest = text.slice(destStart, cursor);
  }

  const titleStart = cursor;
  while (cursor < len && /[ \t\n]/.test(text[cursor]!)) cursor++;
  if (cursor >= len) return undefined;

  if (text[cursor] === ")") {
    return { isImage, label, dest, title: "", endIndex: cursor + 1 };
  }

  // Optional link title in "...", '...', or (...). If the destination is already unsafe (e.g. a data: URI
  // containing raw spaces), still consume through the matching closing parenthesis so permissive viewers cannot render it.
  const quote = text[cursor]!;
  if (quote !== '"' && quote !== "'" && quote !== "(") {
    if (!isSafeNarrativeUrl(dest)) {
      let parenDepth = 0;
      while (cursor < len) {
        const ch = text[cursor]!;
        if (ch === "\\" && cursor + 1 < len) {
          cursor += 2;
          continue;
        }
        if (ch === "(") {
          parenDepth++;
        } else if (ch === ")") {
          if (parenDepth === 0) {
            return { isImage, label, dest, title: "", endIndex: cursor + 1 };
          }
          parenDepth--;
        }
        cursor++;
      }
    }
    return undefined;
  }
  const closeQuote = quote === "(" ? ")" : quote;
  cursor++;
  let titleClosed = false;
  while (cursor < len) {
    if (text[cursor] === "\\" && cursor + 1 < len) {
      cursor += 2;
      continue;
    }
    if (text[cursor] === closeQuote) {
      cursor++;
      titleClosed = true;
      break;
    }
    cursor++;
  }
  if (!titleClosed) return undefined;
  const titleEnd = cursor;
  while (cursor < len && /[ \t\n]/.test(text[cursor]!)) cursor++;
  if (text[cursor] !== ")") return undefined;
  return { isImage, label, dest, title: text.slice(titleStart, titleEnd), endIndex: cursor + 1 };
}

function decodeHtmlEntitiesForUrlCheck(raw: string): string {
  return raw
    .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1")
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n");
}

function isSafeNarrativeUrl(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  const unwrapped = trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1).trim() : trimmed;
  if (unwrapped.includes("<") || unwrapped.includes(">")) return false;
  const decoded = decodeHtmlEntitiesForUrlCheck(unwrapped);
  const compact = decoded.replace(/[\u0000-\u0020\u007f]+/g, "");
  if (compact === "") return true;
  const schemeSegment = compact.split(/[/?#]/, 1)[0] ?? "";
  if (schemeSegment.includes(":")) {
    return /^https?:\/\//i.test(compact);
  }
  return true;
}

function escapeMarkdownInline(text: string): string {
  return toWellFormedString(text)
    .replace(/[\r\n]+/g, " ")
    .replaceAll("\\", "\\\\")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\[\]!()*_`~|]/g, "\\$&");
}

function escapeMarkdownBlock(text: string): string {
  return toWellFormedString(text)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      let safe = line
        .replaceAll("\\", "\\\\")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replace(/[\[\]!()*_`~|]/g, "\\$&");
      if (/^\s{0,3}(?:#{1,6}(?:\s|$)|(?:=+|-+|\+)\s*(?:$|\s)|\d{1,9}[.)](?:\s|$))/.test(safe)) {
        safe = safe.replace(/^(\s{0,3})([#=+-]|\d{1,9}[.)])/, (_, indent: string, marker: string) =>
          marker.length === 1 ? `${indent}\\${marker}` : `${indent}${marker.slice(0, -1)}\\${marker.slice(-1)}`,
        );
      }
      return safe;
    })
    .join("\n");
}

function formatInlineCode(text: string): string {
  const singleLine = toWellFormedString(text).replace(/[\r\n]+/g, " ");
  if (singleLine === "") return "` `";
  let maxRun = 0;
  for (const match of singleLine.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPad =
    singleLine.startsWith("`") ||
    singleLine.endsWith("`") ||
    (singleLine.startsWith(" ") && singleLine.endsWith(" ") && singleLine.trim() !== "");
  return needsPad ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}

function formatTableInlineCode(text: string): string {
  // In GFM tables, cell pipes are split before inline code spans are parsed, so escape | as \|.
  return formatInlineCode(text).replaceAll("|", "\\|");
}

function formatSafeExternalUrl(rawUrl: string): string {
  const wellFormed = toWellFormedString(rawUrl);
  const rawTrimmed = wellFormed.trim();
  const hasForbiddenChars = /[\u0000-\u0020\u007f<>]/.test(rawTrimmed);
  const strippedControl = rawTrimmed.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
  if (strippedControl === "") {
    return "(omitted invalid link)";
  }
  if (!hasForbiddenChars) {
    try {
      const parsed = new URL(strippedControl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const href = parsed.href;
        if (!/[\u0000-\u0020\u007f<>]/.test(href)) {
          return `<${href}>`;
        }
      }
    } catch {
      // Fall through to safe escaping below.
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(strippedControl) && !/^https?:/i.test(strippedControl)) {
    return "(omitted unsafe link)";
  }
  return escapeMarkdownInline(strippedControl);
}

function escapeMarkdownAlt(text: string): string {
  return escapeMarkdownInline(text);
}

function escapeTableCell(text: string): string {
  return escapeMarkdownInline(text);
}

async function initializeGitRepository(
  exportFolder: string,
  envOverride?: NodeJS.ProcessEnv,
  gitLookup?: GitLookup,
): Promise<{ initialized: boolean; warning?: string }> {
  const env = envOverride ?? process.env;
  // Only a git that runs without asking anything: on macOS without the Command Line Tools, running /usr/bin/git
  // would open Apple's dialog to install them.
  const git = await findWorkingGit({ env, ...gitLookup });
  if (git === undefined) return { initialized: false, warning: GIT_NOT_INSTALLED_WARNING };
  const emptyHooksDir = await mkdtemp(path.join(tmpdir(), "deep-dive-git-hooks-"));
  const runGit = (args: string[]) =>
    execFileAsync(git, ["-c", `core.hooksPath=${emptyHooksDir}`, ...args], { cwd: exportFolder, env, timeout: GIT_TIMEOUT_MS });

  try {
    try {
      await runGit(["-c", "init.templateDir=", "init"]);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return { initialized: false, warning: GIT_NOT_INSTALLED_WARNING };
      return {
        initialized: false,
        warning: `Could not initialize a git repository: ${formatExecError(error)}`,
      };
    }

    try {
      await runGit(["add", "--all"]);
      const [hasName, hasEmail] = await Promise.all([
        runGit(["config", "--get", "user.name"]).then(
          ({ stdout }) => stdout.trim() !== "",
          () => false,
        ),
        runGit(["config", "--get", "user.email"]).then(
          ({ stdout }) => stdout.trim() !== "",
          () => false,
        ),
      ]);
      const commitArgs: string[] = ["-c", "commit.gpgsign=false"];
      if (!hasName) commitArgs.push("-c", "user.name=Deep Dive");
      if (!hasEmail) commitArgs.push("-c", "user.email=deep-dive@local");
      commitArgs.push("commit", "--no-verify", "-m", INITIAL_COMMIT_MESSAGE);
      await runGit(commitArgs);
      return { initialized: true };
    } catch (error) {
      await rm(path.join(exportFolder, ".git"), { recursive: true, force: true }).catch(() => {});
      return {
        initialized: false,
        warning: `Could not create the initial git commit: ${formatExecError(error)}`,
      };
    }
  } finally {
    await rm(emptyHooksDir, { recursive: true, force: true }).catch(() => {});
  }
}

function formatExecError(error: unknown): string {
  if (error instanceof Error) {
    const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr.trim() : "";
    const firstLine = (stderr || error.message).split("\n")[0]?.trim();
    if (firstLine) return firstLine;
  }
  return String(error);
}

function formatLocalDate(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
}

function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && "code" in error && codes.includes(error.code as string);
}

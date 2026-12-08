// The board folder format. A board is one folder; everything the app knows about a board is read
// from that folder, so a board survives a restart and can be copied without the app.

import { constants } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BoardReport, BoardSummary, CardView, CardWidth, CreateBoardRequest } from "../shared/api.ts";

export const BOARD_FILE = "board.json";
export const SOURCES_FOLDER = "sources";
export const CARDS_FOLDER = "cards";
export const CARD_ORDER_FILE = "card-order.json";
export const INTEREST_PROFILE_FILE = "interest-profile.md";
const CARD_FILE_EXTENSION = ".html";
const CARD_RECORD_EXTENSION = ".json";
const CARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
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

export class BoardStore {
  readonly boardsFolder: string;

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

  async readBoard(boardId: string, running: boolean): Promise<BoardReport> {
    const boardFolder = await this.boardFolder(boardId);
    const board = await readBoardFile(boardFolder);
    if (board === undefined) throw new BoardNotFound(`The ${BOARD_FILE} of board "${boardId}" cannot be read.`);
    return { id: boardId, name: board.name, running, cards: await readShownCards(boardFolder) };
  }

  /** Returns the HTML of a card that is shown; a card that is not shown is not served. */
  async readCardHtml(boardId: string, cardId: string): Promise<string> {
    const card = await readShownCard(await this.boardFolder(boardId), cardId);
    if (card === undefined) throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
    return card.html;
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

/** Returns the cards that are shown, in the card order. Shown cards missing from the card order follow it, by id. */
async function readShownCards(boardFolder: string): Promise<CardView[]> {
  const cardIds = (await readdir(path.join(boardFolder, CARDS_FOLDER)))
    .filter((fileName) => fileName.endsWith(CARD_FILE_EXTENSION))
    .map((fileName) => fileName.slice(0, -CARD_FILE_EXTENSION.length))
    .sort();
  const order = await readCardOrder(boardFolder);
  const orderedIds = new Set([...order.filter((cardId) => cardIds.includes(cardId)), ...cardIds]);

  const cards: CardView[] = [];
  for (const cardId of orderedIds) {
    const card = await readShownCard(boardFolder, cardId);
    if (card !== undefined) cards.push({ id: cardId, width: card.width });
  }
  return cards;
}

/**
 * The one place that decides whether a card is shown: it needs a card file, a card record that is
 * a JSON object, and a width of 1, 2 or 3 columns. Returns undefined for a card that is not shown.
 */
async function readShownCard(boardFolder: string, cardId: string): Promise<{ width: CardWidth; html: string } | undefined> {
  if (!CARD_ID_PATTERN.test(cardId)) return undefined;
  const html = await readTextFile(cardFilePath(boardFolder, cardId));
  const recordText = await readTextFile(cardRecordPath(boardFolder, cardId));
  if (html === undefined || recordText === undefined) return undefined;
  const record = parseJson(recordText);
  if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;

  const widthText = readMetaContent(html, CARD_WIDTH_META_NAME);
  const width = widthText === undefined ? 1 : CARD_WIDTHS.find((width) => String(width) === widthText.trim());
  if (width === undefined) {
    console.warn(`The card "${cardId}" in "${boardFolder}" is not shown: it asks for width "${widthText}", not 1, 2 or 3.`);
    return undefined;
  }
  return { width, html };
}

/** Reads the card order; one that is not a JSON list of card ids counts as no card order. */
async function readCardOrder(boardFolder: string): Promise<string[]> {
  const orderText = await readTextFile(path.join(boardFolder, CARD_ORDER_FILE));
  if (orderText === undefined) return [];
  const order = parseJson(orderText);
  if (!Array.isArray(order) || !order.every((cardId) => typeof cardId === "string")) {
    console.warn(`The ${CARD_ORDER_FILE} in "${boardFolder}" is not a JSON list of card ids; the cards follow by id.`);
    return [];
  }
  return order;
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

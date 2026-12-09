// What the server and the window send each other.

export type Theme = "dark" | "light";

export interface Settings {
  theme: Theme;
}

export interface BoardSummary {
  id: string;
  name: string;
}

export interface CreateBoardRequest {
  name: string;
  sourcePaths: string[];
  interestLine: string;
}

export interface AddSourcesRequest {
  sourcePaths: string[];
}

/** Number of board columns a card spans. */
export type CardWidth = 1 | 2 | 3;

export interface CardView {
  id: string;
  width: CardWidth;
  /** Changes whenever the content of the card file changes, such as when a run changes the card's width, so that the window loads the card again. */
  version: string;
  pinned: boolean;
  /** The user has given the card a thumbs up. */
  thumbsUp: boolean;
  /** Made in the last run. */
  isNew: boolean;
}

/** A run that is going. */
export interface RunReport {
  /** When the run started, as an ISO date. */
  startedAt: string;
  /** What the agent program last reported it is doing. */
  progress: string;
  /** One more run was asked for during this run, by a prompt for example; it starts when this run ends. */
  isNextRunWaiting: boolean;
}

/** What the user can do to one card; each is written to the board's log of interactions. */
export const CARD_ACTIONS = ["thumbs-up", "withdraw-thumbs-up", "thumbs-down", "pin", "unpin"] as const;
export type CardAction = (typeof CARD_ACTIONS)[number];

export interface CardActionRequest {
  action: CardAction;
}

export interface PromptRequest {
  text: string;
  /** The card the prompt is about, when it is sent from an enlarged card. */
  cardId?: string;
}

export interface InterestProfileRequest {
  text: string;
}

export interface BoardReport {
  id: string;
  name: string;
  /** The text of the interest profile. */
  interestProfile: string;
  /** The run that is going on the board, or null when none is. */
  run: RunReport | null;
  /** What the last run reported at its end, such as why it failed or which sources it could not read; null when it reported nothing. */
  endOfRunMessage: string | null;
  /** The cards that are shown: the pinned cards, most recently pinned first, then the others in the card order. */
  cards: CardView[];
}

/** What the enlarged card shows of its card record. */
export interface CardRecordReport {
  /** One line on where the card came from, taken from the card record. */
  lineOfOrigin: string;
  /** The card record as it is in the board folder; it may lack fields. */
  record: Record<string, unknown>;
}

/** Message a card frame posts to the window when its content height changes. */
export const CARD_HEIGHT_MESSAGE = "deep-dive:card-height";
/** Message a card frame posts to the window when files are dragged into it, since the window does not see drags over a card. */
export const CARD_DRAG_MESSAGE = "deep-dive:card-drag";
/** Message a card frame posts to the window when the user presses Escape in it, to ask that the enlarged card be closed. */
export const CARD_CLOSE_MESSAGE = "deep-dive:card-close";
/** Message the window posts to a card frame when the theme changes. */
export const CARD_THEME_MESSAGE = "deep-dive:card-theme";

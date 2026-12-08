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

/** Number of board columns a card spans. */
export type CardWidth = 1 | 2 | 3;

export interface CardView {
  id: string;
  width: CardWidth;
}

export interface BoardReport {
  id: string;
  name: string;
  running: boolean;
  /** The cards that are shown, from most important to least important. */
  cards: CardView[];
}

/** Message a card frame posts to the window when its content height changes. */
export const CARD_HEIGHT_MESSAGE = "deep-dive:card-height";
/** Message the window posts to a card frame when the theme changes. */
export const CARD_THEME_MESSAGE = "deep-dive:card-theme";

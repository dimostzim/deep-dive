// The fixed text given to the agent program in every run.

import { CARD_ORDER_FILE, CARDS_FOLDER, INTEREST_PROFILE_FILE, SOURCES_FOLDER, UNREAD_SOURCES_FILE } from "./board-store.ts";

export const RUN_INSTRUCTION = `You are filling a board of cards in the current folder.
Read the sources in ${SOURCES_FOLDER}/ and the interest profile in ${INTEREST_PROFILE_FILE}.
Write each card as a self-contained HTML page ${CARDS_FOLDER}/<card-id>.html and its card record as ${CARDS_FOLDER}/<card-id>.json.
End each card file with </html>, and write a card's card record only after its card file is complete: the card appears on the board as soon as both are complete.
A card asks for its width in board columns (1, 2 or 3) with <meta name="card-width" content="2">.
Write the card order, from most important to least important, as a JSON list of card ids in ${CARD_ORDER_FILE}.
If you cannot read a source, list it in ${UNREAD_SOURCES_FILE} as a JSON list of {"source": "<its file name in ${SOURCES_FOLDER}/>", "reason": "<why>"}.
`;

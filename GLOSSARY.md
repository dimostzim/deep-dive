# Deep Dive

A prototype tool for one scientist. The user uploads sources, and the tool shows what it finds in them as cards on a visual board.

## Language

**Source**:
Anything the user uploads, such as a paper or a data file.
_Avoid_: Input, document, data, file, thing

**Card**:
One item on the board.
_Avoid_: Tile, pin, widget, result

**Board**:
A set of cards.
_Avoid_: View, dashboard, feed

**Interest profile**:
A short statement of where the research on one board should go and what the user is looking to find, kept by the tool and editable by the user. It never holds results.
_Avoid_: Memory, preferences, user model

**Findings note**:
A short statement of what one board has established, each finding naming the cards behind it, kept by the tool and editable by the user.
_Avoid_: Summary, results, memory

**Findings archive**:
The findings that runs dropped from the findings note of one board, and the earlier wording of findings that runs reworded, each with the date, kept by the tool and only added to.
_Avoid_: History, old findings, trash

**Finding**:
One line of the findings note: a result, a negative result or a dead end.
_Avoid_: Insight, conclusion

**Run**:
One pass in which the tool updates the interest profile, the findings note, the card order and the cards of a board.
_Avoid_: Refresh, update, pass, iteration

**Card record**:
What is kept about where a card came from and how it was made.
_Avoid_: Provenance, metadata, trace, details

**Job**:
One item of the Jobs list of a board: a run, an export, or an analysis plan.
_Avoid_: Task, queue item

**Analysis plan**:
A short plain-language plan for a long analysis, written by a run for an agent to carry out and readable by the user, that waits in the Jobs queue until the user runs or dismisses it. The code and the board folder call it `spec`.
_Avoid_: Spec (in texts the user reads), analysis suggestion, plan, proposal

**Agent program**:
A program installed on the user's machine that, given an instruction, reads files, runs code and writes files by itself.
_Avoid_: Provider, LLM, model, AI, engine

## Card kinds

**Extracted card**:
A card lifted from a source, such as a figure, a table or a piece of code.
_Avoid_: Figure card, quote card

**Computed card**:
A card showing a new result calculated from the user's data files.
_Avoid_: Analysis card, result card

**Insight card**:
A card stating what the model concludes from connecting sources or cards, including that no connection exists.
_Avoid_: Association, link card

**Direction card**:
A text card stating where the work stands: the conclusion that at least two independent results support, its strongest limitation or a competing explanation, and the next test that would tell the two apart, citing the cards it rests on. The card shows the record's "conclusion" under the label "What the results show", followed by "Based on:" and the title of the "supports" card; "limitation" under "What could change this", followed by "See:" and the title of the "against" card; and "nextTest" under "What to do next", followed by the analysis plan's actions or state.
_Avoid_: Summary card, conclusion, roadmap

**Question card**:
A text card that asks the user one question at a fork in the work that only the user can decide: the question in one line of at most 12 words, "Why?", which shows in one sentence of at most 30 words what the choice changes, options to pick, each a label of at most 8 words with the cards that support it, one of them recommended, and a field to type an answer; the answer goes into the interest profile. The start-up questions of a new board have the same form, and the app refuses a question with a longer text: it has the start-up questions run write a refused start-up question again once, and says how many questions it left out, on the start-up screen for start-up questions and after the run for question cards. At most two question cards are open at a time, and apart from them at most two start-up question cards, made from the start-up questions the user did not answer; when a run ends, the app takes off a question card beyond its two, and one that asks again a question that was asked.
_Avoid_: Prompt card, poll, survey

**Suggestion card**:
A card proposing a paper or online resource not yet on the board to add as a source, with the reason.
_Avoid_: Recommendation, idea card

## Card states

**Pinned**:
A card the user fixed at the top of the board.

**New**:
A card created, or brought back, in the last run.

**Prominent**:
A new extracted, computed or insight card that the run seeing the whole board, or the prompt run that made it, chose to show on the board; at most three per run, or one per part of a prompt that asks for several things.
_Avoid_: Top card, featured, highlighted

**More results**:
The place after the cards of the board, closed until the user opens it, that holds the new extracted, computed and insight cards that a run did not choose as prominent; "Show on board" moves one onto the board.
_Avoid_: Hidden cards, other results, archive

**Set aside**:
The place after More results, closed until the user opens it, that holds the cards the user set aside from the card's feedback, without removing them; "Bring back", a pin or a thumbs up moves one back onto the board.
_Avoid_: Send to end, demoted, sent to the end

import { FileClock, RefreshCw, X } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import type { BoardReport, MemoryFileRequest } from "../shared/api.ts";
import {
  addStatedLine,
  DISPUTED_MARK,
  FINDINGS_ARCHIVE_FILE,
  findEarlierDecisions,
  INTEREST_PROFILE_SECTIONS,
  MAX_SHOWN_STATED_LINE_PROPOSALS,
  MEMORY_FILE_NAMES,
  STATED_MARK,
  type ClosedOpenQuestion,
  type EarlierDecision,
  type MemoryFileKind,
  type StatedLineProposal,
} from "../shared/board-memory.ts";
import { keepStatedLine, readMemoryVersions, rebuildFindings, writeMemoryFile } from "./api.ts";
import { MemoryHistory } from "./MemoryHistory.tsx";

/** The user's unsaved edit, and the text it started from. */
interface MemoryEdit {
  base: string;
  draft: string;
}

const TABS: { kind: MemoryFileKind; label: string; placeholder: string }[] = [
  {
    kind: "interest-profile",
    label: "Interest profile",
    placeholder: "Nothing yet. A run writes here where the research should go, and you can write here yourself.",
  },
  {
    kind: "findings",
    label: "Findings",
    placeholder: "Nothing yet. A run writes here what the board has established, with the cards behind each finding.",
  },
];

/** Whether a line of the text is a stated line that a proposal is about. */
function isProposedLine(rawLine: string, proposals: readonly StatedLineProposal[]): boolean {
  const lowerLine = rawLine.toLowerCase();
  return lowerLine.includes(STATED_MARK) && proposals.some((proposal) => rawLine.trimEnd().endsWith(proposal.statedLine));
}

/** Splits the text at its marks, so that they can be shown fainter than the lines they mark. */
const MARK_PATTERN = new RegExp(`(${[STATED_MARK, DISPUTED_MARK].map((mark) => mark.replace(/[[\]]/g, "\\$&")).join("|")})`, "gi");

/**
 * The interest profile and the findings note as plain text, for reading and editing, one at a time. Each shows the
 * text the server reports, so a rewrite by a run appears at once; an unsaved edit of each is kept, and the user is
 * told when a run rewrote the text under it. An edit is saved only while no board run is going, because a board run
 * rewrites both, and an edit of the findings note only while it is not being rebuilt from the cards. The versions of
 * each sit behind one button, and the findings tab has one more that starts a rebuild of the note from the cards.
 */
export function BoardMemory({
  board,
  hidden,
  kindRequest,
  onClose,
  onBoardSaved,
  onOpenCard,
}: {
  board: BoardReport;
  hidden: boolean;
  /** Shows this file, out of its history, each time it is a new request. */
  kindRequest?: { kind: MemoryFileKind };
  onClose: (returnFocus?: boolean) => void;
  onBoardSaved: (board: BoardReport) => void;
  onOpenCard: (cardId: string) => void;
}) {
  const [kind, setKind] = useState<MemoryFileKind>("interest-profile");
  const [edits, setEdits] = useState<Partial<Record<MemoryFileKind, MemoryEdit>>>({});
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  // Blocks a second save that arrives before the first one is answered.
  const isSavingRef = useRef(false);
  // The text is read-only while it is saved, so that nothing typed meanwhile lacks the marks the server adds.
  const [isSaving, setIsSaving] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const highlightsRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string>();
  const shownText = kind === "interest-profile" ? board.interestProfile : board.findings;
  const edit = edits[kind];
  const isRewritten = edit !== undefined && edit.base !== shownText;
  const text = edit?.draft ?? shownText;
  const tab = TABS.find((candidate) => candidate.kind === kind)!;
  const rejectedReason = board.rejectedRewrites?.[kind];
  const isRebuilding = board.targetedRuns.some((run) => run.kind === "findings-rebuild");
  const isSaveBlocked = board.run !== null || (kind === "findings" && isRebuilding);
  const isChangeReverted = board.revertedChanges?.includes(kind) ?? false;
  const waitingProposals = kind === "interest-profile" ? (board.statedLineProposals ?? []) : [];
  // The oldest few; the others show as these are accepted or kept.
  const proposals = waitingProposals.slice(0, MAX_SHOWN_STATED_LINE_PROPOSALS);
  const [earlierDecisions, setEarlierDecisions] = useState<EarlierDecision[]>([]);
  // The inferred open questions that the last version of the interest profile, written by a run, took out.
  const [closedOpenQuestions, setClosedOpenQuestions] = useState<ClosedOpenQuestion[]>([]);
  // The number of the last version of the interest profile, which an accepted proposal applies to; undefined until read.
  const [profileVersion, setProfileVersion] = useState<number>();
  // How many findings the current version of the findings note dropped that named cards whose source changed.
  const [droppedWithSourceChangedCards, setDroppedWithSourceChangedCards] = useState(0);
  // A one-click change of the interest profile applies to the text the server reports, so it waits for an unsaved edit.
  const isOneClickChangeBlocked = isSaveBlocked || isSaving || edits["interest-profile"] !== undefined;

  useEffect(() => {
    if (kindRequest === undefined) return;
    setKind(kindRequest.kind);
    setIsHistoryOpen(false);
    setError(undefined);
  }, [kindRequest]);

  useEffect(() => {
    if (hidden) return;
    let isCurrent = true;
    readMemoryVersions(board.id, kind).then(
      ({ versions }) => {
        if (!isCurrent) return;
        if (kind === "interest-profile") {
          setEarlierDecisions(findEarlierDecisions(versions));
          setClosedOpenQuestions(versions.at(-1)?.closedOpenQuestions ?? []);
          setProfileVersion(versions.at(-1)?.number ?? 0);
        } else setDroppedWithSourceChangedCards(versions.at(-1)?.droppedWithSourceChangedCards ?? 0);
      },
      (error: Error) => isCurrent && setError(error.message),
    );
    return () => {
      isCurrent = false;
    };
  }, [hidden, kind, board.id, shownText]);

  useEffect(() => {
    if (hidden) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (sectionRef.current?.closest("[inert]") !== null) return;
      if (document.querySelector(".add-card-backdrop, .enlarged-backdrop") !== null) return;
      event.preventDefault();
      onClose(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hidden, onClose]);

  const setEdit = (next: MemoryEdit | undefined) => setEdits((current) => ({ ...current, [kind]: next }));

  async function save() {
    if (edit === undefined || isSavingRef.current) return;
    isSavingRef.current = true;
    setIsSaving(true);
    setError(undefined);
    const savedKind = kind;
    try {
      onBoardSaved(await writeMemoryFile(board.id, savedKind, { text: edit.draft }));
      setEdits((current) => ({ ...current, [savedKind]: undefined }));
    } catch (error) {
      setError((error as Error).message);
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }

  /** Saves the interest profile changed in one click: a decision put back as the user's own edit, or an accepted proposal. */
  async function saveChangedProfile(change: MemoryFileRequest) {
    if (isSavingRef.current) return;
    isSavingRef.current = true;
    setIsSaving(true);
    setError(undefined);
    try {
      onBoardSaved(await writeMemoryFile(board.id, "interest-profile", change));
    } catch (error) {
      setError((error as Error).message);
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }

  async function keep(proposal: StatedLineProposal) {
    setError(undefined);
    try {
      onBoardSaved(await keepStatedLine(board.id, proposal.id));
    } catch (error) {
      setError((error as Error).message);
    }
  }

  async function rebuild() {
    setError(undefined);
    try {
      onBoardSaved(await rebuildFindings(board.id));
    } catch (error) {
      setError((error as Error).message);
    }
  }

  return (
    <section ref={sectionRef} className="board-memory" hidden={hidden} aria-label="Interest profile and findings">
      <header>
        <div className="board-memory-tabs" role="tablist" aria-label="Interest profile and findings">
          {TABS.map((candidate) => (
            <button
              key={candidate.kind}
              type="button"
              role="tab"
              aria-selected={candidate.kind === kind}
              className={candidate.kind === kind ? "board-memory-tab active" : "board-memory-tab"}
              onClick={() => {
                setKind(candidate.kind);
                setError(undefined);
              }}
            >
              {candidate.label}
              {edits[candidate.kind] !== undefined && <span className="board-memory-unsaved" aria-label="unsaved edit" title="Unsaved edit" />}
            </button>
          ))}
        </div>
        <div className="board-memory-actions">
          {kind === "findings" && (
            <button
              type="button"
              className="board-memory-rebuild-button"
              onClick={rebuild}
              disabled={board.run !== null || isRebuilding}
              title={
                board.run !== null
                  ? "The findings note can be rebuilt when the run has ended."
                  : "Write the findings note anew from the cards, pinned cards first. Findings that leave it are kept in the findings archive."
              }
            >
              <RefreshCw size={13} strokeWidth={1.85} aria-hidden="true" className={isRebuilding ? "spin" : undefined} />
              {isRebuilding ? "Rebuilding…" : "Rebuild from cards"}
            </button>
          )}
          <button
            type="button"
            className={isHistoryOpen ? "board-memory-history-button active" : "board-memory-history-button"}
            onClick={() => setIsHistoryOpen((isOpen) => !isOpen)}
            aria-pressed={isHistoryOpen}
            aria-label={`History of the ${MEMORY_FILE_NAMES[kind]}`}
            title="History"
          >
            <FileClock size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
          <button type="button" className="close" onClick={() => onClose(true)} aria-label="Close the interest profile and findings" title="Close">
            <X size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </div>
      </header>
      {isHistoryOpen ? (
        <MemoryHistory key={kind} board={board} kind={kind} onBoardSaved={onBoardSaved} onDone={() => setIsHistoryOpen(false)} />
      ) : (
        <>
          {proposals.length > 0 && (
            <ul className="stated-line-proposals" aria-label="Proposed changes to stated lines">
              {proposals.map((proposal) => (
                <li key={proposal.id} className="stated-line-proposal">
                  <p className="stated-line-proposal-line">{proposal.statedLine}</p>
                  <p className="stated-line-proposal-change">
                    {proposal.newText === undefined ? (
                      <>
                        <strong>Retire</strong>
                        {proposal.waitingLine !== undefined && (
                          <>
                            {" "}
                            and add to {proposal.waitingLine.section}: {proposal.waitingLine.text}
                          </>
                        )}
                      </>
                    ) : (
                      <>
                        <strong>Replace with</strong> {proposal.newText}
                      </>
                    )}
                  </p>
                  <p className="stated-line-proposal-reason">{proposal.reason}</p>
                  <div className="stated-line-proposal-actions">
                    {proposal.waitingLine !== undefined && <span className="stated-line-proposal-keep-note">Keep: the new line is not added.</span>}
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => keep(proposal)}
                      title={`Keep the line as it is${proposal.waitingLine === undefined ? "" : " and do not add the new line"}; a run does not propose this again unless you say something new about it`}
                    >
                      Keep
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={isOneClickChangeBlocked || profileVersion === undefined}
                      onClick={() => saveChangedProfile({ acceptProposal: proposal.id, version: profileVersion! })}
                    >
                      Accept
                    </button>
                  </div>
                </li>
              ))}
              {waitingProposals.length > proposals.length && (
                <li className="muted">
                  {waitingProposals.length - proposals.length} more {waitingProposals.length - proposals.length === 1 ? "proposal waits" : "proposals wait"}; each shows when you accept or keep one of these.
                </li>
              )}
            </ul>
          )}
          <div className="board-memory-editor">
            {/* Draws the text behind the textarea, whose own text is transparent, so that the marks can be fainter and a line with a proposal stands out. */}
            <div ref={highlightsRef} className="board-memory-highlights" aria-hidden="true">
              {text.split("\n").map((rawLine, lineIndex) => (
                <Fragment key={lineIndex}>
                  {lineIndex > 0 && "\n"}
                  <span className={isProposedLine(rawLine, proposals) ? "board-memory-proposed" : undefined}>
                    {rawLine.split(MARK_PATTERN).map((part, index) =>
                      index % 2 === 1 ? (
                        <span key={index} className={part.toLowerCase() === STATED_MARK ? "board-memory-mark" : "board-memory-mark disputed"}>
                          {part}
                        </span>
                      ) : (
                        part
                      ),
                    )}
                  </span>
                </Fragment>
              ))}
              {/* A last empty line needs a character to take up its height, as it does in the textarea. */}
              {"​"}
            </div>
            <textarea
              value={text}
              onChange={(event) => {
                const draft = event.target.value;
                // An edit taken back is no edit, so a rewrite by a run shows again.
                setEdit(draft === shownText ? undefined : { base: edit?.base ?? shownText, draft });
              }}
              onScroll={(event) => {
                if (highlightsRef.current !== null) highlightsRef.current.scrollTop = event.currentTarget.scrollTop;
              }}
              readOnly={isSaving}
              placeholder={tab.placeholder}
              aria-label={`${tab.label} text`}
              spellCheck={false}
            />
          </div>
          {kind === "interest-profile" && earlierDecisions.length > 0 && (
            <section className="earlier-decisions" aria-label="Earlier decisions">
              <h3>Earlier decisions</h3>
              <ul>
                {earlierDecisions.map((decision) => (
                  <li key={decision.text}>
                    <span className="earlier-decision-text">{decision.text}</span>
                    <time dateTime={decision.time}>{new Date(decision.time).toLocaleDateString()}</time>
                    <button
                      type="button"
                      disabled={isOneClickChangeBlocked}
                      onClick={() => saveChangedProfile({ text: addStatedLine(board.interestProfile, decision.section ?? INTEREST_PROFILE_SECTIONS[1], decision.text) })}
                      title={`Put it back${decision.section === undefined ? "" : ` under ${decision.section}`} as a stated line`}
                    >
                      Put back
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {kind === "interest-profile" && closedOpenQuestions.length > 0 && (
            <section className="closed-open-questions" aria-label="Open questions closed by the last run">
              <h3>Open questions closed by the last run</h3>
              <ul>
                {closedOpenQuestions.map((closed) => (
                  <li key={closed.question}>
                    <span>{closed.question}</span>
                    <span className="muted">
                      {"finding" in closed ? `Answered by the finding: ${closed.finding}` : "outOfScope" in closed ? `Put out of scope: ${closed.outOfScope}` : `Reworded as: ${closed.rewordedAs}`}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {(proposals.length > 0 || earlierDecisions.length > 0) && edit !== undefined && kind === "interest-profile" && (
            <p className="muted">Save or discard your edit to accept a proposal or put a decision back.</p>
          )}
          {kind === "findings" && droppedWithSourceChangedCards > 0 && (
            <p className="muted">
              {droppedWithSourceChangedCards === 1 ? "1 finding" : `${droppedWithSourceChangedCards} findings`} that named cards made from a source that
              was removed or replaced by another version left the note in its last version. History shows which; the findings archive,{" "}
              {FINDINGS_ARCHIVE_FILE} in the board folder, keeps them with that reason.
            </p>
          )}
          {kind === "findings" && board.statedFindingsWithSourceChangedCards !== undefined && (
            <p className="muted">
              {board.statedFindingsWithSourceChangedCards.length === 1
                ? "A finding you wrote rests only on cards made from a source that was removed or replaced by another version. Runs keep it as you wrote it, so edit or remove it if it no longer holds: "
                : "Findings you wrote rest only on cards made from a source that was removed or replaced by another version. Runs keep them as you wrote them, so edit or remove those that no longer hold: "}
              {board.statedFindingsWithSourceChangedCards.map((text) => `"${text}"`).join(", ")}.
            </p>
          )}
          {kind === "findings" && board.findingsOnRemadeCards !== undefined && (
            <ul className="findings-on-remade-cards" aria-label="Findings that name remade cards">
              {board.findingsOnRemadeCards.map(({ finding, restsOnRemade }) => (
                <li key={finding} className="muted">
                  <span className="findings-on-remade-cards-finding">{finding}</span>
                  {restsOnRemade.map((remade, index) => (
                    <span key={remade.id}>
                      {index === 0 ? " Rests on " : " It also rests on "}
                      <button type="button" className="remade-mark-link" onClick={() => onOpenCard(remade.id)}>
                        {remade.title ?? remade.id}
                      </button>
                      , which was remade on {new Date(`${remade.date}T00:00:00`).toLocaleDateString()}.
                    </span>
                  ))}{" "}
                  The next board run checks it.
                </li>
              ))}
            </ul>
          )}
          {rejectedReason !== undefined && <p className="muted">The last rewrite by a run was not accepted: {rejectedReason}</p>}
          {isChangeReverted && <p className="muted">A run that may not change this file changed it; the last accepted version was written back.</p>}
          {isRewritten && (
            <p className="muted">
              The {MEMORY_FILE_NAMES[kind]} changed while you were editing. Save replaces it with your text; Discard shows the new text.
            </p>
          )}
          {edit !== undefined && isSaveBlocked && (
            <p className="muted">Your edit can be saved when the {board.run !== null ? "run" : "rebuild"} has ended.</p>
          )}
          {error !== undefined && <p className="error">{error}</p>}
          <footer>
            <p className="board-memory-hint">Lines you write become {STATED_MARK}; runs keep them.</p>
            {edit !== undefined && (
              <button className="secondary" onClick={() => setEdit(undefined)}>
                Discard
              </button>
            )}
            <button className="primary" onClick={save} disabled={edit === undefined || isSaveBlocked || isSaving}>
              Save
            </button>
          </footer>
        </>
      )}
    </section>
  );
}

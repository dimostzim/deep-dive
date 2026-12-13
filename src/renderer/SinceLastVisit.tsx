import { ChevronRight, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { SinceLastVisitChoice, SinceLastVisitReport } from "../shared/api.ts";
import type { MemoryFileKind } from "../shared/board-memory.ts";

/** The items each group lists at most; the others are counted. */
const MAX_SHOWN_ITEMS_PER_GROUP = 10;

const FINDING_CHANGE_NAMES: Record<SinceLastVisitReport["findings"][number]["change"], string> = {
  added: "Added",
  reworded: "Reworded",
  disputed: "Marked disputed",
  archived: "Moved to the findings archive",
};

const CHOICE_KIND_NAMES: Record<SinceLastVisitChoice["kind"], string> = {
  "start-up-question": "Start-up question",
  "question-card": "Question card",
  "stated-line-proposal": "Proposed change to a stated line",
  spec: "Analysis plan in Jobs",
};

/** "1 new card" or "3 new cards". */
function count(amount: number, one: string, many: string): string {
  return `${amount} ${amount === 1 ? one : many}`;
}

/** The choices that wait, counted by kind, such as "2 questions waiting" and "1 analysis plan waiting". */
function countChoices(choices: readonly SinceLastVisitChoice[]): string[] {
  const questions = choices.filter((choice) => choice.kind === "start-up-question" || choice.kind === "question-card").length;
  const proposals = choices.filter((choice) => choice.kind === "stated-line-proposal").length;
  const analysisPlans = choices.filter((choice) => choice.kind === "spec").length;
  return [
    questions > 0 && count(questions, "question waiting", "questions waiting"),
    proposals > 0 && count(proposals, "proposed change waiting", "proposed changes waiting"),
    analysisPlans > 0 && count(analysisPlans, "analysis plan waiting", "analysis plans waiting"),
  ].filter((part) => part !== false);
}

/** The line as it reads closed, such as "3 new cards, 1 finding changed, 1 analysis plan waiting". */
function summarizeSinceLastVisit(report: SinceLastVisitReport): string {
  return [
    report.newCards.length > 0 && count(report.newCards.length, "new card", "new cards"),
    report.findings.length > 0 && count(report.findings.length, "finding changed", "findings changed"),
    report.direction !== undefined && "the direction changed",
    ...countChoices(report.choices),
    report.failedRuns.length > 0 && count(report.failedRuns.length, "run failed", "runs failed"),
    report.messages.length > 0 && count(report.messages.length, "message", "messages"),
  ]
    .filter((part) => part !== false)
    .join(", ");
}

/**
 * One closed line above the cards that says what changed on the board since the user last left it; opened, it lists the
 * changes by group, each a link to its place. It shows the board as it was at its opening.
 */
export function SinceLastVisit({
  report,
  onOpenCard,
  onOpenMemory,
  onOpenSpec,
  onOpenStartUpQuestions,
  onDismiss,
}: {
  report: SinceLastVisitReport;
  onOpenCard: (cardId: string) => void;
  onOpenMemory: (kind: MemoryFileKind) => void;
  onOpenSpec: (specId: string) => void;
  onOpenStartUpQuestions: () => void;
  onDismiss: () => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const openChoice = (choice: SinceLastVisitChoice) => {
    if (choice.kind === "start-up-question") onOpenStartUpQuestions();
    else if (choice.kind === "question-card") onOpenCard(choice.cardId);
    else if (choice.kind === "stated-line-proposal") onOpenMemory("interest-profile");
    else onOpenSpec(choice.specId);
  };
  return (
    <section className="since-last-visit" aria-label="Since your last visit">
      <div className="since-last-visit-line">
        <button type="button" className="since-last-visit-toggle" aria-expanded={isOpen} onClick={() => setIsOpen((current) => !current)}>
          <ChevronRight size={15} strokeWidth={1.85} aria-hidden="true" />
          <span>Since your last visit: {summarizeSinceLastVisit(report)}</span>
        </button>
        <button type="button" className="since-last-visit-dismiss" onClick={onDismiss} aria-label="Dismiss what changed since your last visit" title="Dismiss">
          <X size={14} strokeWidth={1.85} aria-hidden="true" />
        </button>
      </div>
      {isOpen && (
        <div className="since-last-visit-groups">
          <Group
            heading="New cards"
            items={report.newCards.map((card) => (
              <Link
                key={card.cardId}
                text={card.title ?? card.cardId}
                note={`${card.kind[0]!.toUpperCase()}${card.kind.slice(1)} card${card.isInMoreResults ? ", under More results" : ""}`}
                onClick={() => onOpenCard(card.cardId)}
              />
            ))}
          />
          <Group
            heading="Findings"
            items={report.findings.map((finding, index) => (
              <Link
                key={index}
                text={finding.text}
                note={`${FINDING_CHANGE_NAMES[finding.change]}${finding.isDisputed && finding.change !== "disputed" ? ", disputed" : ""}`}
                onClick={() => onOpenMemory("findings")}
              />
            ))}
          />
          {report.direction !== undefined && (
            <Group
              heading="Direction"
              items={[
                <Link
                  key={report.direction.cardId}
                  text={report.direction.conclusion ?? report.direction.title ?? report.direction.cardId}
                  note="Current direction card"
                  onClick={() => onOpenCard(report.direction!.cardId)}
                />,
              ]}
            />
          )}
          <Group
            heading="Choices waiting"
            items={report.choices.map((choice, index) => (
              <Link
                key={index}
                text={choice.kind === "stated-line-proposal" ? choice.statedLine : choice.kind === "spec" ? choice.title : choice.question}
                note={CHOICE_KIND_NAMES[choice.kind]}
                onClick={() => openChoice(choice)}
              />
            ))}
          />
          <Group
            heading="Runs that failed"
            items={report.failedRuns.map((run, index) => (
              <li key={index} className="since-last-visit-message">
                The run of the analysis plan "{run.title}" failed{run.reason === null ? "." : `: ${run.reason}`}
              </li>
            ))}
          />
          <Group
            heading="Messages"
            items={report.messages.map((sentence, index) => (
              <li key={index} className="since-last-visit-message">
                {sentence}
              </li>
            ))}
          />
        </div>
      )}
    </section>
  );
}

/** A group of the opened line: its heading and its first items, then how many more there are; nothing when it has none. */
function Group({ heading, items }: { heading: string; items: ReactNode[] }) {
  if (items.length === 0) return null;
  return (
    <section className="since-last-visit-group" aria-label={heading}>
      <h3>{heading}</h3>
      <ul>
        {items.slice(0, MAX_SHOWN_ITEMS_PER_GROUP)}
        {items.length > MAX_SHOWN_ITEMS_PER_GROUP && <li className="muted">{items.length - MAX_SHOWN_ITEMS_PER_GROUP} more</li>}
      </ul>
    </section>
  );
}

function Link({ text, note, onClick }: { text: string; note: string; onClick: () => void }) {
  return (
    <li>
      <button type="button" className="since-last-visit-link" onClick={onClick} title={text}>
        <span className="since-last-visit-link-text">{text}</span>
        <span className="since-last-visit-link-note">{note}</span>
      </button>
    </li>
  );
}

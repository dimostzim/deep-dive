import { ChevronRight, ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import type { BoardReport, CardRecordReport } from "../shared/api.ts";
import { findSourcePage, isPdfFileName, nameFigure, parseHttpUrl, readCardRecordFields, type CardRecordField } from "../shared/card-record.ts";
import { openSourcePage, openSuggestionLink, readCardRecord } from "./api.ts";
import { PromptForm } from "./PromptForm.tsx";

// The fields of the card record in the order the full card record shows them; fields the app does not know follow.
const FIELD_LABELS: Record<CardRecordField, string> = {
  kind: "Card kind",
  agentProgram: "Agent program",
  model: "Model",
  date: "Date",
  answers: "Answers",
  source: "Source",
  page: "Page",
  figure: "Figure or table",
  caption: "Caption",
  code: "Code",
  packages: "Packages",
  inputFiles: "Input files",
  packageVersions: "Package versions",
  originalFigure: "Original figure",
  scripts: "Scripts",
  restsOn: "Rests on",
  conclusion: "What the results show",
  limitation: "What could change this",
  nextTest: "What to do next",
  supports: "Supports",
  against: "Against",
  nextTestSpec: "Analysis plan of the next test",
  sources: "Sources",
  question: "Question",
  options: "Options",
  why: "Why",
  preference: "Only you can decide",
  recommendedAnswer: "Recommended answer",
  reasoning: "Reasoning",
  reason: "Reason",
  link: "Link",
  imageName: "Image",
  note: "Note",
  followUpQuestion: "Follow-up question",
};

/**
 * What the enlarged card shows below the card: the caption of an extracted card, one line of origin, which
 * opens the full card record, the button that opens the source of an extracted card or the original figure
 * of a recreated figure, the cards an insight, direction or question card rests on, and, except on a question card, a
 * prompt box that holds the card's follow-up question.
 */
export function EnlargedCardDetails({
  board,
  cardId,
  version,
  isHeld,
  onOpenCard,
  onSendPrompt,
}: {
  board: BoardReport;
  cardId: string;
  /** The version of the card shown; its card record is read again when it changes. */
  version: string;
  /** The card on the board changed since it was shown, so the prompt and the buttons that open what the card names wait. */
  isHeld: boolean;
  /** Opens a card the card rests on, with its band when it waits under More results or Set aside. */
  onOpenCard: (cardId: string) => void;
  onSendPrompt: (text: string, cardId: string) => Promise<unknown>;
}) {
  const [report, setReport] = useState<CardRecordReport>();
  const [isRecordOpen, setIsRecordOpen] = useState(false);
  const [error, setError] = useState<string>();
  const hasPromptOutcome = board.promptHistory?.some((item) => item.outputCardIds.includes(cardId)) ?? false;

  useEffect(() => {
    let cancelled = false;
    readCardRecord(board.id, cardId, version).then(
      (next) => {
        if (!cancelled) setReport(next);
      },
      (err: Error) => {
        if (!cancelled) setError(err.message);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [board.id, cardId, version, hasPromptOutcome]);

  if (report === undefined) return <div className="card-details">{error !== undefined && <p className="error">{error}</p>}</div>;
  const fields = readCardRecordFields(report.record);
  const sourcePage = findSourcePage(fields);
  const restsOn = fields.kind === "insight" || fields.kind === "direction" || fields.kind === "question" ? [...new Set(fields.restsOn)] : [];
  const shownCards = new Map(board.cards.map((card) => [card.id, card]));

  return (
    <div className="card-details">
      {fields.kind === "extracted" && fields.caption !== undefined && <p className="caption">{fields.caption}</p>}
      <div className="origin-row">
        <button
          className="line-of-origin"
          onClick={() => setIsRecordOpen(!isRecordOpen)}
          aria-expanded={isRecordOpen}
          title={isRecordOpen ? "Hide the card record" : "Show the card record"}
        >
          <ChevronRight size={13} strokeWidth={1.9} className="origin-chevron" aria-hidden="true" />
          <span>{report.lineOfOrigin}</span>
        </button>
        {report.askedPrompt !== undefined && (
          <p className="asked-prompt" title={report.askedPrompt}>
            <span className="asked-prompt-label">Asked:</span>{" "}
            {`"${report.askedPrompt}"`}
          </p>
        )}
        {sourcePage !== undefined && isPdfFileName(sourcePage.source) && (
          <button
            className="source-page"
            disabled={isHeld}
            onClick={() => {
              setError(undefined);
              openSourcePage(board.id, cardId, { cardVersion: version }).catch((error: Error) => setError(error.message));
            }}
            title={`Open ${sourcePage.source} at page ${sourcePage.page}`}
          >
            <ExternalLink size={12} strokeWidth={1.85} aria-hidden="true" />
            <span>{fields.kind === "computed" ? `Open the original figure at page ${sourcePage.page}` : `Open at page ${sourcePage.page}`}</span>
          </button>
        )}
      </div>
      {isRecordOpen && (
        <CardRecordList
          record={report.record}
          onOpenLink={
            fields.kind === "suggestion" && fields.link !== undefined && !isHeld
              ? () => {
                  setError(undefined);
                  openSuggestionLink(board.id, cardId, { cardVersion: version }).catch((err: Error) => setError(err.message));
                }
              : undefined
          }
        />
      )}
      {restsOn.length > 0 && (
        <div className="rests-on">
          <span className="muted">Rests on</span>
          {restsOn.map((restsOnId) =>
            shownCards.has(restsOnId) ? (
              <button key={restsOnId} onClick={() => onOpenCard(restsOnId)} title={restsOnId}>
                {shownCards.get(restsOnId)!.title ?? restsOnId}
              </button>
            ) : (
              <span key={restsOnId} className="muted" title="This card is not on the board">
                {restsOnId}
              </span>
            ),
          )}
        </div>
      )}
      {/* A question card is answered below the card, so it has no prompt box of its own. */}
      {fields.kind !== "question" && (
        <PromptForm
          className="prompt-box card-prompt"
          initialText={fields.followUpQuestion}
          placeholder="Prompt about this card"
          label="Prompt about this card"
          send={(text) => onSendPrompt(text, cardId)}
          onError={setError}
          isHeld={isHeld}
        />
      )}
      {error !== undefined && <p className="error">{error}</p>}
    </div>
  );
}

function CardRecordList({ record, onOpenLink }: { record: Record<string, unknown>; onOpenLink?: () => void }) {
  const isUserCard = record.kind === "user";
  const fields = [...new Set([...Object.keys(FIELD_LABELS), ...Object.keys(record)])].filter(
    (field) => Object.hasOwn(record, field) && !(isUserCard && record[field] === ""),
  );
  return (
    <dl className="card-record">
      {fields.map((field) => (
        <div key={field}>
          <dt>{Object.hasOwn(FIELD_LABELS, field) ? FIELD_LABELS[field as CardRecordField] : field}</dt>
          <dd>
            <RecordValue field={field} value={record[field]} onOpenLink={onOpenLink} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function RecordValue({ field, value, onOpenLink }: { field: string; value: unknown; onOpenLink?: () => void }) {
  const { originalFigure, packageVersions } = readCardRecordFields({
    originalFigure: field === "originalFigure" ? value : undefined,
    packageVersions: field === "packageVersions" ? value : undefined,
  });
  if (originalFigure !== undefined) return <>{nameFigure(originalFigure)}</>;
  if (packageVersions !== undefined) return <>{Object.entries(packageVersions).map(([name, version]) => `${name} ${version}`).join(", ")}</>;
  if (field === "link" && onOpenLink !== undefined && parseHttpUrl(value) !== undefined) {
    return (
      <button className="record-link" onClick={onOpenLink} title={value as string}>
        <span>{value as string}</span>
        <ExternalLink size={11} strokeWidth={1.85} aria-hidden="true" />
      </button>
    );
  }
  if (typeof value === "string") {
    if (field === "code") return <pre>{value}</pre>;
    if (field === "note") return <span className="record-note">{value}</span>;
    return <>{value}</>;
  }
  if (typeof value === "number" || typeof value === "boolean") return <>{String(value)}</>;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return <>{value.join(", ")}</>;
  if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((item) => typeof item === "string")) {
    return <>{Object.entries(value).map(([name, text]) => `${name} ${text}`).join(", ")}</>;
  }
  return <pre>{JSON.stringify(value, null, 2)}</pre>;
}

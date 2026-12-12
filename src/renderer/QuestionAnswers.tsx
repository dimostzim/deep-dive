import { ArrowUp, Loader2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { QuestionCardInfo } from "../shared/api.ts";

/**
 * The answers to a question: a button for each option, the recommended one marked and each showing beside its answer
 * what the app does next when the user picks it, and a field for a typed answer. Under a question card it answers the card; in the prompt history it changes an
 * earlier answer, which it marks as the current one. Without options only the field is shown.
 */
export function QuestionAnswers({
  question,
  currentAnswer,
  disabled = false,
  onAnswer,
}: {
  question: QuestionCardInfo | undefined;
  currentAnswer?: string;
  disabled?: boolean;
  onAnswer: (answer: string) => Promise<void>;
}) {
  const [typedAnswer, setTypedAnswer] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState<string>();
  const isDisabled = isSending || disabled;

  async function send(answer: string) {
    if (isDisabled) return;
    setIsSending(true);
    setError(undefined);
    try {
      await onAnswer(answer);
      setTypedAnswer("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSending(false);
    }
  }

  function sendTypedAnswer(event: FormEvent) {
    event.preventDefault();
    if (!isDisabled && typedAnswer.trim() !== "") void send(typedAnswer.trim());
  }

  return (
    <div className="question-answers">
      {question !== undefined && (
        <div className="question-options" role="group" aria-label="Answers">
          {question.options.map((option) => {
            const isRecommended = option.answer === question.recommendedAnswer;
            const isCurrent = option.answer === currentAnswer;
            const classNames = ["question-option", isRecommended && "recommended", isCurrent && "current"].filter(Boolean).join(" ");
            return (
              <button
                key={option.answer}
                type="button"
                className={classNames}
                aria-pressed={currentAnswer === undefined ? undefined : isCurrent}
                disabled={isDisabled}
                onClick={() => void send(option.answer)}
              >
                <span className="question-option-answer">
                  {option.answer}
                  {isRecommended && <> <span className="question-recommended">recommended</span></>}
                </span>
                <span className="question-option-effect">{option.effect}</span>
              </button>
            );
          })}
        </div>
      )}
      <form className="question-typed" onSubmit={sendTypedAnswer}>
        <input
          value={typedAnswer}
          onChange={(event) => setTypedAnswer(event.target.value)}
          placeholder={question === undefined ? "Type an answer" : "Or type an answer"}
          aria-label="Type an answer"
          disabled={isDisabled}
        />
        <button type="submit" aria-label="Send the answer" title="Send the answer" disabled={isDisabled || typedAnswer.trim() === ""}>
          {isSending ? (
            <Loader2 size={13} strokeWidth={2} className="spin" aria-hidden="true" />
          ) : (
            <ArrowUp size={13} strokeWidth={2} aria-hidden="true" />
          )}
        </button>
      </form>
      {error !== undefined && <p className="question-status error">{error}</p>}
    </div>
  );
}

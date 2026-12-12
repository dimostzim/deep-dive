import { ArrowUp, Loader2 } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import type { QuestionCardInfo } from "../shared/api.ts";

/**
 * The answers to a question: "Why?", which shows what the choice changes, a line of text for each option, the
 * recommended one marked, and a field for a typed answer, followed by `children` on its line. An option of a question
 * card made before short questions also shows what the app does next. With `showsQuestion` the question comes first,
 * with "Why?" beside it. Under a question card it answers the card; in the prompt history it changes an earlier answer,
 * which it marks as the current one. Without options only the field is shown.
 */
export function QuestionAnswers({
  question,
  showsQuestion = false,
  currentAnswer,
  disabled = false,
  onAnswer,
  children,
}: {
  question: QuestionCardInfo | undefined;
  showsQuestion?: boolean;
  currentAnswer?: string;
  disabled?: boolean;
  onAnswer: (answer: string) => Promise<void>;
  children?: ReactNode;
}) {
  const [typedAnswer, setTypedAnswer] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [isWhyOpen, setIsWhyOpen] = useState(false);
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

  const whyButton = question?.why !== undefined && (
    <button type="button" className="question-why-toggle" aria-expanded={isWhyOpen} onClick={() => setIsWhyOpen((open) => !open)}>
      Why?
    </button>
  );

  return (
    <div className="question-answers">
      {showsQuestion && question !== undefined ? (
        <div className="question-line">
          <h3 className="question-text">{question.text}</h3>
          {whyButton}
        </div>
      ) : (
        whyButton
      )}
      {isWhyOpen && <p className="question-why">{question?.why}</p>}
      {question !== undefined && (
        <div className="question-options" role="group" aria-label="Answers">
          {question.options.map((option) => {
            const isRecommended = option.answer === question.recommendedAnswer;
            const isCurrent = option.answer === currentAnswer;
            return (
              <button
                key={option.answer}
                type="button"
                className={isCurrent ? "question-option current" : "question-option"}
                aria-pressed={currentAnswer === undefined ? undefined : isCurrent}
                disabled={isDisabled}
                onClick={() => void send(option.answer)}
              >
                <span className="question-option-answer">
                  {option.answer}
                  {isRecommended && <> <span className="question-recommended">recommended</span></>}
                </span>
                {option.effect !== undefined && <span className="question-option-effect">{option.effect}</span>}
              </button>
            );
          })}
        </div>
      )}
      <div className="question-typed-line">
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
        {children}
      </div>
      {error !== undefined && <p className="question-status error">{error}</p>}
    </div>
  );
}

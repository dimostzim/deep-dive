import { Check, Loader2 } from "lucide-react";
import { useState } from "react";
import type { BoardReport, StartUpQuestionReport } from "../shared/api.ts";
import { acceptRecommendedStartUpAnswers, answerQuestion } from "./api.ts";
import { QuestionAnswers } from "./QuestionAnswers.tsx";
import { ElapsedTime } from "./RunBar.tsx";

/**
 * The "Initializing board…" screen while the start-up questions are shown: each question with its answers, the
 * recommended one preselected, and one button that accepts every recommended answer not yet changed by the user.
 */
export function StartUpQuestions({
  boardId,
  questions,
  startedAt,
  onBoardUpdated,
}: {
  boardId: string;
  questions: StartUpQuestionReport[];
  startedAt: string | undefined;
  onBoardUpdated: (board: BoardReport) => void;
}) {
  const [isAccepting, setIsAccepting] = useState(false);
  const [pendingAnswers, setPendingAnswers] = useState(0);
  const [error, setError] = useState<string>();
  const unanswered = questions.filter((question) => question.answer === undefined);

  async function answer(cardId: string, text: string) {
    setPendingAnswers((count) => count + 1);
    try {
      onBoardUpdated(await answerQuestion(boardId, cardId, { answer: text }));
    } finally {
      setPendingAnswers((count) => count - 1);
    }
  }

  async function acceptRecommendedAnswers() {
    if (isAccepting || pendingAnswers > 0) return;
    setIsAccepting(true);
    setError(undefined);
    try {
      onBoardUpdated(await acceptRecommendedStartUpAnswers(boardId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsAccepting(false);
    }
  }

  return (
    <section className="start-up-questions" aria-labelledby="start-up-questions-title">
      <div className="board-initializing-header">
        <Loader2 size={18} strokeWidth={1.85} className="spin board-initializing-spinner" aria-hidden="true" />
        <h2 id="start-up-questions-title" className="board-initializing-title">
          Initializing board…
        </h2>
        {startedAt !== undefined && <ElapsedTime since={startedAt} className="board-initializing-elapsed" />}
      </div>
      <p className="board-initializing-subtitle">
        While your sources are read, a few questions about what you want from them. Each answer steers the first cards.
      </p>
      <ol className="start-up-question-list">
        {questions.map(({ cardId, question, about, answer: givenAnswer }) => (
          <li key={cardId} className="start-up-question">
            <h3 className="start-up-question-text">{question.text}</h3>
            <p className="start-up-question-about">{about}</p>
            <QuestionAnswers
              question={question}
              currentAnswer={givenAnswer ?? question.recommendedAnswer}
              disabled={isAccepting}
              onAnswer={(text) => answer(cardId, text)}
            />
            {givenAnswer !== undefined && (
              <p className="start-up-question-answered">
                <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                <span>
                  Your answer: <strong>{givenAnswer}</strong>
                </span>
              </p>
            )}
          </li>
        ))}
      </ol>
      <div className="start-up-questions-footer">
        {unanswered.length > 0 && (
          <button
            type="button"
            className="start-up-questions-accept"
            disabled={isAccepting || pendingAnswers > 0}
            onClick={() => void acceptRecommendedAnswers()}
          >
            {isAccepting && <Loader2 size={13} strokeWidth={2} className="spin" aria-hidden="true" />}
            {unanswered.length === 1 ? "Accept the recommended answer" : `Accept the ${unanswered.length} recommended answers`}
          </button>
        )}
        <p className="start-up-questions-note">
          {unanswered.length > 0
            ? "Questions you leave go ahead on the recommended answer once the sources are read, and stay on the board as question cards."
            : "The board follows your answers. Change one here, or later in the prompt history."}
        </p>
      </div>
      {error !== undefined && <p className="question-status error">{error}</p>}
    </section>
  );
}

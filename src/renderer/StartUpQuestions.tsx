import { Check, Loader2, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { BoardReport, StartUpQuestionReport } from "../shared/api.ts";
import { acceptRecommendedStartUpAnswers, answerQuestion, declineStartUpQuestion, startFirstAnalysis } from "./api.ts";
import { QuestionAnswers } from "./QuestionAnswers.tsx";
import { ElapsedTime } from "./RunBar.tsx";

/** What the window says of an answer or a decline: whether the first analysis run is given it. */
const ANSWER_USE_TEXT: Record<NonNullable<StartUpQuestionReport["answerUse"]>, string> = {
  saved: "saved for the first analysis",
  "first-analysis": "used for the first analysis",
  "next-run": "applies from the next run",
};

/**
 * The "Initializing board…" screen while the start-up questions are shown: each question with its answers, the
 * recommended one preselected, and a button that declines it; one button that accepts every recommended answer of the
 * questions the user has not answered or declined; and what
 * the first analysis waits for: the sources to be read, or answers, with how long it still waits and a button that starts
 * it now.
 */
export function StartUpQuestions({
  boardId,
  questions,
  firstAnalysisStartsAt,
  areSourcesBeingRead,
  startedAt,
  onBoardUpdated,
}: {
  boardId: string;
  questions: StartUpQuestionReport[];
  firstAnalysisStartsAt: string | undefined;
  areSourcesBeingRead: boolean;
  startedAt: string | undefined;
  onBoardUpdated: (board: BoardReport) => void;
}) {
  const [isAccepting, setIsAccepting] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [pendingAnswers, setPendingAnswers] = useState(0);
  const [error, setError] = useState<string>();
  const unanswered = questions.filter((question) => question.answer === undefined && question.isDeclined === undefined);

  async function answer(cardId: string, text: string) {
    setPendingAnswers((count) => count + 1);
    try {
      onBoardUpdated(await answerQuestion(boardId, cardId, { answer: text }));
    } finally {
      setPendingAnswers((count) => count - 1);
    }
  }

  async function decline(cardId: string) {
    setPendingAnswers((count) => count + 1);
    setError(undefined);
    try {
      onBoardUpdated(await declineStartUpQuestion(boardId, cardId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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

  async function startNow() {
    setIsStarting(true);
    setError(undefined);
    try {
      onBoardUpdated(await startFirstAnalysis(boardId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsStarting(false);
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
        While your sources are read, a few questions about what you want from them. The first analysis uses the answers given before it
        starts.
      </p>
      <ol className="start-up-question-list">
        {questions.map(({ cardId, question, about, answer: givenAnswer, isDeclined, answerUse }) => (
          <li key={cardId} className="start-up-question">
            <h3 className="start-up-question-text">{question.text}</h3>
            <p className="start-up-question-about">{about}</p>
            <QuestionAnswers
              question={question}
              currentAnswer={givenAnswer ?? question.recommendedAnswer}
              disabled={isAccepting}
              onAnswer={(text) => answer(cardId, text)}
            />
            <div className="start-up-question-status">
              {givenAnswer !== undefined && (
                <p className="start-up-question-answered">
                  <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                  <span>
                    Your answer: <strong>{givenAnswer}</strong>
                  </span>
                  {answerUse !== undefined && <span className={`start-up-question-use ${answerUse}`}>· {ANSWER_USE_TEXT[answerUse]}</span>}
                </p>
              )}
              {isDeclined !== undefined && (
                <p className="start-up-question-answered declined">
                  <X size={13} strokeWidth={2.2} aria-hidden="true" />
                  <span>Declined</span>
                  {answerUse !== undefined && <span className={`start-up-question-use ${answerUse}`}>· {ANSWER_USE_TEXT[answerUse]}</span>}
                </p>
              )}
              {isDeclined === undefined && (
                <button type="button" className="secondary start-up-question-decline" disabled={isAccepting} onClick={() => void decline(cardId)}>
                  Decline
                </button>
              )}
            </div>
          </li>
        ))}
      </ol>
      {areSourcesBeingRead && (
        <div className="start-up-questions-wait" role="status">
          <span>The first analysis waits until the sources are read.</span>
        </div>
      )}
      {firstAnalysisStartsAt !== undefined && (
        <div className="start-up-questions-wait" role="status">
          <span>
            The first analysis starts in <Countdown until={firstAnalysisStartsAt} /> s
          </span>
          <button type="button" className="secondary" disabled={isStarting} onClick={() => void startNow()}>
            Start now
          </button>
        </div>
      )}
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
            ? "Questions you leave go ahead on the recommended answer, and stay on the board as question cards. A declined question does not."
            : "The board follows your answers. Change one here, or later in the prompt history."}
        </p>
      </div>
      {error !== undefined && <p className="question-status error">{error}</p>}
    </section>
  );
}

/** The whole seconds left until `until`, counted down every second, never below 0. */
function Countdown({ until }: { until: string }) {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [until]);

  return <>{Math.max(0, Math.ceil((Date.parse(until) - now) / 1000))}</>;
}

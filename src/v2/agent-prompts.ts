// Minimal, unbiased prompt builders and cross-provider adversarial selector for Deep Dive v2.

import { effectiveVerdict } from "./evaluator.ts";
import type { AuthorStamp, Check, EvaluatedClaim } from "./types.ts";

export interface AdversarialProviderSelection {
  agentProgram: string;
  isCrossProvider: boolean;
  note: string;
}

/**
 * Selects an adversarial review agent program, preferring a provider different from the
 * claim author's program whenever another installed program is available.
 */
export function selectAdversarialProvider(
  claimAuthor: AuthorStamp,
  availablePrograms: readonly string[],
): AdversarialProviderSelection {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of availablePrograms) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(trimmed);
  }

  const first = cleaned[0];
  if (first === undefined) {
    throw new Error("No available agent programs were provided for adversarial review.");
  }

  const authorProgram = claimAuthor.agentProgram?.trim();
  if (!authorProgram) {
    return {
      agentProgram: first,
      isCrossProvider: true,
      note: `Adversarial review assigned to ${first} (claim authored by ${claimAuthor.actor}).`,
    };
  }

  const authorKey = authorProgram.toLowerCase();
  const different = cleaned.find((program) => program.toLowerCase() !== authorKey);
  if (different !== undefined) {
    return {
      agentProgram: different,
      isCrossProvider: true,
      note: `Cross-provider adversarial review: claim authored by ${authorProgram}, assigned to ${different}.`,
    };
  }

  return {
    agentProgram: first,
    isCrossProvider: false,
    note: `Single-provider fallback: only ${first} is installed (same provider as claim author ${authorProgram}).`,
  };
}

/**
 * Builds a minimal, unbiased intake prompt for describing sources and proposing
 * 2-3 starter candidate claims plus concrete check specifications.
 */
export function createIntakePrompt(
  projectQuestion: string,
  scopeNotes: string,
  sourceFiles: readonly string[],
): string {
  const payload = {
    question: projectQuestion.trim(),
    scopeNotes: scopeNotes.trim(),
    sourceFiles: [...sourceFiles],
  };

  return [
    "You are conducting initial scientific intake for a research project.",
    "Inspect the declared source files and produce an unbiased starting summary without assuming the outcome.",
    "",
    "Project input (JSON):",
    JSON.stringify(payload, null, 2),
    "",
    "Tasks:",
    "1. Describe each source file factually: experimental design or provenance, columns/variables, units, sample or cohort identifiers, and obvious caveats or missingness.",
    "2. Propose 2 to 3 concise, falsifiable candidate claims directly addressing the project question. When the question or sources support rival explanations, place rival claims in a shared competingGroupId.",
    "3. For each candidate claim, specify concrete data check or passage check definitions needed to test it: declared input files, explicit parameter values (thresholds, conditions, columns), sampling provenance (cohortIds, unitKind, unitColumn, studyId), and target quantitative metrics.",
    "",
    "Rules:",
    "- Report only what is directly supported by the files; mark gaps as unknown rather than guessing.",
    "- Every quantitative claim must bind its reported numbers to check metrics via live value references rather than unlinked prose numbers.",
    "- Do not invent synthetic data or drop observations silently.",
  ].join("\n");
}

/**
 * Builds a minimal adversarial Break-It prompt focused solely on trying to falsify
 * an evaluated claim using data checks, controls, or contradicting passages.
 */
export function createBreakItPrompt(
  evaluatedClaim: EvaluatedClaim,
  checks: readonly Check[],
  crossProviderNote: string,
): string {
  const checksById = new Map<string, Check>(checks.map((check) => [check.id, check]));
  const linkedChecks = evaluatedClaim.claim.evidence
    .map((link) => {
      const check = checksById.get(link.checkId);
      if (!check) return null;
      const direction = link.direction ?? "same";
      return {
        id: check.id,
        kind: check.kind,
        title: check.title,
        role: link.role,
        checkDefaultRole: check.role,
        direction,
        verdict: check.verdict,
        effectiveVerdict: effectiveVerdict(check, link),
        summary: check.summary,
        declaredInputs: check.declaredInputs,
        dataUnit: {
          unitKind: check.dataUnit.unitKind,
          unitColumn: check.dataUnit.unitColumn,
          studyId: check.dataUnit.studyId,
          unitCount: check.dataUnit.unitIds.length,
          cohortIds: check.dataUnit.cohortIds,
          inputHashes: check.dataUnit.inputHashes,
          derivedFromHashes: check.dataUnit.derivedFromHashes,
        },
        metrics: check.result?.metrics ?? null,
        passage: check.passage
          ? {
              sourceFile: check.passage.sourceFile,
              page: check.passage.page,
              quote: check.passage.quote,
            }
          : null,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const contextPayload = {
    claim: {
      id: evaluatedClaim.claim.id,
      text: evaluatedClaim.renderedText,
      competingGroupId: evaluatedClaim.claim.competingGroupId ?? null,
      primaryStatus: evaluatedClaim.primaryStatus,
      predicates: evaluatedClaim.predicates,
      controlPassed: evaluatedClaim.controlPassed,
      hasUnknownIndependence: evaluatedClaim.hasUnknownIndependence,
      isCompeting: evaluatedClaim.isCompeting,
      existingBreakItSummaries: evaluatedClaim.breakItSummaries,
      staleReasons: evaluatedClaim.staleReasons,
      brokenValueRefs: evaluatedClaim.brokenValueRefs,
    },
    linkedChecks,
  };

  return [
    "You are running an adversarial Break-It review on a single scientific claim.",
    crossProviderNote.trim(),
    "Your sole objective is to try to falsify this claim or expose hidden fragility. If the claim genuinely withstands rigorous scrutiny, report verdict \"supports\" honestly.",
    "",
    "Claim and current evidence (JSON):",
    JSON.stringify(contextPayload, null, 2),
    "",
    "Failure modes to test:",
    "1. Confounders and subgroup reversals (Simpson's paradox, batch effects, site or lab stratification).",
    "2. False independence: shared cohorts, duplicate rows, re-analyzed copies of the same raw file, or overlapping experimental units inflating K.",
    "3. Sensitivity to analytical choices: threshold cutoffs, leave-one-group-out or leave-one-site-out leverage, and permutation null behavior.",
    "4. Control validity: whether negative or baseline controls show a spurious effect comparable to the active arm.",
    "5. Alternative explanations or contradicting evidence in the declared project sources or cited literature.",
    "",
    "Output expectations:",
    "- Propose concrete, reproducible Break-It checks (data checks with explicit parameters or cited passage checks) targeting the sharpest failure mode.",
    "- Do not modify accepted claim prose directly; if the claim should be narrowed, reworded, or retired, submit a pending tracked change with a factual reason.",
    "- Keep findings specific, quantitative, and strictly grounded in the source data.",
  ].join("\n");
}

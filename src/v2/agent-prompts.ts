// Minimal, unbiased prompt builders and cross-provider adversarial selector for Deep Dive v2.

import type { CsvProfile } from "./csv-profile.ts";
import { effectiveVerdict } from "./evaluator.ts";
import type {
  AuthorStamp,
  Check,
  CheckDesign,
  DraftProject,
  EvaluatedClaim,
  ProjectGuidanceItem,
  TrackedChange,
  TrackedChangeKind,
} from "./types.ts";

export interface AdversarialProviderSelection {
  agentProgram: string;
  isCrossProvider: boolean;
  note: string;
}

export interface PromptRejectedChangeNote {
  changeId: string;
  kind: TrackedChangeKind;
  claimId: string;
  proposedText?: string;
  reason: string;
  resolutionNote: string;
}

export interface PromptContextOptions {
  csvProfiles?: readonly CsvProfile[];
  guidance?: readonly ProjectGuidanceItem[];
  rejectedNotes?: readonly PromptRejectedChangeNote[];
}

/**
 * Extracts only rejected tracked changes that carry a non-empty scientist resolutionNote
 * so prompts learn from explicit feedback without noise from silent or auto-rejected edits.
 */
export function extractRejectedChangeNotes(
  trackedChanges: readonly TrackedChange[],
): PromptRejectedChangeNote[] {
  const notes: PromptRejectedChangeNote[] = [];
  for (const change of trackedChanges) {
    if (change.status !== "rejected") continue;
    if (typeof change.resolutionNote !== "string") continue;
    const trimmedNote = change.resolutionNote.trim();
    if (trimmedNote.length === 0) continue;
    notes.push({
      changeId: change.id,
      kind: change.kind,
      claimId: change.claimId,
      ...(change.proposedText !== undefined ? { proposedText: change.proposedText } : {}),
      reason: change.reason,
      resolutionNote: trimmedNote,
    });
  }
  return notes;
}

const MAX_PROMPT_CSV_COLUMNS = 60;

/**
 * Formats profiled CSV columns into a compact JSON-serializable summary for prompts,
 * capping wide tables so genomics matrices do not overflow prompt budgets.
 */
export function summarizeCsvProfilesForPrompt(profiles: readonly CsvProfile[]): Array<{
  fileName: string;
  rowCount: number;
  columns: Array<{
    name: string;
    kind: "numeric" | "categorical";
    numericFraction: number;
    nonEmptyCount: number;
    distinctCount: number;
    sampleValues: string[];
    min?: number;
    max?: number;
  }>;
  omittedColumnCount?: number;
}> {
  return profiles.map((profile) => {
    const shown = profile.columns.slice(0, MAX_PROMPT_CSV_COLUMNS);
    const omitted = profile.columns.length - shown.length;
    return {
      fileName: profile.fileName,
      rowCount: profile.rowCount,
      columns: shown.map((col) => ({
        name: col.name,
        kind: col.numericFraction >= 0.9 && col.nonEmptyCount > 0 ? "numeric" : "categorical",
        numericFraction: Number(col.numericFraction.toFixed(3)),
        nonEmptyCount: col.nonEmptyCount,
        distinctCount: col.distinctCount,
        sampleValues: col.sampleValues,
        ...(col.min !== undefined ? { min: col.min } : {}),
        ...(col.max !== undefined ? { max: col.max } : {}),
      })),
      ...(omitted > 0 ? { omittedColumnCount: omitted } : {}),
    };
  });
}

function collectDesignColumns(design: CheckDesign | undefined): string[] {
  if (!design) return [];
  const cols = new Set<string>();
  cols.add(design.value_column);
  if (design.comparison.kind === "two-group") {
    cols.add(design.comparison.condition_column);
  } else {
    cols.add(design.comparison.threshold_column);
  }
  if (design.unit_column !== undefined) {
    cols.add(design.unit_column);
  }
  for (const groupCol of design.group_columns ?? []) {
    cols.add(groupCol);
  }
  return Array.from(cols);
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
 * Builds an intake prompt that exposes profiled CSV columns, scientist guidance, and prior
 * rejected-change notes, asking for factual observation claims plus one rival set of causal
 * explanations grounded in distinct CSV mechanism columns (or explicit needsData).
 */
export function createIntakePrompt(
  projectQuestion: string,
  scopeNotes: string,
  sourceFiles: readonly string[],
  context: PromptContextOptions = {},
): string {
  const csvProfiles = context.csvProfiles ?? [];
  const guidance = context.guidance ?? [];
  const rejectedNotes = context.rejectedNotes ?? [];

  const payload: Record<string, unknown> = {
    question: projectQuestion.trim(),
    scopeNotes: scopeNotes.trim(),
    sourceFiles: [...sourceFiles],
  };
  if (csvProfiles.length > 0) {
    payload.csvProfiles = summarizeCsvProfilesForPrompt(csvProfiles);
  }
  if (guidance.length > 0) {
    payload.guidance = guidance.map((g) => ({
      id: g.id,
      text: g.text,
      ...(g.claimId !== undefined ? { claimId: g.claimId } : {}),
    }));
  }
  if (rejectedNotes.length > 0) {
    payload.rejectedChangeNotes = rejectedNotes;
  }

  return [
    "You are conducting initial scientific intake for a research project.",
    "Inspect the declared source files and produce an unbiased starting analysis without assuming the outcome.",
    "",
    "Project input (JSON):",
    JSON.stringify(payload, null, 2),
    "",
    "Tasks:",
    "1. Inspect each source file factually: experimental design or provenance, columns/variables, units, sample or cohort identifiers, and obvious caveats or missingness.",
    "2. Propose 2 to 3 concise, falsifiable factual observation claims directly addressing the project question, each backed by a primary data check (or cited passage check).",
    "   - Whenever a primary data check compares two groups or a numeric threshold on a source CSV, declare a valid `design` object on the check (`input_csv`, `value_column`, `comparison`, optional `unit_column` and `group_columns`) so deterministic robustness checks can run automatically.",
    "   - Report finite `metrics`, confidence `intervals` where applicable, and render a figure to `out/figure.svg` (or `out/figure.png`).",
    "3. For the most question-relevant observation claim, also propose one rival set (`proposedCompetingGroupId`) of at least 2 causal explanation claims (`proposedExplainsClaimId`) explaining why that observation occurs:",
    "   - Every causal explanation MUST specify EITHER `proposedMechanismColumn` OR `proposedNeedsData` (never both, never neither).",
    "   - `proposedMechanismColumn` must be a real column from a source CSV, NOT one of the `design` columns of the explained claim's checks, and distinct from every other rival in the group. Pair each mechanism explanation with a primary signature data check in the same proposal whose `params` reference that mechanism column, whose `declaredInputs` include a CSV with that column, and whose link specifies a `predicts` range.",
    "   - Use `proposedNeedsData` (10 to 300 characters, with NO primary or replication evidence links) when a plausible rival mechanism cannot be tested because the required variable is missing from the sources.",
    "   - Do not propose logical-complement negation pairs (such as 'holds everywhere' vs 'varies across groups'); each rival must name a distinct mechanism or missing measurement.",
    "",
    "Rules:",
    "- Report only what is directly supported by the files; mark gaps as unknown rather than guessing.",
    "- Every quantitative claim must bind its reported numbers to check metrics via live value references rather than unlinked prose numbers.",
    "- Respect all scientist `guidance` notes and do not repeat proposals already rejected in `rejectedChangeNotes`.",
    "- Do not invent synthetic data or drop observations silently.",
  ].join("\n");
}

/**
 * Builds an adversarial Break-It prompt focused solely on trying to falsify an evaluated claim
 * using data checks, controls, or contradicting passages, enriched with CSV column profiles,
 * scientist guidance, and prior rejected-change notes.
 */
export function createBreakItPrompt(
  evaluatedClaim: EvaluatedClaim,
  checks: readonly Check[],
  crossProviderNote: string,
  context: PromptContextOptions = {},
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
        ...(check.design !== undefined ? { design: check.design } : {}),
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

  const csvProfiles = context.csvProfiles ?? [];
  const guidance = context.guidance ?? [];
  const rejectedNotes = context.rejectedNotes ?? [];

  const contextPayload: Record<string, unknown> = {
    claim: {
      id: evaluatedClaim.claim.id,
      text: evaluatedClaim.renderedText,
      competingGroupId: evaluatedClaim.claim.competingGroupId ?? null,
      explainsClaimId: evaluatedClaim.claim.explainsClaimId ?? null,
      mechanismColumn: evaluatedClaim.claim.mechanismColumn ?? null,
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
  if (csvProfiles.length > 0) {
    contextPayload.csvProfiles = summarizeCsvProfilesForPrompt(csvProfiles);
  }
  if (guidance.length > 0) {
    contextPayload.guidance = guidance.map((g) => ({
      id: g.id,
      text: g.text,
      ...(g.claimId !== undefined ? { claimId: g.claimId } : {}),
    }));
  }
  if (rejectedNotes.length > 0) {
    contextPayload.rejectedChangeNotes = rejectedNotes;
  }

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
    "- Respect any scientist `guidance` notes and avoid repeating proposals already rejected in `rejectedChangeNotes`.",
    "- Keep findings specific, quantitative, and strictly grounded in the source data.",
  ].join("\n");
}

/**
 * Builds a prompt for generating causal rival explanations for a specific observation claim,
 * exposing CSV column profiles, forbidden design columns, existing rivals (including retired),
 * scientist guidance, and rejected-change notes.
 */
export function createRivalsPrompt(
  claim: EvaluatedClaim,
  project: DraftProject,
  csvProfiles: readonly CsvProfile[] = [],
  guidance: readonly ProjectGuidanceItem[] = project.guidance ?? [],
  rejectedNotes: readonly PromptRejectedChangeNote[] = extractRejectedChangeNotes(project.trackedChanges),
): string {
  const forbiddenDesignColumns = new Set<string>();
  const supportingChecks = claim.claim.evidence
    .map((link) => {
      const check = project.checks[link.checkId];
      if (!check) return null;
      if (check.design) {
        for (const col of collectDesignColumns(check.design)) {
          forbiddenDesignColumns.add(col);
        }
      }
      return {
        id: check.id,
        title: check.title,
        role: link.role,
        verdict: check.verdict,
        summary: check.summary,
        declaredInputs: check.declaredInputs,
        ...(check.design !== undefined ? { design: check.design } : {}),
        metrics: check.result?.metrics ?? null,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const existingRivals = project.claims
    .filter((c) => c.explainsClaimId === claim.claim.id)
    .map((c) => ({
      id: c.id,
      text: c.text,
      competingGroupId: c.competingGroupId ?? null,
      mechanismColumn: c.mechanismColumn ?? null,
      needsData: c.needsData ?? null,
      retired: c.retiredAt !== undefined,
      ...(c.retiredReason !== undefined ? { retiredReason: c.retiredReason } : {}),
    }));

  const payload: Record<string, unknown> = {
    question: project.question,
    scopeNotes: project.scopeNotes,
    targetClaim: {
      id: claim.claim.id,
      text: claim.renderedText,
      primaryStatus: claim.primaryStatus,
      predicates: claim.predicates,
      supportingChecks,
    },
    forbiddenMechanismColumnsFromDesign: Array.from(forbiddenDesignColumns).sort(),
    existingRivals,
    existingClaimIds: project.claims.map((c) => c.id),
    existingCheckIds: Object.keys(project.checks),
  };
  if (csvProfiles.length > 0) {
    payload.csvProfiles = summarizeCsvProfilesForPrompt(csvProfiles);
  }
  if (guidance.length > 0) {
    payload.guidance = guidance.map((g) => ({
      id: g.id,
      text: g.text,
      ...(g.claimId !== undefined ? { claimId: g.claimId } : {}),
    }));
  }
  if (rejectedNotes.length > 0) {
    payload.rejectedChangeNotes = rejectedNotes;
  }

  return [
    "You are generating distinct causal rival explanations for an established observation claim.",
    "Propose genuinely competing mechanistic explanations rather than logical-complement negation pairs.",
    "",
    "Target claim and project context (JSON):",
    JSON.stringify(payload, null, 2),
    "",
    "Requirements (strictly enforced at ingestion):",
    `1. Set \`proposedExplainsClaimId: "${claim.claim.id}"\` and a shared \`proposedCompetingGroupId\` on every rival explanation.`,
    "2. The rival set (existing rivals in that group + your newly proposed rivals) must have at least 2 members, all explaining the same claim.",
    "3. Each explanation must specify EITHER `proposedMechanismColumn` OR `proposedNeedsData` (never both, never neither):",
    "   - If testable with the current CSVs: set `proposedMechanismColumn` to an existing source CSV column that is NOT in `forbiddenMechanismColumnsFromDesign` and NOT already used as `mechanismColumn` by any other rival (including retired rivals). Pair it with a `data` check created in the same proposal, linked with `role: \"primary\"` and a `predicts` range, whose `params` include the mechanism column name and whose `declaredInputs` include a CSV containing that column.",
    "   - If the distinguishing measurement is absent from the sources: set `proposedNeedsData` (10 to 300 characters describing the needed measurement) and attach NO `primary` or `replication` links to that claim.",
    "4. If two or more rivals in the same competing group predict on the same check, their `predicts` ranges on the same metric must NOT overlap (including against existing claims in that group).",
    "5. Report confidence `intervals` on signature checks and render a figure to `out/figure.svg` (or `out/figure.png`).",
    "6. Respect all scientist `guidance` notes and avoid repeating proposals rejected in `rejectedChangeNotes`.",
  ].join("\n");
}

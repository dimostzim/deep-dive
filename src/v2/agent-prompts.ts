// Minimal, unbiased prompt builders and cross-provider adversarial selector for Deep Dive v2.

import type { V2SourceInfo } from "./api-types.ts";
import type { CsvProfile } from "./csv-profile.ts";
import { effectiveVerdict } from "./evaluator.ts";
import type { V2WorkstreamSpec } from "./orchestrator.ts";
import type {
  AuthorStamp,
  Check,
  CheckDesign,
  DraftProject,
  EvaluatedClaim,
  EvaluatedProject,
  ProjectGuidanceItem,
  SearchAttemptRecord,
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

const ANSWER_SUMMARY_STYLE_RULE =
  "2 short plain-English takeaway sentences (~40–50 words max) directly answering the project question and noting the single biggest caveat or gap—NO parenthetical number dumps, confidence intervals, p-values, or raw column names (exact metrics and figures belong in the Findings below)";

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
 * Builds a fast, lightweight orientation and direction-grill prompt that summarizes the dropped files
 * and produces 1 to 3 file-grounded multiple-choice questions before full analysis begins.
 */
export function createDirectionPrompt(
  project: DraftProject,
  sources: readonly V2SourceInfo[],
  csvProfiles: readonly CsvProfile[],
): string {
  const trimmedQuestion = project.question.trim();
  const isBlankQuestion = trimmedQuestion.length === 0;
  const guidance = project.guidance ?? [];

  const payload: Record<string, unknown> = {
    question: trimmedQuestion,
    scopeNotes: project.scopeNotes.trim(),
    sources: sources.map((s) => ({
      name: s.name,
      kind: s.kind,
      sizeBytes: s.sizeBytes,
      ...(s.summary !== undefined ? { summary: s.summary } : {}),
      ...(s.columns !== undefined ? { columns: s.columns } : {}),
    })),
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

  const questionRules = isBlankQuestion
    ? [
        '1. Return EXACTLY 1 question with `"effect": "sets-question"` offering 3 distinct, OVERARCHING high-level research directions spanning the whole set of files (each ~8–14 plain words, max 80 chars, covering genuinely different big-picture angles rather than narrow technical sub-questions), with the strongest option marked `"recommended": true`.',
        "2. Do NOT add question 2 or question 3 while the main research question is still unset—once the scientist picks an overarching direction, Deep Dive will optionally ask any needed follow-up focus questions tailored to it.",
      ]
    : [
        '1. Return 0 to 3 questions. Every question MUST have `"effect": "focus"` sharpening a genuine ambiguity in the scientist\'s question (endpoint/metric choice, subgroup or assay scope, comparison baseline, or key confounder to check).',
        '2. If the scientist\'s question is already clear and specific enough to investigate directly, return `"directionQuestions": []` so investigation starts immediately without extra prompts.',
        '3. NEVER use `"effect": "sets-question"` and NEVER rewrite or replace the scientist\'s typed question.',
      ];

  const questionTaskLine = isBlankQuestion
    ? '2. Set `directionQuestions` in `proposal.json` to EXACTLY 1 crisp multiple-choice question (`"effect": "sets-question"`) proposing 3 distinct, overarching research directions these files can investigate.'
    : '2. Set `directionQuestions` in `proposal.json` to 0 to 3 crisp multiple-choice focus questions (`"effect": "focus"`) ONLY if an answer genuinely changes which analyses or comparisons run next; return `[]` if the question is already specific enough.';

  return [
    "You are conducting a fast, lightweight orientation and direction check before analysis begins.",
    "Do NOT write Python scripts, do NOT run statistical checks, do NOT propose `checks` or `changes`, and do NOT search the web.",
    "",
    "Project input (JSON):",
    JSON.stringify(payload, null, 2),
    "",
    "Tasks:",
    "1. Set `overviewSummary` in `proposal.json` to a clear, high-level plain-English overview for a scientist describing what the dropped files cover and what kinds of questions they can address. Scale length naturally to the number of files, but keep the tone strictly high-level and readable: NO exact row/sample/parameter counts, NO parenthetical metric dumps, and NO raw column names, snake_case identifiers, or file paths.",
    questionTaskLine,
    "",
    "Question rules:",
    ...questionRules,
    "- Anti-filler: ask ONLY if the answer changes which analyses or comparisons run. Never ask something the CSV/TSV column profile already answers.",
    "- Plain scientific English: write every `prompt` and option `label` without raw column names, snake_case identifiers, or filenames (for example, say 'excluding read support' or 'by transcript region' rather than raw column headers).",
    "- Keep each `prompt` at most 120 characters.",
    "- Provide 2 to 4 concrete `options` per question (`{ id, label, recommended? }`), each `label` at most 80 characters, with unique option IDs and EXACTLY ONE option marked `\"recommended\": true`.",
    "- Every question MUST include a non-empty `groundedIn` array listing exact filenames from `sources` or exact column names from `csvProfiles` for internal grounding verification (never shown as UI tags).",
    "- Do NOT ask about web search (the interface already shows a dedicated Allow web search toggle).",
    "- Leave `checks` and `changes` omitted or empty (`[]`), and do NOT use `{{...}}` placeholders.",
  ].join("\n");
}

/**
 * Builds an intake prompt branching on:
 * 1. Blank question: produce `overviewSummary` + 3 concrete `suggestedQuestions`.
 * 2. Papers-only (`csvProfiles.length === 0`): verified verbatim passages, cross-paper
 *    agreements/disagreements, coherent competing hypotheses with `proposedNeedsData`, and `answerSummary`
 *    (no Python scripts over hand-copied PDF numbers).
 * 3. Data or mixed (`csvProfiles.length > 0`): runnable Python checks & figures leading, with papers
 *    providing context, rivals, and cross-checks.
 */
function hasNonPdfSourceFiles(sourceFiles: readonly string[]): boolean {
  return sourceFiles.some((file) => !file.trim().toLowerCase().endsWith(".pdf"));
}

export function createIntakePrompt(
  projectQuestion: string,
  scopeNotes: string,
  sourceFiles: readonly string[],
  context: PromptContextOptions = {},
): string {
  const csvProfiles = context.csvProfiles ?? [];
  const guidance = context.guidance ?? [];
  const rejectedNotes = context.rejectedNotes ?? [];
  const trimmedQuestion = projectQuestion.trim();
  const isPapersOnly = csvProfiles.length === 0 && !hasNonPdfSourceFiles(sourceFiles);

  const payload: Record<string, unknown> = {
    question: trimmedQuestion,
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

  if (trimmedQuestion.length === 0) {
    return [
      "You are conducting initial source inspection for a research project whose question has not been chosen yet.",
      "Inspect the declared source files factually without inventing statistics or fabricating analyses.",
      "",
      "Project input (JSON):",
      JSON.stringify(payload, null, 2),
      "",
      "Tasks:",
      "1. Set `overviewSummary` in `proposal.json` to a clear, high-level plain-English overview for a scientist describing what the source files cover and what kinds of questions they can address. Scale length naturally to the number of files, keeping the tone strictly high-level: NO exact row/sample/parameter counts, NO parenthetical metric dumps, and NO raw column names, snake_case identifiers, or file paths.",
      "2. Set `suggestedQuestions` in `proposal.json` to an array of exactly 3 distinct, overarching high-level research directions (~8–15 plain words each, no leading numbering) spanning the project as a whole rather than narrow technical sub-questions.",
      "3. Only propose high-signal findings (`checks` and `changes`) or open hypotheses if clearly warranted directly by the files; leaving `checks: []` and `changes: []` is completely valid for blank-question intake.",
      ...(isPapersOnly
        ? [
            "4. Because there are no CSV/TSV data files, do NOT write Python scripts over hand-transcribed numbers from PDF tables.",
          ]
        : [
            "4. If you propose any optional quantitative finding from tabular data, back it with a runnable Python data check and bind reported numbers with live value references.",
          ]),
      "",
      "Rules:",
      "- Report only what is directly supported by the source files; never invent synthetic statistics.",
      "- Respect all scientist `guidance` notes and do not repeat proposals already rejected in `rejectedChangeNotes`.",
    ].join("\n");
  }

  if (isPapersOnly) {
    return [
      "You are conducting initial scientific intake for a papers-only research project (no local CSV/TSV data tables).",
      "Inspect the declared source documents factually and produce an unbiased starting synthesis directly addressing the project question.",
      "",
      "Project input (JSON):",
      JSON.stringify(payload, null, 2),
      "",
      "Tasks:",
      "1. Do NOT write Python scripts over hand-transcribed numbers from PDF tables (unless the scientist explicitly requested a quantitative comparison of published values). Use `kind: \"passage\"` checks backed by exact verbatim quotes and accurate page numbers.",
      "2. Extract concise reported findings directly relevant to the project question, backed by verified `kind: \"passage\"` checks (`sourceFile`, `page`, exact verbatim `quote`). Keep each finding's `proposedText` to ONE short, plain-language sentence (ideally under 25 words) with NO parenthetical metric lists, table/figure callouts, or multi-sentence summaries—exact numbers belong in the quoted passage or check `metrics`. NEVER set `proposedNeedsData` on a finding that is already supported by a linked paper excerpt.",
      "3. Surface genuine cross-paper agreements and disagreements clearly: when papers disagree on an effect or mechanism, link both supporting (`verdict: \"supports\"`) and contradicting (`verdict: \"contradicts\"`) passage checks to the same claim so disagreement is explicitly captured.",
      "4. Where the question benefits from competing explanations or unmeasured follow-up questions (for example, runtime, FLOPs, or a missing dataset not reported in the papers), propose coherent competing hypotheses (`proposedCompetingGroupId` and `proposedExplainsClaimId` explaining the SAME observation under the SAME conditions, with NO supporting passage/primary links) and put `proposedNeedsData` (10 to 300 characters) ONLY on those untested hypotheses. Do NOT force a rival group when the question does not benefit from one.",
      "5. Set `proposedRelevanceRole` (`\"direct\" | \"limitation\" | \"alternative\" | \"background\"`) and `proposedRelevanceNote` (1 concise line explaining how it relates to the question) on every proposed claim or hypothesis.",
      `6. Set \`answerSummary\` in \`proposal.json\` to ${ANSWER_SUMMARY_STYLE_RULE}.`,
      "",
      "Rules:",
      "- Quote passages verbatim from the PDF page cited; never paraphrase inside `passage.quote` or guess page numbers.",
      "- Report only what is directly supported by the files; mark gaps as unknown rather than guessing.",
      "- Respect all scientist `guidance` notes and do not repeat proposals already rejected in `rejectedChangeNotes`.",
    ].join("\n");
  }

  return [
    "You are conducting initial scientific intake for a research project with tabular data (and optional papers for context).",
    "Data leads with runnable Python checks and figures; papers provide context, rivals, and cross-checks. Produce an unbiased starting analysis without assuming the outcome.",
    "",
    "Project input (JSON):",
    JSON.stringify(payload, null, 2),
    "",
    "Tasks:",
    "1. Inspect each source file factually: experimental design or provenance, columns/variables, units, sample or cohort identifiers, and obvious caveats or missingness.",
    "2. Propose 2 to 3 concise, falsifiable factual observation claims directly addressing the project question, each backed by a primary data check (and cited passage checks where papers add context or cross-checks). Keep each claim's `proposedText` to ONE short, plain-language sentence (ideally under 25 words) with NO parenthetical metric dumps, CI lists, or table references—put detailed numbers in check `metrics` and `table`. NEVER attach `proposedNeedsData` to a finding already supported by a check.",
    "   - Whenever a primary data check compares two groups or a numeric threshold on a source CSV or TSV, declare a valid `design` object on the check (`input_csv`, `value_column`, `comparison`, optional `unit_column` and `group_columns`) so deterministic robustness checks can run automatically.",
    "   - Report finite `metrics`, confidence `intervals` where applicable, and render a figure to `out/figure.svg` (or `out/figure.png`).",
    "3. Where the question benefits from mechanistic explanations, propose a coherent rival set (`proposedCompetingGroupId`) of at least 2 competing hypotheses (`proposedExplainsClaimId`) explaining the SAME observation under the SAME conditions:",
    "   - Every causal explanation MUST specify EITHER `proposedMechanismColumn` OR `proposedNeedsData` (never both, never neither).",
    "   - `proposedMechanismColumn` must be a real column from a source CSV/TSV, NOT one of the `design` columns of the explained claim's checks, and distinct from every other rival in the group. Pair each mechanism explanation with a primary signature data check in the same proposal whose `params` reference that mechanism column, whose `declaredInputs` include a table with that column, and whose link specifies a `predicts` range.",
    "   - Use `proposedNeedsData` (10 to 300 characters, with NO primary or replication evidence links) when a plausible rival mechanism cannot be tested because the required measurement is missing from the sources.",
    "   - Do NOT force a rival group when the question does not benefit from one, and never propose logical-complement negation pairs.",
    "4. Set `proposedRelevanceRole` (`\"direct\" | \"limitation\" | \"alternative\" | \"background\"`) and `proposedRelevanceNote` (1 concise line explaining how it relates to the question) on every proposed claim or hypothesis.",
    `5. Set \`answerSummary\` in \`proposal.json\` to ${ANSWER_SUMMARY_STYLE_RULE}.`,
    "",
    "Rules:",
    "- Report only what is directly supported by the files; mark gaps as unknown rather than guessing.",
    "- Every quantitative claim must bind its reported numbers to check metrics via live value references rather than unlinked prose numbers.",
    "- Respect all scientist `guidance` notes and do not repeat proposals already rejected in `rejectedChangeNotes`.",
    "- Do not invent synthetic data or drop observations silently.",
  ].join("\n");
}

/**
 * Builds an adversarial Break-It / Challenge prompt focused solely on trying to falsify an evaluated claim
 * using data checks, controls, or contradicting passages, enriched with CSV/TSV column profiles,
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
  const isPapersOnly = csvProfiles.length === 0;

  const contextPayload: Record<string, unknown> = {
    claim: {
      id: evaluatedClaim.claim.id,
      text: evaluatedClaim.renderedText,
      competingGroupId: evaluatedClaim.claim.competingGroupId ?? null,
      explainsClaimId: evaluatedClaim.claim.explainsClaimId ?? null,
      mechanismColumn: evaluatedClaim.claim.mechanismColumn ?? null,
      needsData: evaluatedClaim.claim.needsData ?? null,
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
    "You are running an adversarial Break-It challenge on a single scientific claim.",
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
    "- Propose concrete, reproducible Break-It checks (data checks with explicit parameters or verified verbatim passage checks) targeting the sharpest failure mode.",
    "- If the current project files do NOT contain the measurements needed to test this hypothesis or challenge this finding, do NOT fake a test or invent a weak proxy — instead propose a `reword-claim` (or `add-claim`) setting `proposedNeedsData` (10 to 300 characters) to the exact missing measurement.",
    ...(isPapersOnly
      ? [
          "- Because there are no CSV/TSV data files, do NOT write Python scripts over hand-transcribed numbers from PDF tables; use verified verbatim passage checks or set `proposedNeedsData`.",
        ]
      : []),
    "- Do not modify accepted claim prose directly; if the claim should be narrowed, reworded, or retired, submit a pending tracked change with a factual reason.",
    "- Respect any scientist `guidance` notes and avoid repeating proposals already rejected in `rejectedChangeNotes`.",
    "- Keep findings specific, quantitative, and strictly grounded in the source data.",
  ].join("\n");
}

/**
 * Builds a prompt for generating causal rival explanations for a specific observation claim,
 * exposing CSV/TSV column profiles, forbidden design columns, existing rivals (including retired),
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
    "You are generating distinct competing causal hypotheses for an established observation claim.",
    "Propose genuinely competing mechanistic explanations explaining the SAME observation under the SAME conditions rather than logical-complement negation pairs.",
    "",
    "Target claim and project context (JSON):",
    JSON.stringify(payload, null, 2),
    "",
    "Requirements (strictly enforced at ingestion):",
    `1. Set \`proposedExplainsClaimId: "${claim.claim.id}"\` and a shared \`proposedCompetingGroupId\` on every competing hypothesis.`,
    "2. The rival set (existing rivals in that group + your newly proposed rivals) must have at least 2 members, all explaining the same claim under the same conditions.",
    "3. Each explanation must specify EITHER `proposedMechanismColumn` OR `proposedNeedsData` (never both, never neither):",
    "   - If testable with the current CSV/TSV tables: set `proposedMechanismColumn` to an existing source CSV/TSV column that is NOT in `forbiddenMechanismColumnsFromDesign` and NOT already used as `mechanismColumn` by any other rival (including retired rivals). Pair it with a `data` check created in the same proposal, linked with `role: \"primary\"` and a `predicts` range, whose `params` include the mechanism column name and whose `declaredInputs` include a table containing that column.",
    "   - If the distinguishing measurement is absent from the sources: set `proposedNeedsData` (10 to 300 characters describing the exact missing measurement) and attach NO `primary` or `replication` links to that claim.",
    "4. If two or more rivals in the same competing group predict on the same check, their `predicts` ranges on the same metric must NOT overlap (including against existing claims in that group).",
    "5. Set `proposedRelevanceRole` (`\"direct\" | \"alternative\" | \"limitation\" | \"background\"`) and `proposedRelevanceNote` (1 concise line) on each proposed hypothesis.",
    "6. Report confidence `intervals` on signature checks and render a figure to `out/figure.svg` (or `out/figure.png`).",
    "7. Respect all scientist `guidance` notes and avoid repeating proposals rejected in `rejectedChangeNotes`.",
  ].join("\n");
}

function buildCompactProjectContextPayload(
  project: DraftProject,
  evaluated: EvaluatedProject,
  sources: readonly V2SourceInfo[],
  context: PromptContextOptions = {},
  targetClaim?: EvaluatedClaim,
): Record<string, unknown> {
  const csvProfiles = context.csvProfiles ?? [];
  const guidance = context.guidance ?? project.guidance ?? [];
  const rejectedNotes = context.rejectedNotes ?? extractRejectedChangeNotes(project.trackedChanges);

  const payload: Record<string, unknown> = {
    question: project.question,
    scopeNotes: project.scopeNotes,
    sources: sources.map((s) => ({
      name: s.name,
      kind: s.kind,
      ...(s.origin !== undefined ? { origin: s.origin } : {}),
      summary: s.summary,
      ...(s.columns !== undefined ? { columns: s.columns } : {}),
    })),
    existingClaimIds: project.claims.map((c) => c.id),
    existingCheckIds: Object.keys(project.checks),
    activeClaims: evaluated.claims
      .filter((c) => c.claim.retiredAt === undefined)
      .map((c) => ({
        id: c.claim.id,
        text: c.renderedText,
        primaryStatus: c.primaryStatus,
        ...(c.claim.competingGroupId !== undefined ? { competingGroupId: c.claim.competingGroupId } : {}),
        ...(c.claim.explainsClaimId !== undefined ? { explainsClaimId: c.claim.explainsClaimId } : {}),
        ...(c.claim.needsData !== undefined ? { needsData: c.claim.needsData } : {}),
        ...(c.claim.relevanceRole !== undefined ? { relevanceRole: c.claim.relevanceRole } : {}),
        ...(c.hasPassageDisagreement ? { hasPassageDisagreement: true } : {}),
      })),
  };

  if (targetClaim !== undefined) {
    payload.targetClaim = {
      id: targetClaim.claim.id,
      text: targetClaim.renderedText,
      primaryStatus: targetClaim.primaryStatus,
      predicates: targetClaim.predicates,
      isCompeting: targetClaim.isCompeting,
      hasUnknownIndependence: targetClaim.hasUnknownIndependence,
      ...(targetClaim.claim.needsData !== undefined ? { needsData: targetClaim.claim.needsData } : {}),
      evidence: targetClaim.claim.evidence,
    };
  }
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
  return payload;
}

/**
 * Builds a prompt for a scientist's free-form Ask or Literature request.
 */
export function createAskPrompt(
  userPrompt: string,
  kind: "ask" | "literature",
  project: DraftProject,
  evaluated: EvaluatedProject,
  sources: readonly V2SourceInfo[],
  context: PromptContextOptions & { targetClaim?: EvaluatedClaim } = {},
): string {
  const csvProfiles = context.csvProfiles ?? [];
  const isPapersOnly = csvProfiles.length === 0;
  const contextPayload = buildCompactProjectContextPayload(
    project,
    evaluated,
    sources,
    context,
    context.targetClaim,
  );

  return [
    kind === "literature"
      ? "You are conducting a focused literature and provenance check for this research project."
      : "You are answering a scientist's research request by adding reproducible evidence checks or tracked claim proposals.",
    "",
    "Scientist request:",
    userPrompt.trim(),
    "",
    "Project context (JSON):",
    JSON.stringify(contextPayload, null, 2),
    "",
    "Guidelines:",
    "- Keep each proposed finding concise (1 plain sentence, at most 3 numbers, bound via live value references for data checks) and set `proposedRelevanceRole` (`\"direct\" | \"limitation\" | \"alternative\" | \"background\"`) plus `proposedRelevanceNote` (1 line).",
    "- If the current project files do NOT contain the measurements needed to test a hypothesis or answer this request quantitatively, do NOT fake a test — propose a `reword-claim` or `add-claim` setting `proposedNeedsData` (10 to 300 characters) to the exact missing measurement.",
    ...(isPapersOnly
      ? [
          "- Because there are no CSV/TSV data files, do NOT write Python scripts over hand-transcribed numbers from PDF tables unless the scientist explicitly requested a quantitative comparison of published values. Use verified verbatim `kind: \"passage\"` checks.",
        ]
      : []),
    `- Update \`answerSummary\` in \`proposal.json\` if the new evidence sharpens the direct answer: write ${ANSWER_SUMMARY_STYLE_RULE}.`,
    "- Respect all scientist `guidance` notes and avoid repeating proposals rejected in `rejectedChangeNotes`.",
  ].join("\n");
}

/**
 * Builds a prompt when the scientist states a hypothesis (e.g. "I think X causes Y..."):
 * formalizes the hypothesis with a distinguishing prediction, adds at least one coherent competing
 * hypothesis, and tests against available data OR sets `proposedNeedsData`.
 */
export function createHypothesisPrompt(
  hypothesisText: string,
  project: DraftProject,
  evaluated: EvaluatedProject,
  sources: readonly V2SourceInfo[],
  context: PromptContextOptions & { targetClaim?: EvaluatedClaim } = {},
): string {
  const csvProfiles = context.csvProfiles ?? [];
  const isPapersOnly = csvProfiles.length === 0;
  const contextPayload = buildCompactProjectContextPayload(
    project,
    evaluated,
    sources,
    context,
    context.targetClaim,
  );

  return [
    "The scientist has proposed a research hypothesis to formalize, pit against a coherent rival, and test against the project sources.",
    "",
    "Scientist hypothesis:",
    hypothesisText.trim(),
    "",
    "Project context (JSON):",
    JSON.stringify(contextPayload, null, 2),
    "",
    "Tasks:",
    "1. Formalize the scientist's hypothesis as a crisp, falsifiable 1-sentence claim with a distinguishing prediction (and set `proposedRelevanceRole` + `proposedRelevanceNote`).",
    "2. Add at least one coherent competing hypothesis in the same `proposedCompetingGroupId` explaining the SAME observation under the SAME conditions (never a trivial negation pair).",
    "   - If the hypotheses explain an existing observation claim, set `proposedExplainsClaimId` to that claim's ID and follow the causal rival rules (each member sets EITHER a distinct `proposedMechanismColumn` paired with a signature data check + `predicts` OR `proposedNeedsData` with no primary/replication links).",
    "3. Test the hypothesis honestly against the current project sources:",
    ...(isPapersOnly
      ? [
          "   - Because there are no local CSV/TSV data tables, do NOT write Python scripts over hand-copied PDF numbers; use verified verbatim `kind: \"passage\"` checks where papers address the hypothesis, and set `proposedNeedsData` (10 to 300 characters) naming the exact missing measurement whenever the papers cannot decide between the competing hypotheses.",
        ]
      : [
          "   - If the current CSV/TSV tables contain the required measurements, write a reproducible Python check reporting confidence `intervals` and non-overlapping `predicts` ranges for the competing hypotheses, plus a figure (`out/figure.svg`).",
          "   - If the current project files do NOT contain the measurements needed to test the hypothesis, do NOT fake a test — set `proposedNeedsData` (10 to 300 characters) to the exact missing measurement.",
        ]),
    "4. Respect all scientist `guidance` notes and avoid repeating proposals rejected in `rejectedChangeNotes`.",
  ].join("\n");
}

/**
 * Builds a prompt for a papers-only cross-paper disagreement & verification pass (used in Full Auto).
 */
export function createPapersComparisonPrompt(
  project: DraftProject,
  evaluated: EvaluatedProject,
  sources: readonly V2SourceInfo[],
  context: PromptContextOptions = {},
): string {
  const contextPayload = buildCompactProjectContextPayload(project, evaluated, sources, context);

  return [
    "You are running a cross-paper disagreement and verification pass across the project's papers.",
    "Check every active claim against ALL other PDF sources in `sources/` to find independent corroboration, direct contradictions, methodological differences, or unstated caveats.",
    "",
    "Project context (JSON):",
    JSON.stringify(contextPayload, null, 2),
    "",
    "Tasks:",
    "1. Do NOT write Python scripts over hand-transcribed numbers from PDF tables. Use `kind: \"passage\"` checks with exact verbatim quotes and accurate page numbers.",
    "2. For each active claim, inspect other papers that have not yet been cited on that claim:",
    "   - Attach verified `kind: \"passage\"` checks with `verdict: \"supports\"` when another paper independently corroborates the claim, or `verdict: \"contradicts\"` when another paper reports conflicting results, null effects, or opposite direction.",
    "   - If papers disagree because of differing assays, cohorts, or conditions, explain the methodological conflict clearly and propose a `reword-claim` or competing hypothesis with `proposedNeedsData` naming the exact experiment or dataset needed to resolve the disagreement.",
    `3. Update \`answerSummary\` in \`proposal.json\` if cross-paper comparison changes or sharpens the overall answer: write ${ANSWER_SUMMARY_STYLE_RULE}.`,
    "4. Respect all scientist `guidance` notes and avoid repeating proposals rejected in `rejectedChangeNotes`.",
  ].join("\n");
}

/**
 * Builds a prompt for incremental analysis of newly dropped local files against open hypotheses
 * and existing findings.
 */
export function createReadNewSourcesPrompt(
  project: DraftProject,
  evaluated: EvaluatedProject,
  newSourceNames: readonly string[],
  allSources: readonly V2SourceInfo[],
  context: PromptContextOptions = {},
): string {
  const csvProfiles = context.csvProfiles ?? [];
  const newNamesSet = new Set(newSourceNames);
  const hasNewTabular = allSources.some((s) => newNamesSet.has(s.name) && (s.kind === "csv" || s.kind === "tsv"));
  const contextPayload = buildCompactProjectContextPayload(project, evaluated, allSources, context);
  contextPayload.newlyAddedSources = [...newSourceNames];

  return [
    "New source file(s) were just added to this project. Perform an incremental analysis focused on what these new file(s) add, confirm, refute, or unlock.",
    "",
    "Project context and newly added sources (JSON):",
    JSON.stringify(contextPayload, null, 2),
    "",
    "Tasks:",
    "1. Prioritize testing open hypotheses — especially claims with `needsData`, competing hypotheses, or `untested`/`observed` claims — against `newlyAddedSources`.",
    ...(hasNewTabular
      ? [
          "2. For newly added CSV/TSV files, write runnable Python checks (`declaredInputs` referencing the new table) with finite `metrics`, confidence `intervals`, `design` metadata where applicable, and figures (`out/figure.svg`). If a new table supplies measurements previously listed in `needsData`, link the check and propose a `reword-claim` with `proposedNeedsData: \"\"` to clear the resolved requirement.",
        ]
      : [
          "2. For newly added PDF papers, extract verified verbatim `kind: \"passage\"` checks (`sourceFile`, `page`, exact verbatim `quote`) and do NOT write Python scripts over hand-copied PDF numbers.",
        ]),
    "3. Propose new concise 1-sentence findings (at most 3 numbers, with `proposedRelevanceRole` and `proposedRelevanceNote`) only where the new source(s) contribute distinct, question-relevant evidence not already captured.",
    `4. Update \`answerSummary\` in \`proposal.json\` if the new source(s) change the answer: write ${ANSWER_SUMMARY_STYLE_RULE}.`,
    "5. Respect all scientist `guidance` notes and avoid repeating proposals rejected in `rejectedChangeNotes`.",
  ].join("\n");
}

export interface SearchDiscoveryBrief {
  question: string;
  query?: string;
  kind: "papers" | "data" | "any";
  targetClaim?: {
    id: string;
    text: string;
    needsData?: string;
    primaryStatus?: string;
  };
  focusNotes: string[];
  existingSourceFileNames: string[];
  blockedUrls: string[];
  blockedDois: string[];
  priorAttempts: SearchAttemptRecord[];
  maxPapers: number;
  maxTables: number;
}

/**
 * Builds the Turn A web-search discovery prompt (runs in a no-user-files workspace with `webAccess: true`).
 * Instructs the agent to return ONLY `{ "fetch": [...] }` in `proposal.json` (zero claims or checks).
 */
export function createSearchDiscoveryPrompt(
  brief: SearchDiscoveryBrief,
  stagingRelDir: string,
): string {
  const schemaExample = {
    fetch: [
      {
        id: "cand-1",
        url: "https://example.org/paper.pdf",
        kind: "paper | table",
        title: "Exact title of the paper or public dataset",
        doi: "optional 10.xxxx/...",
        forClaimId: "optional target claim id",
        reason: "One-sentence explanation of how this source tests or challenges the question/hypothesis",
      },
    ],
  };

  const paperNoun = brief.maxPapers === 1 ? "paper" : "papers";
  const tableNoun = brief.maxTables === 1 ? "table" : "tables";
  const kindGuidance =
    brief.kind === "papers"
      ? `Find up to ${brief.maxPapers} directly downloadable open-access ${paperNoun} (kind: "paper"). Do not include tables.`
      : brief.kind === "data"
        ? `Find up to ${brief.maxTables} directly downloadable public CSV or TSV data ${tableNoun} (kind: "table"). Do not include papers.`
        : `Find up to ${brief.maxPapers} directly downloadable open-access ${paperNoun} (kind: "paper") and/or up to ${brief.maxTables} directly downloadable public CSV or TSV data ${tableNoun} (kind: "table").`;

  return [
    "You are running Turn A (web source discovery) for a scientific research project.",
    "For privacy, local user data files are NOT mounted in this workspace. Read `search-brief.json` and search the web for directly downloadable open-access papers and/or public tabular datasets.",
    "",
    "Search brief (also saved in `search-brief.json`):",
    JSON.stringify(brief, null, 2),
    "",
    "Discovery goals:",
    `1. ${kindGuidance}`,
    "2. Target the explicit `query`, `targetClaim.needsData`, or project `question` directly.",
    "3. Prioritize **contradicting evidence, null results, and independent replication datasets** first to counter confirmation bias.",
    "4. Prefer direct open-access PDF links (or resolvable DOI / arXiv / PMC / bioRxiv links) for papers, and direct raw `.csv` or `.tsv` links for tables. Avoid `.xlsx`, `.zip`, `.gz`, HTML-only landing pages, or paywalled articles.",
    "5. Do NOT propose any URL or DOI listed in `blockedUrls` or `blockedDois`, and do not repeat dead-end searches already listed in `priorAttempts`.",
    "6. If no suitable directly downloadable open-access source exists, return `{ \"fetch\": [] }` honestly.",
    "",
    "Output rules (strictly enforced):",
    `- Write ONLY \`${stagingRelDir}/proposal.json\` matching the schema below.`,
    "- Return ONLY the `fetch` array in Turn A — emit ZERO `checks` and ZERO `changes` in Turn A.",
    "- Every entry in `fetch` must include a valid `id`, valid `http(s)` `url`, `kind` (`\"paper\"` or `\"table\"`), non-empty `title`, and non-empty `reason`.",
    "",
    "Turn A proposal.json schema:",
    JSON.stringify(schemaExample, null, 2),
  ].join("\n");
}

export interface SearchDownloadedSourceInfo {
  relPath: string;
  kind: "paper" | "table";
  title: string;
  finalUrl: string;
  doi?: string;
  forClaimId?: string;
  reason: string;
  extractedAccessions?: string[];
}

/**
 * Builds the Turn B local analysis prompt (runs with `webAccess: false` and staged downloaded files
 * mounted at `sources/fetched/<name>`).
 */
export function createSearchAnalysisPrompt(
  project: DraftProject,
  evaluated: EvaluatedProject,
  downloadedSources: readonly SearchDownloadedSourceInfo[],
  allSources: readonly V2SourceInfo[],
  context: PromptContextOptions & {
    query?: string;
    targetClaim?: EvaluatedClaim;
  } = {},
): string {
  const contextPayload = buildCompactProjectContextPayload(
    project,
    evaluated,
    allSources,
    context,
    context.targetClaim,
  );
  contextPayload.newlyFetchedSources = downloadedSources;
  if (context.query !== undefined && context.query.trim().length > 0) {
    contextPayload.searchQuery = context.query.trim();
  }

  const hasFetchedTable = downloadedSources.some((s) => s.kind === "table");
  const hasFetchedPaper = downloadedSources.some((s) => s.kind === "paper");

  return [
    "You are running Turn B (local verification and analysis) on newly downloaded web sources.",
    "The newly downloaded files are mounted under `sources/fetched/...` alongside the existing project sources.",
    "Analyze and cite ONLY the newly fetched files (`newlyFetchedSources`, using their exact `relPath` like `fetched/...` in `declaredInputs` or `passage.sourceFile`) against the project question or target hypothesis.",
    "",
    "Project context and newly fetched sources (JSON):",
    JSON.stringify(contextPayload, null, 2),
    "",
    "Tasks:",
    ...(hasFetchedPaper
      ? [
          "- For fetched PDF papers (`kind: \"paper\"`): extract verified `kind: \"passage\"` checks with exact verbatim quotes copied from the PDF text and accurate `page` numbers (`passage.sourceFile: \"fetched/<name>\"`). Unverified quotes from fetched PDFs are strictly rejected. Do NOT write Python scripts over hand-transcribed numbers from PDF tables.",
        ]
      : []),
    ...(hasFetchedTable
      ? [
          "- For fetched CSV/TSV tables (`kind: \"table\"`): write reproducible Python `kind: \"data\"` checks reading `sources/fetched/<name>` (`declaredInputs: [\"fetched/<name>\"]`) with finite `metrics`, confidence `intervals`, `design` metadata where applicable, and a figure (`out/figure.svg`). If a fetched table resolves a claim's `needsData`, propose a `reword-claim` with `proposedNeedsData: \"\"` to clear it.",
        ]
      : []),
    "- Keep-only-if-used rule: only cite a newly fetched file if it genuinely provides relevant evidence for the question or target claim. If a downloaded file turns out to be off-topic or unhelpful, leave it uncited (return `checks: []`, `changes: []` if none are useful) so it is discarded automatically.",
    "- Set `proposedRelevanceRole` (`\"direct\" | \"limitation\" | \"alternative\" | \"background\"`) and `proposedRelevanceNote` (1 line) on any proposed claim.",
    `- Update \`answerSummary\` in \`proposal.json\` if warranted: write ${ANSWER_SUMMARY_STYLE_RULE}.`,
    "- Respect all scientist `guidance` notes and avoid repeating proposals rejected in `rejectedChangeNotes`.",
  ].join("\n");
}

/**
 * Builds the fast Stage 1 Orchestrator planning prompt.
 * Produces 2–4 non-overlapping parallel workstreams in `proposal.json` without running Python or checks.
 */
export function createOrchestratorPlanPrompt(
  project: DraftProject,
  sources: readonly V2SourceInfo[],
  csvProfiles: readonly CsvProfile[],
  rejectedNotes: readonly string[] = [],
): string {
  const hasDataSources = csvProfiles.length > 0 || sources.some((s) => s.kind !== "pdf");
  const payload: Record<string, unknown> = {
    question: project.question.trim(),
    scopeNotes: project.scopeNotes.trim(),
    sources: sources.map((s) => ({
      name: s.name,
      kind: s.kind,
      ...(s.origin !== undefined ? { origin: s.origin } : {}),
      ...(s.summary !== undefined ? { summary: s.summary } : {}),
      ...(s.columns !== undefined ? { columns: s.columns } : {}),
    })),
  };
  if (csvProfiles.length > 0) {
    payload.csvProfiles = summarizeCsvProfilesForPrompt(csvProfiles);
  }
  const guidance = project.guidance ?? [];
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
    "You are the Research Orchestrator planning a fast, parallel first-wave investigation.",
    "Do NOT write Python scripts, do NOT run checks, do NOT propose `checks` or `changes`, and do NOT search the web.",
    "",
    "Project input (JSON):",
    JSON.stringify(payload, null, 2),
    "",
    "Task:",
    "Split this investigation into 2 to 4 genuinely independent, non-overlapping worker tasks in `proposal.json` under `workstreams` so parallel workers can run simultaneously and land findings progressively.",
    "",
    "Output format inside `proposal.json`:",
    JSON.stringify(
      {
        workstreams: [
          {
            id: "short-slug",
            title: "Plain 3–6 word title",
            goal: "1–2 plain sentences specifying what this worker checks and what it leaves to sibling workers.",
            kind: hasDataSources ? "data | papers | mixed" : "papers",
            estimatedSpeed: "fast | medium",
          },
        ],
      },
      null,
      2,
    ),
    "",
    "Rules:",
    "- Produce 2 to 4 workstreams (never more than 4). Each worker owns a distinct angle—no two workers should run the same analysis or duplicate the same script.",
    "- At least ONE workstream MUST have `estimatedSpeed: \"fast\"` (for example, a quick dataset/split/balance audit or fast baseline check) so verified findings appear on screen quickly while deeper workers finish.",
    ...(hasDataSources
      ? [
          "- Keep each data workstream tight and fast on CPU (1–2 focused checks per worker, avoiding heavy multi-minute deep-learning training loops on the first wave; prefer fast baselines, ablations, stratified checks, or lightweight models).",
          "- If the project includes both papers and data files, assign papers/literature baselines to a dedicated `papers` workstream so it runs in parallel with `data` workers.",
        ]
      : [
          "- Because there are no local data files, EVERY workstream MUST have `kind: \"papers\"` (verbatim verified PDF passages and cross-paper synthesis; no Python data scripts).",
        ]),
    "- Write every `title` (max 80 chars) and `goal` (max 320 chars) in plain scientific English without raw snake_case column dumps or `{{...}}` placeholders.",
    "- Respect all scientist `guidance` notes and avoid repeating proposals already rejected in `rejectedChangeNotes`.",
    "- Leave `checks` and `changes` omitted or empty (`[]`).",
  ].join("\n");
}

/**
 * Builds a focused parallel worker prompt scoped strictly to one orchestrator workstream.
 */
export function createWorkerTaskPrompt(
  project: DraftProject,
  workstream: V2WorkstreamSpec,
  siblingWorkstreams: readonly V2WorkstreamSpec[],
  sourceFiles: readonly string[],
  context: PromptContextOptions = {},
): string {
  const csvProfiles = context.csvProfiles ?? [];
  const guidance = context.guidance ?? [];
  const rejectedNotes = context.rejectedNotes ?? [];
  const isPapersOnlyWorker =
    workstream.kind === "papers" || (csvProfiles.length === 0 && !hasNonPdfSourceFiles(sourceFiles));

  const payload: Record<string, unknown> = {
    question: project.question.trim(),
    scopeNotes: project.scopeNotes.trim(),
    assignedWorkstream: workstream,
    siblingWorkstreamsRunningInParallel: siblingWorkstreams
      .filter((s) => s.id !== workstream.id)
      .map((s) => ({ id: s.id, title: s.title, goal: s.goal, kind: s.kind })),
    sourceFiles: [...sourceFiles],
  };
  if (!isPapersOnlyWorker && csvProfiles.length > 0) {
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
    `You are a focused parallel research worker assigned strictly to: "${workstream.title}".`,
    "Other sibling workers are running at the same time on separate workstreams—stay strictly within your assigned scope and do NOT duplicate sibling workstreams.",
    "",
    "Worker input (JSON):",
    JSON.stringify(payload, null, 2),
    "",
    "Tasks:",
    ...(isPapersOnlyWorker
      ? [
          "1. Produce 1 to 2 verified `kind: \"passage\"` checks with exact verbatim quotes copied from the PDF text and accurate `page` numbers addressing your assigned workstream.",
          "2. Do NOT write Python scripts over hand-transcribed numbers from PDF tables.",
          "3. Propose 1 to 2 crisp, question-relevant findings (`add-claim`) grounded in those verified passages. Write each `proposedText` as ONE short plain-language sentence (under ~25 words, no dense parenthetical stats or table citations; keep exact numbers in the quoted passage or check `metrics`). NEVER set `proposedNeedsData` on a finding already supported by a paper excerpt—if an unmeasured follow-up (e.g. runtime, FLOPs, or a missing dataset) is worth tracking, propose it as a separate untested hypothesis (`proposedExplainsClaimId`, no supporting links, with `proposedNeedsData`).",
        ]
      : [
          "1. Produce 1 to 2 focused, reproducible Python `kind: \"data\"` checks (plus verified PDF `passage` checks only if directly needed for comparison) addressing ONLY your assigned workstream.",
          "2. RUNTIME BUDGET & CLEAN PLOTS: Keep each Python script fast and lean—it MUST finish in under 45 seconds on CPU. Do NOT train slow multi-minute neural networks or run huge grid searches on this first pass; use fast vectorized baselines, concise cross-validation/holdout runs, or lightweight models that complete reliably and emit `<out>/figure.svg`, finite `metrics`, and keyed `table` summaries. Keep plots publication-clean: NO suptitles, subtitles, footnotes, or caption paragraphs baked inside the figure; use short panel labels, clear axis titles, and `bbox_inches=\"tight\"` so text never clips.",
          "3. Propose 1 to 2 crisp, question-relevant findings (`add-claim`) backed by your checks. Write each `proposedText` as ONE short plain-language sentence (under ~25 words, no parenthetical CI dumps or table citations) binding any headline number with a live value reference (`{{checkId:metric}}`) and putting full breakdowns in check `metrics` and `table`. NEVER attach `proposedNeedsData` to a supported finding.",
        ]),
    `- Use unique check IDs prefixed with your workstream slug (for example, \`chk-${workstream.id}-...\`) so they never collide with sibling workers.`,
    "- Write claim prose and titles in plain scientific English without raw snake_case column dumps.",
    "- Respect all scientist `guidance` notes and avoid repeating proposals already rejected in `rejectedChangeNotes`.",
  ].join("\n");
}

/**
 * Builds the fast Stage 3 cross-worker synthesis prompt (no Python/checks) that writes one
 * unified plain-English `answerSummary` across all verified findings landed by the wave.
 */
export function createWaveSynthesisPrompt(
  project: DraftProject,
  evaluated: EvaluatedProject,
  workerSummaries: ReadonlyArray<{ title: string; findingsAdded: number; checksAdded: number }>,
): string {
  const liveClaims = evaluated.claims
    .filter((c) => c.claim.retiredAt === undefined)
    .map((c) => ({
      id: c.claim.id,
      status: c.primaryStatus,
      role: c.claim.relevanceRole ?? "direct",
      text: c.claim.text,
      evidenceCheckIds: c.claim.evidence.map((e) => e.checkId),
    }));

  return [
    "You are synthesizing the results of a completed parallel investigation wave into a concise answer.",
    "Do NOT write Python scripts, do NOT run checks, do NOT propose `checks` or `changes`, and do NOT search the web.",
    "",
    "Landed project state (JSON):",
    JSON.stringify(
      {
        question: project.question.trim(),
        completedWorkers: workerSummaries,
        liveFindings: liveClaims,
      },
      null,
      2,
    ),
    "",
    "Task:",
    "Write `proposal.json` with `{ \"answerSummary\": \"...\", \"hypotheses\": [...] }`:",
    `1. Set \`answerSummary\` to ${ANSWER_SUMMARY_STYLE_RULE}, combining the verified findings above.`,
    "   - Do NOT invent facts not present in `liveFindings`, and do NOT include raw `{{...}}` placeholders, parenthetical metric dumps, confidence intervals, p-values, or raw column names—leave exact metrics and figures to the Findings below.",
    "2. Set `hypotheses` to 2 to 4 crisp, testable hypotheses explaining the findings above or proposing the highest-value next mechanistic/follow-up tests (each item: `{ \"text\": \"1 plain sentence\", \"explainsClaimId\"?: \"<id from liveFindings>\", \"competingGroupId\"?: \"short-slug\", \"needsData\"?: \"exact missing measurement if files cannot test it\" }`).",
    "   - Prefer testable hypotheses that the scientist can test against the current files with one click (`needsData` omitted), and include `needsData` ONLY when the current files genuinely lack the measurement needed.",
    "   - Write each hypothesis `text` as ONE plain-language sentence with NO `{{...}}` placeholders, NO raw column names, and NO dense parenthetical stats.",
    "- Leave `checks` and `changes` omitted or empty (`[]`).",
  ].join("\n");
}

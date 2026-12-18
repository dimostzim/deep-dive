// Live LLM Agent Runner (intake, ask, literature, cross-provider Break-It),
// safe staging protocol, deterministic proposal ingestion, deterministic Break-It,
// and quick source inspection for Deep Dive v2.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { RunCutShort, type AgentProgram, type AgentRun, type RunRequest } from "../agent-programs/agent-program.ts";
import { registerVerifiedRunLog } from "../agent-programs/warm-session.ts";
import type { AgentProgramChoice } from "../shared/api.ts";
import {
  createBreakItPrompt,
  createIntakePrompt,
  createRivalsPrompt,
  extractRejectedChangeNotes,
  selectAdversarialProvider,
  summarizeCsvProfilesForPrompt,
} from "./agent-prompts.ts";
import type {
  V2ActiveRunReport,
  V2BreakItRequest,
  V2DeterministicBreakItKind,
  V2RunKind,
  V2SourceInfo,
} from "./api-types.ts";
import {
  buildCutoffSweepParams,
  buildDuplicateRowsParams,
  buildLabelPermutationParams,
  buildLeaveOneGroupOutParams,
  buildNegativeControlParams,
  buildSubgroupReversalParams,
  createBreakItScript,
  type BreakItCheckType,
  type CutoffSweepParams,
  type DuplicateRowsParams,
  type LabelPermutationParams,
  type LeaveOneGroupOutParams,
  type NegativeControlParams,
  type SubgroupReversalParams,
} from "./break-it.ts";
import { CheckAbortedError, PLOT_STYLE_FILE, publishStagedOutputDir } from "./check-runner.ts";
import { profileCsvBuffer, profileCsvFile, validateCheckDesignAgainstCsv, type CsvProfile } from "./csv-profile.ts";
import { renderDraftMarkdown } from "./draft-renderer.ts";
import { evaluateProject, predictionsOverlap } from "./evaluator.ts";
import {
  executeSandboxedStagedDataCheck,
  type RunSandboxedDataCheckOptions,
  type V2SandboxMode,
} from "./sandbox-runner.ts";
import {
  assertSafeRelativePath,
  assertValidId,
  extractCsvDataUnit,
  hashSourceFile,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectPath,
  validateCheck,
  validateMetricPrediction,
  withProjectLock,
  writeCheckFiles,
  writeProject,
} from "./store.ts";
import {
  appendAgentCheck,
  computeBriefingDiff,
  proposeChange,
  type AppendCheckLink,
  type ProposeChangeInput,
} from "./tracked-changes.ts";
import type {
  ActorKind,
  AuthorStamp,
  BriefingDiff,
  Check,
  CheckDesign,
  CheckDesignComparison,
  CheckKind,
  CheckRole,
  CheckVerdict,
  Claim,
  ClaimEvidenceLink,
  DataUnit,
  DataUnitKind,
  DraftProject,
  EvaluatedProject,
  EvidenceDirection,
  MetricPrediction,
  TrackedChangeKind,
} from "./types.ts";

const WORK_RUNS_REL_DIR = "work/v2-runs";
const SCRIPTS_SUBDIR = "scripts";
const PROPOSAL_FILE = "proposal.json";
const RUN_LOG_FILE = "run.log";
const SOURCES_DIR = "sources";
const CHECKS_DIR = "checks";
const DRAFT_MD_FILE = "DRAFT.md";
const CLOSE_STOP_TIMEOUT_MS = 10_000;
const PDF_VERIFY_TIMEOUT_MS = 10_000;
const DEFAULT_AGENT_CHECK_TIMEOUT_MS = 300_000;
const DEFAULT_DETERMINISTIC_BREAK_IT_TIMEOUT_MS = 120_000;
const MIN_NEEDS_DATA_LENGTH = 10;
const MAX_NEEDS_DATA_LENGTH = 300;
const execFileAsync = promisify(execFile);

const VALID_CHECK_KINDS: ReadonlySet<string> = new Set<CheckKind>(["data", "passage"]);
const VALID_CHECK_ROLES: ReadonlySet<string> = new Set<CheckRole>(["primary", "replication", "control", "break-it", "context"]);
const VALID_DIRECTIONS: ReadonlySet<string> = new Set<EvidenceDirection>(["same", "opposite"]);
const VALID_UNIT_KINDS: ReadonlySet<string> = new Set<DataUnitKind>(["global", "local"]);
const VALID_PROPOSED_VERDICTS: ReadonlySet<string> = new Set<Exclude<CheckVerdict, "stale" | "failed">>([
  "supports",
  "contradicts",
  "fragile",
  "inconclusive",
]);
const VALID_CHANGE_KINDS: ReadonlySet<string> = new Set<TrackedChangeKind>([
  "add-claim",
  "reword-claim",
  "retire-claim",
  "remove-evidence",
  "reclassify-evidence",
]);
const VALID_DETERMINISTIC_BREAK_IT_KINDS: ReadonlySet<string> = new Set<BreakItCheckType>([
  "leave-one-group-out",
  "cutoff-sweep",
  "duplicate-rows",
  "label-permutation",
  "negative-control",
  "subgroup-reversal",
]);

export interface V2ResolvedPythonEnv {
  pythonPath: string;
  envLockHash?: string;
  mplCacheDir?: string;
}

export type V2PythonEnvResolver = (signal?: AbortSignal) => Promise<V2ResolvedPythonEnv>;

export interface ProposalItemError {
  itemRef: string;
  error: string;
}

export interface ProposedPassageCheckInput {
  sourceFile: string;
  page: number;
  figureOrTable?: string;
  quote: string;
}

export interface ProposedCheckTargetLink {
  claimId: string;
  direction?: EvidenceDirection;
  role?: CheckRole;
  predicts?: MetricPrediction;
}

export interface ProposedCheckInput {
  id: string;
  kind: CheckKind;
  title: string;
  role: CheckRole;
  targetClaimIds?: string[];
  targetLinks?: ProposedCheckTargetLink[];
  direction?: EvidenceDirection;
  declaredInputs?: string[];
  unitColumn?: string;
  unitKind?: DataUnitKind;
  studyId?: string;
  cohortIds?: string[];
  derivedFromHashes?: string[];
  scriptFile?: string;
  params?: Record<string, unknown>;
  design?: CheckDesign;
  passage?: ProposedPassageCheckInput;
  verdict?: Exclude<CheckVerdict, "stale" | "failed">;
  summary?: string;
  refutesClaimOnFailure?: boolean;
}

export interface ProposedChangeEntry {
  id?: string;
  kind: TrackedChangeKind;
  claimId: string;
  proposedText?: string;
  proposedEvidence?: ClaimEvidenceLink[];
  proposedCompetingGroupId?: string;
  proposedRefinedFrom?: string;
  proposedExplainsClaimId?: string;
  proposedMechanismColumn?: string;
  proposedNeedsData?: string;
  targetCheckId?: string;
  proposedRole?: CheckRole;
  reason: string;
}

export interface AgentProposalDocument {
  checks?: ProposedCheckInput[];
  changes?: ProposedChangeEntry[];
}

export interface IngestAgentProposalOptions {
  /** Override staging directory (used when agent runs inside an isolated disposable workspace outside projectDir). */
  stagingDir?: string;
  pythonCommand?: string;
  resolvePythonEnv?: V2PythonEnvResolver;
  requireFigure?: boolean;
  timeoutMs?: number;
  sandboxMode?: V2SandboxMode;
  pythonsFolder?: string;
  uvPath?: string;
  platform?: NodeJS.Platform;
  bwrapPath?: string | null;
  homeDir?: string;
  pdfToolsFolder?: string;
  nowIso?: string;
  signal?: AbortSignal;
  deadlineMs?: number;
  /** When provided, rejects any proposed check link or tracked change targeting a claim outside this set. */
  authorizedClaimIds?: ReadonlySet<string>;
  /** Hard cap on how many proposed data checks may execute during this ingestion. */
  maxCheckExecutions?: number;
}

export interface IngestAgentProposalResult {
  before: EvaluatedProject;
  after: EvaluatedProject;
  diff: BriefingDiff;
  addedCheckIds: string[];
  addedChangeIds: string[];
  executedCheckCount: number;
  rejectedItems: ProposalItemError[];
}

export interface DeterministicBreakItOptions extends RunSandboxedDataCheckOptions {
  resolvePythonEnv?: V2PythonEnvResolver;
  actor?: ActorKind;
  nowIso?: string;
}

export interface DeterministicBreakItResult {
  before: EvaluatedProject;
  after: EvaluatedProject;
  diff: BriefingDiff;
  check: Check;
}

export interface V2AgentRunnerOptions {
  agentPrograms: readonly AgentProgram[];
  packageCacheFolder: string;
  pythonsFolder: string;
  uvPath: string;
  pdfToolsFolder?: string;
  pythonCommand?: string;
  resolvePythonEnv?: V2PythonEnvResolver;
  requireFigure?: boolean;
  sandboxMode?: V2SandboxMode;
}

export interface V2RunControlOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
  authorizedClaimIds?: ReadonlySet<string>;
  maxCheckExecutions?: number;
}

export interface V2RunOutcome {
  runId: string;
  kind: V2RunKind;
  agentProgram: string;
  model: string;
  claimId?: string;
  stopped: boolean;
  ingestion?: IngestAgentProposalResult;
  executedCheckCount?: number;
  error?: string;
}

export interface V2LaunchedRun {
  runId: string;
  report: V2ActiveRunReport;
  done: Promise<V2RunOutcome>;
  stop(): Promise<void>;
}

export interface StartAskRunOptions extends V2RunControlOptions {
  claimId?: string;
  kind?: "ask" | "literature";
  choice?: AgentProgramChoice;
}

export interface StartLiteratureRunOptions extends V2RunControlOptions {
  claimId?: string;
  prompt?: string;
  choice?: AgentProgramChoice;
}

export interface StartBreakItRunOptions extends V2RunControlOptions {
  /** When true (default when no explicit choice is passed), prefer a provider different from the claim author. */
  crossProvider?: boolean;
}

interface TrackedActiveRun {
  projectId: string;
  runId: string;
  report: V2ActiveRunReport;
  agentRun: AgentRun;
  stopped: boolean;
  done: Promise<V2RunOutcome>;
  stop(): Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function assertOptionalStringArray(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be an array of strings`);
  }
  return value as string[];
}

function generateValidId(prefix: string): string {
  const cleanPrefix = prefix
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const base = cleanPrefix.length > 0 ? cleanPrefix : "run";
  const suffix = randomBytes(4).toString("hex");
  const candidate = `${base}-${suffix}`;
  return assertValidId(candidate, "generated id");
}

function makeUniqueChangeId(runId: string, index: number, existingIds: ReadonlySet<string>): string {
  const hashPart = createHash("sha256").update(runId).digest("hex").slice(0, 8);
  let attempt = index + 1;
  while (true) {
    const candidate = `chg-${hashPart}-${attempt}`;
    if (!existingIds.has(candidate)) {
      return assertValidId(candidate, "changeId");
    }
    attempt += 1;
  }
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function regenerateDraftMarkdown(projectDir: string, project: DraftProject, nowIso?: string): Promise<EvaluatedProject> {
  const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
  const evaluated = evaluateProject(project, onDiskHashes, nowIso);
  const draftPath = await resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE);
  await writeTextAtomic(draftPath, renderDraftMarkdown(evaluated));
  return evaluated;
}

async function verifySourceRegularFile(projectDir: string, sourceRel: string, label: string): Promise<string> {
  const safeRel = assertSafeRelativePath(sourceRel, label);
  const fullPath = await resolveSafeProjectPath(projectDir, `${SOURCES_DIR}/${safeRel}`, label);
  const sourcesRootReal = await realpath(path.join(projectDir, SOURCES_DIR));
  const targetReal = await realpath(fullPath);
  if (targetReal !== sourcesRootReal && !targetReal.startsWith(sourcesRootReal + path.sep)) {
    throw new Error(`Invalid ${label}: "${sourceRel}" escapes ${SOURCES_DIR}/`);
  }
  const info = await stat(targetReal);
  if (!info.isFile()) {
    throw new Error(`Invalid ${label}: "${sourceRel}" is not a regular file`);
  }
  return targetReal;
}

/**
 * Verifies a staged file under baseDir contains no symlink segments and resolves to a regular file inside baseDir.
 */
async function resolveNonSymlinkFileInside(baseDir: string, relPath: string, label: string): Promise<string> {
  const safeRel = assertSafeRelativePath(relPath, label);
  const baseReal = await realpath(baseDir);
  const segments = safeRel.split("/");
  let current = baseReal;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const next = path.resolve(current, segment);
    if (next !== baseReal && !next.startsWith(baseReal + path.sep)) {
      throw new Error(`Invalid ${label}: "${relPath}" escapes staging directory`);
    }
    const info = await lstat(next);
    if (info.isSymbolicLink()) {
      throw new Error(`Invalid ${label}: "${relPath}" must not contain symlinks`);
    }
    if (i < segments.length - 1) {
      if (!info.isDirectory()) {
        throw new Error(`Invalid ${label}: "${relPath}" parent is not a directory`);
      }
    } else if (!info.isFile()) {
      throw new Error(`Invalid ${label}: "${relPath}" is not a regular file`);
    }
    current = next;
  }

  return current;
}

async function resolveStagedScriptPath(stagingDir: string, scriptFile: unknown, checkId: string): Promise<string> {
  const safeRel = assertSafeRelativePath(scriptFile, `check("${checkId}").scriptFile`);
  const scriptsPrefix = `${SCRIPTS_SUBDIR}/`;
  if (!safeRel.startsWith(scriptsPrefix)) {
    throw new Error(
      `Invalid check("${checkId}").scriptFile: "${safeRel}" must reside inside "${scriptsPrefix}"`,
    );
  }
  const scriptsDirFull = path.join(stagingDir, SCRIPTS_SUBDIR);
  const scriptsInfo = await lstat(scriptsDirFull).catch((err) => {
    if (isErrnoWithCode(err, "ENOENT")) {
      throw new Error(`Staged scripts folder missing for check "${checkId}"`);
    }
    throw err;
  });
  if (scriptsInfo.isSymbolicLink() || !scriptsInfo.isDirectory()) {
    throw new Error(`Staged scripts path for check "${checkId}" is not a real directory`);
  }
  const leafRel = safeRel.slice(scriptsPrefix.length);
  return resolveNonSymlinkFileInside(scriptsDirFull, leafRel, `check("${checkId}").scriptFile`);
}

function buildStagingProtocolInstructions(
  stagingRelDir: string,
  taskPrompt: string,
  extraContext?: string,
  options?: { pythonPath?: string; requireFigure?: boolean },
): string {
  const schemaExample = {
    checks: [
      {
        id: "example-check-1",
        kind: "data",
        title: "Short check title",
        role: "primary | replication | control | break-it | context",
        targetClaimIds: ["existing-claim-id"],
        direction: "same | opposite",
        declaredInputs: ["dataset.csv"],
        unitColumn: "sample_id",
        unitKind: "global | local",
        studyId: "optional-study-id",
        cohortIds: ["optional-cohort-id"],
        derivedFromHashes: [],
        scriptFile: "scripts/example-check-1.py",
        params: { threshold: 0.05 },
        design: {
          input_csv: "dataset.csv",
          value_column: "outcome",
          comparison: {
            kind: "two-group",
            condition_column: "condition",
            group_a: "treated",
            group_b: "vehicle",
            control_label: "optional-sham-label",
          },
          unit_column: "sample_id",
          group_columns: ["site"],
        },
      },
      {
        id: "example-passage-1",
        kind: "passage",
        title: "Paper passage evidence",
        role: "context",
        targetClaimIds: ["existing-claim-id"],
        verdict: "supports | contradicts | fragile | inconclusive",
        summary: "One-sentence factual summary",
        passage: {
          sourceFile: "paper.pdf",
          page: 3,
          figureOrTable: "Fig. 2",
          quote: "Exact verbatim quote from the source.",
        },
      },
    ],
    changes: [
      {
        kind: "add-claim | reword-claim | retire-claim | remove-evidence | reclassify-evidence",
        claimId: "claim-id",
        proposedText: "Claim prose with live bindings like {{example-check-1:metric:.1f}}",
        proposedEvidence: [
          {
            checkId: "example-check-1",
            role: "primary",
            predicts: { metric: "effect_diff", low: 0, high: null },
          },
        ],
        proposedCompetingGroupId: "optional-group-id",
        proposedRefinedFrom: "optional-parent-claim-id-when-narrowing-a-claim",
        proposedExplainsClaimId: "optional-observation-claim-id-when-proposing-a-causal-explanation",
        proposedMechanismColumn: "optional-csv-column-name-for-testable-causal-mechanism",
        proposedNeedsData: "optional-10-to-300-char-missing-measurement-note-mutually-exclusive-with-mechanismColumn",
        targetCheckId: "for remove-evidence or reclassify-evidence only",
        proposedRole: "for reclassify-evidence only",
        reason: "Factual justification",
      },
    ],
  };

  const parts: string[] = [
    taskPrompt.trim(),
    "",
  ];
  if (extraContext && extraContext.trim().length > 0) {
    parts.push(extraContext.trim(), "");
  }
  const pythonEnvLine =
    options?.pythonPath !== undefined && options.pythonPath.trim().length > 0
      ? `- Available Python runtime: \`${options.pythonPath.trim()}\` with packages \`numpy\`, \`pandas\`, \`scipy\`, \`matplotlib\` (plus the Python standard library). Do not import other third-party packages.`
      : "- Available Python packages: `numpy`, `pandas`, `scipy`, `matplotlib` (plus the Python standard library). Do not import other third-party packages.";
  const figureRuleLine = options?.requireFigure
    ? `- Every primary, replication, or break-it data check MUST render a figure to \`<out>/figure.svg\` (or \`<out>/figure.png\`) and set \`"figurePath": "figure.svg"\` in \`result.json\`. A publication Matplotlib stylesheet (\`${PLOT_STYLE_FILE}\`) is available in the check working directory when Matplotlib is installed; otherwise emit clean standalone SVG.`
    : `- Every primary, replication, or break-it data check with quantitative comparisons must render a clean figure to \`<out>/figure.svg\` (or \`<out>/figure.png\`) and set \`"figurePath": "figure.svg"\` in \`result.json\`. A publication Matplotlib stylesheet (\`${PLOT_STYLE_FILE}\`) is available in the check working directory when Matplotlib is installed; otherwise emit clean standalone SVG.`;

  parts.push(
    "Workspace and staging rules (strictly enforced):",
    "- Read sources/ and DRAFT.md as read-only inputs. Never modify project.json, claims.json, DRAFT.md, checks/, or sources/.",
    `- Write ALL outputs exclusively inside ${stagingRelDir}/:`,
    `  1. ${stagingRelDir}/${PROPOSAL_FILE} — a single UTF-8 JSON object matching the schema below.`,
    `  2. Any Python check scripts inside ${stagingRelDir}/${SCRIPTS_SUBDIR}/<check-id>.py (referenced by "scriptFile": "${SCRIPTS_SUBDIR}/<check-id>.py").`,
    pythonEnvLine,
    "- Each Python data check script must accept `--params <path> --out <dir>`, read declared inputs from `sources/<filename>`, and write `<out>/result.json` with `{ verdict, summary, metrics, intervals?, table?, figurePath?, needsData?, details? }`.",
    "- Set `result.needsData` (non-empty string) when available data cannot decide the test and describe what measurement is missing.",
    "- `result.details` MUST be a JSON object (`{ ... }`) or omitted — never a list, string, or null.",
    figureRuleLine,
    "- Whenever a primary data check runs a `two-group` (`{ kind: \"two-group\", condition_column, group_a, group_b, control_label? }`) or `threshold` (`{ kind: \"threshold\", threshold_column, cutoff }`) comparison on a CSV, declare `design` (`input_csv`, `value_column`, `comparison`, optional `unit_column`, optional `group_columns` max 3) matching exact CSV column names and values so deterministic Break-It checks can run automatically.",
    "- When a check tests a quantitative hypothesis (especially discriminating between rivals), report confidence intervals in `result.intervals` (`{ \"<metric>\": { \"low\": <num>, \"high\": <num> } }`) and declare non-overlapping `predicts: { metric, low, high }` bounds on each claim's `targetLinks` or `proposedEvidence` entry so the app grades the verdict mechanically (inside → supports, outside → contradicts, straddling → inconclusive).",
    "- Python check scripts may implement standard robustness checks: leave-one-group-out, cutoff sweep, duplicate rows, permutation, negative control, and subgroup reversal.",
    '- For a discriminating check between competing claims, use `targetLinks` instead of `targetClaimIds` to specify per-claim `predicts` ranges (preferred) or `direction` (`same` | `opposite`) and optional per-link `role`. Predicted ranges across rival claims on the same metric must not overlap (including against existing claims in the same competing group). Do not set both `targetClaimIds` and `targetLinks` on the same check.',
    "- For causal rival explanations (`proposedExplainsClaimId`), set a shared `proposedCompetingGroupId` (rival set size >= 2) and specify EITHER a distinct `proposedMechanismColumn` (existing CSV column not in the explained claim's check `design`, paired with a `primary` signature `data` check with `predicts` whose `params` include that column name) OR `proposedNeedsData` (10–300 chars, with no `primary` or `replication` links).",
    "- When proposing a narrowed follow-up claim after an earlier claim broke or proved fragile, set `proposedRefinedFrom` to the parent claim ID (evidence counts as support only when disjoint from the parent claim's data).",
    "- Check IDs and claim IDs must match ^[a-z0-9][a-z0-9-]{0,63}$. Never reuse an existing check ID.",
    "- Never directly edit accepted claim prose; propose claim edits in the `changes` array so the scientist can review them.",
    "",
    "proposal.json schema:",
    JSON.stringify(schemaExample, null, 2),
  );
  return parts.join("\n");
}

function buildRepairPrompt(
  stagingRelDir: string,
  itemErrors: readonly ProposalItemError[],
  validCheckIds: readonly string[],
  validChangeClaimIds: readonly string[],
  originalInstruction: string,
): string {
  return [
    "Your previous proposal had validation errors on one or more items.",
    "This repair turn runs in a fresh conversation against the same workspace.",
    "Fix ONLY the rejected items (or write a valid proposal.json if missing/invalid) while preserving already-valid items.",
    "",
    "Validation errors (JSON):",
    JSON.stringify(itemErrors, null, 2),
    "",
    "Already-valid items from your previous proposal (keep these unless an error requires adjusting them):",
    JSON.stringify({ validCheckIds, validChangeClaimIds }, null, 2),
    "",
    `Update ${stagingRelDir}/${PROPOSAL_FILE} (and any referenced Python scripts under ${stagingRelDir}/${SCRIPTS_SUBDIR}/) so every item passes validation.`,
    "Do not modify canonical project files outside the staging directory.",
    "",
    "Original task and staging protocol (for reference):",
    originalInstruction,
  ].join("\n");
}

function summarizeCsvBuffer(buffer: Buffer): string {
  const rawText = buffer.toString("utf8");
  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  let colCount = 0;
  let rowCount = 0;
  let inQuotes = false;
  let currentFields = 0;
  let fieldHasContent = false;
  let rowHasContent = false;
  let isFirstRow = true;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      fieldHasContent = true;
      rowHasContent = true;
      continue;
    }
    if (ch === ",") {
      currentFields += 1;
      fieldHasContent = false;
      rowHasContent = true;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      if (rowHasContent || fieldHasContent) {
        const totalCols = currentFields + 1;
        if (isFirstRow) {
          colCount = totalCols;
          isFirstRow = false;
        } else {
          rowCount += 1;
        }
      }
      currentFields = 0;
      fieldHasContent = false;
      rowHasContent = false;
      continue;
    }
    if (ch !== " " && ch !== "\t") {
      fieldHasContent = true;
      rowHasContent = true;
    }
  }

  if (rowHasContent || fieldHasContent) {
    const totalCols = currentFields + 1;
    if (isFirstRow) {
      colCount = totalCols;
    } else {
      rowCount += 1;
    }
  }

  return `CSV · ${rowCount} ${rowCount === 1 ? "row" : "rows"} · ${colCount} ${colCount === 1 ? "col" : "cols"}`;
}

/**
 * Inspects `sources/` inside `projectDir` quickly, returning metadata, SHA-256 hashes,
 * and concise per-file summaries (e.g. "CSV · 144 rows · 7 cols" or "PDF").
 */
export async function inspectSourcesQuick(projectDir: string): Promise<V2SourceInfo[]> {
  const sourcesDir = path.join(projectDir, SOURCES_DIR);
  let sourcesReal: string;
  try {
    sourcesReal = await realpath(sourcesDir);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      return [];
    }
    throw err;
  }

  const collected: string[] = [];
  const walk = async (dirFull: string, relPrefix: string): Promise<void> => {
    const entries = await readdir(dirFull);
    for (const entry of entries.sort()) {
      if (entry.startsWith(".")) continue;
      const entryFull = path.join(dirFull, entry);
      const entryRel = relPrefix.length > 0 ? `${relPrefix}/${entry}` : entry;
      const info = await lstat(entryFull);
      if (info.isSymbolicLink()) {
        const resolved = await realpath(entryFull).catch(() => undefined);
        if (!resolved || (resolved !== sourcesReal && !resolved.startsWith(sourcesReal + path.sep))) {
          continue;
        }
        const resolvedStat = await stat(resolved);
        if (resolvedStat.isDirectory()) {
          await walk(resolved, entryRel);
        } else if (resolvedStat.isFile()) {
          collected.push(entryRel);
        }
      } else if (info.isDirectory()) {
        await walk(entryFull, entryRel);
      } else if (info.isFile()) {
        collected.push(entryRel);
      }
    }
  };

  await walk(sourcesReal, "");

  const results: V2SourceInfo[] = [];
  for (const relName of collected) {
    const fullPath = path.join(sourcesReal, ...relName.split("/"));
    const [fileStat, buffer] = await Promise.all([stat(fullPath), readFile(fullPath)]);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const ext = path.extname(relName).toLowerCase();
    const kind: V2SourceInfo["kind"] = ext === ".pdf" ? "pdf" : ext === ".csv" ? "csv" : "other";
    let summary: string;
    let columns: string[] | undefined;
    if (kind === "csv") {
      try {
        const profile = profileCsvBuffer(relName, buffer);
        columns = profile.columns.map((c) => c.name);
        const colCount = profile.columns.length;
        const rowCount = profile.rowCount;
        summary = `CSV · ${rowCount} ${rowCount === 1 ? "row" : "rows"} · ${colCount} ${colCount === 1 ? "col" : "cols"}`;
      } catch {
        summary = summarizeCsvBuffer(buffer);
      }
    } else if (kind === "pdf") {
      summary = "PDF";
    } else {
      summary = ext.length > 1 ? ext.slice(1).toUpperCase() : "File";
    }
    results.push({
      name: relName,
      sizeBytes: fileStat.size,
      kind,
      sha256,
      summary,
      ...(columns !== undefined ? { columns } : {}),
    });
  }

  return results;
}

async function profileProjectCsvSources(projectDir: string): Promise<{
  profiles: CsvProfile[];
  byName: Map<string, CsvProfile>;
  errorsByName: Map<string, string>;
}> {
  const sources = await inspectSourcesQuick(projectDir);
  const profiles: CsvProfile[] = [];
  const byName = new Map<string, CsvProfile>();
  const errorsByName = new Map<string, string>();
  for (const src of sources) {
    if (src.kind !== "csv") continue;
    try {
      const fullPath = await verifySourceRegularFile(projectDir, src.name, `source CSV "${src.name}"`);
      const profile = await profileCsvFile(fullPath, src.name);
      profiles.push(profile);
      byName.set(src.name, profile);
    } catch (err) {
      errorsByName.set(src.name, err instanceof Error ? err.message : String(err));
    }
  }
  return { profiles, byName, errorsByName };
}

interface NewClaimForwardedLink {
  claimId: string;
  link: ClaimEvidenceLink;
}

interface ValidatedDataCheckSpec {
  kind: "data";
  id: string;
  title: string;
  role: CheckRole;
  links: AppendCheckLink[];
  newClaimLinks: NewClaimForwardedLink[];
  declaredInputs: string[];
  unitColumn?: string;
  unitKind?: DataUnitKind;
  studyId?: string;
  cohortIds: string[];
  derivedFromHashes: string[];
  scriptFullPath: string;
  params: Record<string, unknown>;
  design?: CheckDesign;
  summary?: string;
  refutesClaimOnFailure?: boolean;
}

interface ValidatedPassageCheckSpec {
  kind: "passage";
  id: string;
  title: string;
  role: CheckRole;
  links: AppendCheckLink[];
  newClaimLinks: NewClaimForwardedLink[];
  declaredInputs: string[];
  unitKind?: DataUnitKind;
  studyId?: string;
  cohortIds: string[];
  derivedFromHashes: string[];
  passage: ProposedPassageCheckInput;
  verdict: Exclude<CheckVerdict, "stale" | "failed">;
  summary: string;
  refutesClaimOnFailure?: boolean;
}

type ValidatedCheckSpec = ValidatedDataCheckSpec | ValidatedPassageCheckSpec;

function normalizePassageText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\u00ad/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/-\s*\r?\n\s*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function normalizePassageWords(text: string): string {
  return normalizePassageText(text)
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function resolvePdfToolBinary(tool: "pdfinfo" | "pdftotext", pdfToolsFolder?: string): string {
  if (pdfToolsFolder !== undefined && pdfToolsFolder.trim().length > 0) {
    return path.join(pdfToolsFolder, "bin", tool);
  }
  return tool;
}

async function verifyPdfPassage(
  pdfFullPath: string,
  page: number,
  quote: string,
  options?: { pdfToolsFolder?: string; signal?: AbortSignal },
): Promise<{ verified: boolean; reason?: string }> {
  const execOpts = {
    encoding: "utf8" as const,
    timeout: PDF_VERIFY_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  };

  let pageCount: number | undefined;
  try {
    const { stdout } = await execFileAsync(resolvePdfToolBinary("pdfinfo", options?.pdfToolsFolder), [pdfFullPath], execOpts);
    const match = /^Pages:\s+(\d+)$/m.exec(stdout);
    if (match !== null) {
      pageCount = Number(match[1]);
    }
  } catch (err) {
    if (options?.signal?.aborted) {
      throw new CheckAbortedError("PDF passage verification aborted");
    }
    return {
      verified: false,
      reason: `pdfinfo could not parse PDF: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (pageCount === undefined || !Number.isInteger(pageCount) || pageCount < 1) {
    return { verified: false, reason: "pdfinfo did not report a valid page count" };
  }
  if (page > pageCount) {
    return { verified: false, reason: `cited page ${page} exceeds PDF page count (${pageCount})` };
  }

  let pageText: string;
  try {
    const { stdout } = await execFileAsync(
      resolvePdfToolBinary("pdftotext", options?.pdfToolsFolder),
      ["-f", String(page), "-l", String(page), pdfFullPath, "-"],
      execOpts,
    );
    pageText = stdout;
  } catch (err) {
    if (options?.signal?.aborted) {
      throw new CheckAbortedError("PDF passage verification aborted");
    }
    return {
      verified: false,
      reason: `pdftotext failed on page ${page}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const normPage = normalizePassageText(pageText);
  const normQuote = normalizePassageText(quote);
  if (normQuote.length === 0) {
    return { verified: false, reason: "passage quote is empty after normalization" };
  }
  if (normPage.includes(normQuote)) {
    return { verified: true };
  }

  const wordPage = normalizePassageWords(pageText);
  const wordQuote = normalizePassageWords(quote);
  if (wordQuote.length >= 8 && wordPage.includes(wordQuote)) {
    return { verified: true };
  }

  return { verified: false, reason: `quote not found on page ${page}` };
}

async function copySourcesToDisposableWorkspace(projectDir: string, disposableWorkDir: string): Promise<void> {
  const destSourcesDir = path.join(disposableWorkDir, SOURCES_DIR);
  await mkdir(destSourcesDir, { recursive: true });
  const srcSourcesDir = path.join(projectDir, SOURCES_DIR);
  let sourcesReal: string;
  try {
    sourcesReal = await realpath(srcSourcesDir);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) return;
    throw err;
  }

  const walk = async (dirFull: string, relPrefix: string): Promise<void> => {
    const entries = await readdir(dirFull);
    for (const entry of entries.sort()) {
      if (entry.startsWith(".")) continue;
      const entryFull = path.join(dirFull, entry);
      const entryRel = relPrefix.length > 0 ? `${relPrefix}/${entry}` : entry;
      const info = await lstat(entryFull);
      let resolvedFull = entryFull;
      let resolvedInfo = info;
      if (info.isSymbolicLink()) {
        const resolved = await realpath(entryFull).catch(() => undefined);
        if (!resolved || (resolved !== sourcesReal && !resolved.startsWith(sourcesReal + path.sep))) {
          continue;
        }
        resolvedFull = resolved;
        resolvedInfo = await stat(resolved);
      }
      if (resolvedInfo.isDirectory()) {
        await walk(resolvedFull, entryRel);
      } else if (resolvedInfo.isFile()) {
        const destFile = path.join(destSourcesDir, ...entryRel.split("/"));
        await mkdir(path.dirname(destFile), { recursive: true });
        await copyFile(resolvedFull, destFile);
      }
    }
  };

  await walk(sourcesReal, "");
}

async function populateDisposableWorkspace(projectDir: string, disposableWorkDir: string): Promise<void> {
  await copySourcesToDisposableWorkspace(projectDir, disposableWorkDir);
  const draftDest = path.join(disposableWorkDir, DRAFT_MD_FILE);
  try {
    const draftSrc = await resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE);
    const info = await lstat(draftSrc);
    if (!info.isSymbolicLink() && info.isFile()) {
      await copyFile(draftSrc, draftDest);
      return;
    }
  } catch (err) {
    if (!isErrnoWithCode(err, "ENOENT")) throw err;
  }
  const project = await readProject(projectDir);
  const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
  const evaluated = evaluateProject(project, onDiskHashes);
  await writeFile(draftDest, renderDraftMarkdown(evaluated), "utf8");
}

function objectContainsStringValue(value: unknown, target: string): boolean {
  if (typeof value === "string") {
    return value.trim() === target;
  }
  if (Array.isArray(value)) {
    return value.some((item) => objectContainsStringValue(item, target));
  }
  if (isPlainObject(value)) {
    return Object.values(value).some((entry) => objectContainsStringValue(entry, target));
  }
  return false;
}

function collectDesignColumnsFromDesign(design: CheckDesign | undefined, out: Set<string>): void {
  if (!design) return;
  out.add(design.value_column);
  if (design.comparison.kind === "two-group") {
    out.add(design.comparison.condition_column);
  } else {
    out.add(design.comparison.threshold_column);
  }
  if (design.unit_column !== undefined) {
    out.add(design.unit_column);
  }
  for (const col of design.group_columns ?? []) {
    out.add(col);
  }
}

function parseAndValidateCheckDesign(
  rawDesign: unknown,
  label: string,
  declaredInputs: readonly string[],
  csvProfilesByName: ReadonlyMap<string, CsvProfile>,
  csvProfileErrors: ReadonlyMap<string, string>,
): CheckDesign {
  if (!isPlainObject(rawDesign)) {
    throw new Error(`${label} must be an object`);
  }
  const inputCsv = assertSafeRelativePath(rawDesign.input_csv, `${label}.input_csv`);
  if (!declaredInputs.includes(inputCsv)) {
    throw new Error(`${label}.input_csv ("${inputCsv}") must appear in declaredInputs`);
  }
  const valueColumn = assertNonEmptyString(rawDesign.value_column, `${label}.value_column`);
  if (!isPlainObject(rawDesign.comparison)) {
    throw new Error(`${label}.comparison must be an object`);
  }
  const rawComp = rawDesign.comparison;
  let comparison: CheckDesignComparison;
  if (rawComp.kind === "two-group") {
    const conditionColumn = assertNonEmptyString(rawComp.condition_column, `${label}.comparison.condition_column`);
    const groupA = assertNonEmptyString(rawComp.group_a, `${label}.comparison.group_a`);
    const groupB = assertNonEmptyString(rawComp.group_b, `${label}.comparison.group_b`);
    if (groupA === groupB) {
      throw new Error(`${label}.comparison.group_a and group_b must differ (got "${groupA}")`);
    }
    let controlLabel: string | undefined;
    if (rawComp.control_label !== undefined) {
      controlLabel = assertNonEmptyString(rawComp.control_label, `${label}.comparison.control_label`);
    }
    comparison = {
      kind: "two-group",
      condition_column: conditionColumn,
      group_a: groupA,
      group_b: groupB,
      ...(controlLabel !== undefined ? { control_label: controlLabel } : {}),
    };
  } else if (rawComp.kind === "threshold") {
    const thresholdColumn = assertNonEmptyString(rawComp.threshold_column, `${label}.comparison.threshold_column`);
    if (typeof rawComp.cutoff !== "number" || !Number.isFinite(rawComp.cutoff)) {
      throw new Error(`${label}.comparison.cutoff must be a finite number`);
    }
    comparison = {
      kind: "threshold",
      threshold_column: thresholdColumn,
      cutoff: rawComp.cutoff,
    };
  } else {
    throw new Error(`Invalid ${label}.comparison.kind: "${String(rawComp.kind)}"`);
  }

  let unitColumn: string | undefined;
  if (rawDesign.unit_column !== undefined) {
    unitColumn = assertNonEmptyString(rawDesign.unit_column, `${label}.unit_column`);
  }
  let groupColumns: string[] | undefined;
  if (rawDesign.group_columns !== undefined) {
    const rawGroups = assertOptionalStringArray(rawDesign.group_columns, `${label}.group_columns`);
    if (rawGroups.length > 3) {
      throw new Error(`${label}.group_columns must contain at most 3 columns (got ${rawGroups.length})`);
    }
    groupColumns = rawGroups.map((col, idx) => assertNonEmptyString(col, `${label}.group_columns[${idx}]`));
  }

  const design: CheckDesign = {
    input_csv: inputCsv,
    value_column: valueColumn,
    comparison,
    ...(unitColumn !== undefined ? { unit_column: unitColumn } : {}),
    ...(groupColumns !== undefined ? { group_columns: groupColumns } : {}),
  };

  const profile = csvProfilesByName.get(inputCsv);
  if (!profile) {
    const parseErr = csvProfileErrors.get(inputCsv);
    throw new Error(
      parseErr !== undefined
        ? `${label}.input_csv ("${inputCsv}") could not be profiled as CSV: ${parseErr}`
        : `${label}.input_csv ("${inputCsv}") is not a readable CSV in sources/`,
    );
  }
  validateCheckDesignAgainstCsv(design, profile);
  return design;
}

function buildProposeChangeInput(
  changeId: string,
  entry: ProposedChangeEntry,
  agentStamp: AuthorStamp,
  failedCheckIds?: ReadonlySet<string>,
): ProposeChangeInput {
  let proposedEvidence = entry.proposedEvidence;
  if (proposedEvidence !== undefined && failedCheckIds !== undefined && failedCheckIds.size > 0) {
    proposedEvidence = proposedEvidence.filter((link) => !failedCheckIds.has(link.checkId));
  }
  return {
    id: changeId,
    kind: entry.kind,
    claimId: entry.claimId,
    ...(entry.proposedText !== undefined ? { proposedText: entry.proposedText } : {}),
    ...(proposedEvidence !== undefined ? { proposedEvidence } : {}),
    ...(entry.proposedCompetingGroupId !== undefined
      ? { proposedCompetingGroupId: entry.proposedCompetingGroupId }
      : {}),
    ...(entry.proposedRefinedFrom !== undefined ? { proposedRefinedFrom: entry.proposedRefinedFrom } : {}),
    ...(entry.proposedExplainsClaimId !== undefined
      ? { proposedExplainsClaimId: entry.proposedExplainsClaimId }
      : {}),
    ...(entry.proposedMechanismColumn !== undefined
      ? { proposedMechanismColumn: entry.proposedMechanismColumn }
      : {}),
    ...(entry.proposedNeedsData !== undefined ? { proposedNeedsData: entry.proposedNeedsData } : {}),
    ...(entry.targetCheckId !== undefined ? { targetCheckId: entry.targetCheckId } : {}),
    ...(entry.proposedRole !== undefined ? { proposedRole: entry.proposedRole } : {}),
    reason: entry.reason,
    ...(agentStamp.agentProgram !== undefined ? { agentProgram: agentStamp.agentProgram } : {}),
    ...(agentStamp.model !== undefined ? { model: agentStamp.model } : {}),
  };
}

interface ProposalValidationResult {
  validChecks: ValidatedCheckSpec[];
  validChanges: ProposedChangeEntry[];
  itemErrors: ProposalItemError[];
}

async function validateProposalDocument(
  projectDir: string,
  stagingDir: string,
  project: DraftProject,
  rawDoc: unknown,
  authorizedClaimIds?: ReadonlySet<string>,
): Promise<ProposalValidationResult> {
  if (!isPlainObject(rawDoc)) {
    return {
      validChecks: [],
      validChanges: [],
      itemErrors: [{ itemRef: PROPOSAL_FILE, error: "proposal.json must contain a JSON object" }],
    };
  }

  const rawChecks = rawDoc.checks === undefined ? [] : rawDoc.checks;
  if (!Array.isArray(rawChecks)) {
    return {
      validChecks: [],
      validChanges: [],
      itemErrors: [{ itemRef: `${PROPOSAL_FILE}.checks`, error: "proposal.json checks must be an array" }],
    };
  }
  const rawChanges = rawDoc.changes === undefined ? [] : rawDoc.changes;
  if (!Array.isArray(rawChanges)) {
    return {
      validChecks: [],
      validChanges: [],
      itemErrors: [{ itemRef: `${PROPOSAL_FILE}.changes`, error: "proposal.json changes must be an array" }],
    };
  }

  const { byName: csvProfilesByName, errorsByName: csvProfileErrors } = await profileProjectCsvSources(projectDir);
  const allCsvHeaders = new Set<string>();
  for (const profile of csvProfilesByName.values()) {
    for (const col of profile.columns) {
      allCsvHeaders.add(col.name);
    }
  }

  const existingClaimsById = new Map<string, Claim>(project.claims.map((c) => [c.id, c]));
  const candidateAddClaimIds = new Set<string>();
  for (const raw of rawChanges) {
    if (isPlainObject(raw) && raw.kind === "add-claim" && typeof raw.claimId === "string") {
      if (authorizedClaimIds === undefined || authorizedClaimIds.has(raw.claimId)) {
        candidateAddClaimIds.add(raw.claimId);
      }
    }
  }

  const itemErrors: ProposalItemError[] = [];
  const seenNewCheckIds = new Set<string>();
  let validChecks: ValidatedCheckSpec[] = [];

  for (let i = 0; i < rawChecks.length; i += 1) {
    const raw = rawChecks[i];
    const itemRef =
      isPlainObject(raw) && typeof raw.id === "string" && raw.id.trim().length > 0
        ? `check:${raw.id.trim()}`
        : `checks[${i}]`;
    try {
      if (!isPlainObject(raw)) {
        throw new Error(`proposal.checks[${i}] must be an object`);
      }
      const id = assertValidId(raw.id, `proposal.checks[${i}].id`);
      if (Object.hasOwn(project.checks, id) || seenNewCheckIds.has(id)) {
        throw new Error(`Duplicate check ID "${id}" in agent proposal`);
      }

      if (typeof raw.kind !== "string" || !VALID_CHECK_KINDS.has(raw.kind)) {
        throw new Error(`Invalid proposal.checks[${i}].kind: "${String(raw.kind)}"`);
      }
      const title = assertNonEmptyString(raw.title, `proposal.checks[${i}].title`);
      if (typeof raw.role !== "string" || !VALID_CHECK_ROLES.has(raw.role)) {
        throw new Error(`Invalid proposal.checks[${i}].role: "${String(raw.role)}"`);
      }
      const role = raw.role as CheckRole;

      const direction = raw.direction;
      if (direction !== undefined && (typeof direction !== "string" || !VALID_DIRECTIONS.has(direction))) {
        throw new Error(`Invalid proposal.checks[${i}].direction: "${String(direction)}"`);
      }

      const targetClaimIds = assertOptionalStringArray(raw.targetClaimIds, `proposal.checks[${i}].targetClaimIds`);
      const rawTargetLinks = raw.targetLinks;
      if (rawTargetLinks !== undefined && !Array.isArray(rawTargetLinks)) {
        throw new Error(`proposal.checks[${i}].targetLinks must be an array`);
      }
      const targetLinksInput = rawTargetLinks ?? [];
      if (targetClaimIds.length > 0 && targetLinksInput.length > 0) {
        throw new Error(`proposal.checks[${i}] cannot specify both non-empty targetClaimIds and targetLinks`);
      }

      const links: AppendCheckLink[] = [];
      const newClaimLinks: NewClaimForwardedLink[] = [];
      const seenTargets = new Set<string>();
      const localPredictions: Array<{ claimId: string; predicts: MetricPrediction }> = [];

      if (targetLinksInput.length > 0) {
        for (let k = 0; k < targetLinksInput.length; k += 1) {
          const entry = targetLinksInput[k];
          if (!isPlainObject(entry)) {
            throw new Error(`proposal.checks[${i}].targetLinks[${k}] must be an object`);
          }
          const claimId = assertValidId(entry.claimId, `proposal.checks[${i}].targetLinks[${k}].claimId`);
          const existingTarget = existingClaimsById.get(claimId);
          const isExisting = existingTarget !== undefined;
          const isNewProposal = !isExisting && candidateAddClaimIds.has(claimId);
          if (!isExisting && !isNewProposal) {
            throw new Error(`proposal.checks[${i}] references non-existent targetLinks[${k}].claimId "${claimId}"`);
          }
          if (existingTarget?.retiredAt !== undefined) {
            throw new Error(`proposal.checks[${i}] cannot link to retired claim "${claimId}"`);
          }
          if (authorizedClaimIds !== undefined && !authorizedClaimIds.has(claimId)) {
            throw new Error(`proposal.checks[${i}] targets claim "${claimId}" outside authorized scope`);
          }
          if (seenTargets.has(claimId)) {
            throw new Error(`proposal.checks[${i}] contains duplicate targetLinks claimId "${claimId}"`);
          }
          seenTargets.add(claimId);

          let linkDirection = direction as EvidenceDirection | undefined;
          if (entry.direction !== undefined) {
            if (typeof entry.direction !== "string" || !VALID_DIRECTIONS.has(entry.direction)) {
              throw new Error(
                `Invalid proposal.checks[${i}].targetLinks[${k}].direction: "${String(entry.direction)}"`,
              );
            }
            linkDirection = entry.direction as EvidenceDirection;
          }

          let linkRole = role;
          if (entry.role !== undefined) {
            if (typeof entry.role !== "string" || !VALID_CHECK_ROLES.has(entry.role)) {
              throw new Error(`Invalid proposal.checks[${i}].targetLinks[${k}].role: "${String(entry.role)}"`);
            }
            linkRole = entry.role as CheckRole;
          }

          let linkPredicts: MetricPrediction | undefined;
          if (entry.predicts !== undefined) {
            linkPredicts = validateMetricPrediction(
              entry.predicts,
              `proposal.checks[${i}].targetLinks[${k}].predicts`,
            );
            if (linkDirection === "opposite") {
              throw new Error(
                `proposal.checks[${i}].targetLinks[${k}] cannot specify both predicts and direction="opposite"`,
              );
            }
            localPredictions.push({ claimId, predicts: linkPredicts });
          }

          if (isExisting) {
            links.push({
              claimId,
              role: linkRole,
              ...(linkDirection !== undefined ? { direction: linkDirection } : {}),
              ...(linkPredicts !== undefined ? { predicts: linkPredicts } : {}),
            });
          } else {
            newClaimLinks.push({
              claimId,
              link: {
                checkId: id,
                role: linkRole,
                ...(linkDirection !== undefined ? { direction: linkDirection } : {}),
                ...(linkPredicts !== undefined ? { predicts: linkPredicts } : {}),
              },
            });
          }
        }
      } else {
        for (const claimId of targetClaimIds) {
          assertValidId(claimId, `proposal.checks[${i}].targetClaimIds entry`);
          const existingTarget = existingClaimsById.get(claimId);
          const isExisting = existingTarget !== undefined;
          const isNewProposal = !isExisting && candidateAddClaimIds.has(claimId);
          if (!isExisting && !isNewProposal) {
            throw new Error(`proposal.checks[${i}] references non-existent targetClaimId "${claimId}"`);
          }
          if (existingTarget?.retiredAt !== undefined) {
            throw new Error(`proposal.checks[${i}] cannot link to retired claim "${claimId}"`);
          }
          if (authorizedClaimIds !== undefined && !authorizedClaimIds.has(claimId)) {
            throw new Error(`proposal.checks[${i}] targets claim "${claimId}" outside authorized scope`);
          }
          if (seenTargets.has(claimId)) {
            throw new Error(`proposal.checks[${i}] contains duplicate targetClaimId "${claimId}"`);
          }
          seenTargets.add(claimId);
          if (isExisting) {
            links.push({
              claimId,
              role,
              ...(direction !== undefined ? { direction: direction as EvidenceDirection } : {}),
            });
          } else {
            newClaimLinks.push({
              claimId,
              link: {
                checkId: id,
                role,
                ...(direction !== undefined ? { direction: direction as EvidenceDirection } : {}),
              },
            });
          }
        }
      }

      for (let a = 0; a < localPredictions.length; a += 1) {
        for (let b = a + 1; b < localPredictions.length; b += 1) {
          const first = localPredictions[a]!;
          const second = localPredictions[b]!;
          if (predictionsOverlap(first.predicts, second.predicts)) {
            throw new Error(
              `Discriminating check "${id}" has overlapping predicted ranges on metric "${first.predicts.metric}" for claims "${first.claimId}" and "${second.claimId}"`,
            );
          }
        }
      }

      const declaredInputs = assertOptionalStringArray(raw.declaredInputs, `proposal.checks[${i}].declaredInputs`);
      for (const input of declaredInputs) {
        await verifySourceRegularFile(projectDir, input, `proposal.checks[${i}].declaredInputs`);
      }

      let unitKind: DataUnitKind | undefined;
      if (raw.unitKind !== undefined) {
        if (typeof raw.unitKind !== "string" || !VALID_UNIT_KINDS.has(raw.unitKind)) {
          throw new Error(`Invalid proposal.checks[${i}].unitKind: "${String(raw.unitKind)}"`);
        }
        unitKind = raw.unitKind as DataUnitKind;
      }

      let studyId: string | undefined;
      if (raw.studyId !== undefined) {
        if (typeof raw.studyId !== "string") {
          throw new Error(`proposal.checks[${i}].studyId must be a string`);
        }
        if (raw.studyId.trim().length > 0) {
          studyId = raw.studyId.trim();
        }
      }

      const cohortIds = assertOptionalStringArray(raw.cohortIds, `proposal.checks[${i}].cohortIds`);
      const derivedFromHashes = assertOptionalStringArray(
        raw.derivedFromHashes,
        `proposal.checks[${i}].derivedFromHashes`,
      );

      if (raw.refutesClaimOnFailure !== undefined && typeof raw.refutesClaimOnFailure !== "boolean") {
        throw new Error(`proposal.checks[${i}].refutesClaimOnFailure must be a boolean`);
      }
      const refutesClaimOnFailure = raw.refutesClaimOnFailure as boolean | undefined;

      if (raw.kind === "data") {
        if (raw.scriptFile === undefined) {
          throw new Error(`proposal.checks[${i}] ("${id}") of kind "data" requires scriptFile`);
        }
        const scriptFullPath = await resolveStagedScriptPath(stagingDir, raw.scriptFile, id);
        let params: Record<string, unknown> = {};
        if (raw.params !== undefined) {
          if (!isPlainObject(raw.params)) {
            throw new Error(`proposal.checks[${i}].params must be a plain object`);
          }
          params = raw.params;
        }
        let unitColumn: string | undefined;
        if (raw.unitColumn !== undefined) {
          unitColumn = assertNonEmptyString(raw.unitColumn, `proposal.checks[${i}].unitColumn`);
          if (declaredInputs.length === 1 && declaredInputs[0]!.toLowerCase().endsWith(".csv")) {
            const csvProf = csvProfilesByName.get(declaredInputs[0]!);
            if (csvProf && !csvProf.columns.some((c) => c.name === unitColumn)) {
              throw new Error(
                `proposal.checks[${i}].unitColumn ("${unitColumn}") not found in CSV "${declaredInputs[0]}"`,
              );
            }
          }
        }
        let design: CheckDesign | undefined;
        if (raw.design !== undefined) {
          design = parseAndValidateCheckDesign(
            raw.design,
            `proposal.checks[${i}].design`,
            declaredInputs,
            csvProfilesByName,
            csvProfileErrors,
          );
        }
        const summary = typeof raw.summary === "string" && raw.summary.trim().length > 0 ? raw.summary.trim() : undefined;

        seenNewCheckIds.add(id);
        validChecks.push({
          kind: "data",
          id,
          title,
          role,
          links,
          newClaimLinks,
          declaredInputs,
          ...(unitColumn !== undefined ? { unitColumn } : {}),
          ...(unitKind !== undefined ? { unitKind } : {}),
          ...(studyId !== undefined ? { studyId } : {}),
          cohortIds,
          derivedFromHashes,
          scriptFullPath,
          params,
          ...(design !== undefined ? { design } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(refutesClaimOnFailure !== undefined ? { refutesClaimOnFailure } : {}),
        });
      } else {
        if (raw.design !== undefined) {
          throw new Error(`proposal.checks[${i}] ("${id}"): design is only allowed on data checks`);
        }
        if (!isPlainObject(raw.passage)) {
          throw new Error(`proposal.checks[${i}] ("${id}") of kind "passage" requires passage object`);
        }
        const sourceFile = assertSafeRelativePath(raw.passage.sourceFile, `proposal.checks[${i}].passage.sourceFile`);
        await verifySourceRegularFile(projectDir, sourceFile, `proposal.checks[${i}].passage.sourceFile`);
        if (typeof raw.passage.page !== "number" || !Number.isInteger(raw.passage.page) || raw.passage.page < 1) {
          throw new Error(`proposal.checks[${i}].passage.page must be a positive integer`);
        }
        const quote = assertNonEmptyString(raw.passage.quote, `proposal.checks[${i}].passage.quote`);
        let figureOrTable: string | undefined;
        if (raw.passage.figureOrTable !== undefined) {
          if (typeof raw.passage.figureOrTable !== "string") {
            throw new Error(`proposal.checks[${i}].passage.figureOrTable must be a string`);
          }
          if (raw.passage.figureOrTable.trim().length > 0) {
            figureOrTable = raw.passage.figureOrTable.trim();
          }
        }

        if (typeof raw.verdict !== "string" || !VALID_PROPOSED_VERDICTS.has(raw.verdict)) {
          throw new Error(
            `proposal.checks[${i}] ("${id}") of kind "passage" requires an explicit verdict (${Array.from(VALID_PROPOSED_VERDICTS).join(" | ")})`,
          );
        }
        const verdict = raw.verdict as Exclude<CheckVerdict, "stale" | "failed">;
        const summary =
          typeof raw.summary === "string" && raw.summary.trim().length > 0
            ? raw.summary.trim()
            : `${title} (${sourceFile}, p. ${raw.passage.page})`;

        const mergedInputs = Array.from(new Set([sourceFile, ...declaredInputs]));
        seenNewCheckIds.add(id);
        validChecks.push({
          kind: "passage",
          id,
          title,
          role,
          links,
          newClaimLinks,
          declaredInputs: mergedInputs,
          ...(unitKind !== undefined ? { unitKind } : {}),
          ...(studyId !== undefined ? { studyId } : {}),
          cohortIds,
          derivedFromHashes,
          passage: {
            sourceFile,
            page: raw.passage.page,
            ...(figureOrTable !== undefined ? { figureOrTable } : {}),
            quote,
          },
          verdict,
          summary,
          ...(refutesClaimOnFailure !== undefined ? { refutesClaimOnFailure } : {}),
        });
      }
    } catch (err) {
      itemErrors.push({
        itemRef,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let validChanges: ProposedChangeEntry[] = [];
  const seenAddClaimIds = new Set<string>();
  const seenChangeIds = new Set<string>(project.trackedChanges.map((c) => c.id));

  for (let i = 0; i < rawChanges.length; i += 1) {
    const raw = rawChanges[i];
    const itemRef =
      isPlainObject(raw) && typeof raw.claimId === "string" && raw.claimId.trim().length > 0
        ? `change:${raw.claimId.trim()}`
        : `changes[${i}]`;
    try {
      if (!isPlainObject(raw)) {
        throw new Error(`proposal.changes[${i}] must be an object`);
      }
      if (typeof raw.kind !== "string" || !VALID_CHANGE_KINDS.has(raw.kind)) {
        throw new Error(`Invalid proposal.changes[${i}].kind: "${String(raw.kind)}"`);
      }
      const kind = raw.kind as TrackedChangeKind;
      const claimId = assertValidId(raw.claimId, `proposal.changes[${i}].claimId`);
      if (authorizedClaimIds !== undefined && !authorizedClaimIds.has(claimId)) {
        throw new Error(`proposal.changes[${i}] targets claim "${claimId}" outside authorized scope`);
      }
      const reason = assertNonEmptyString(raw.reason, `proposal.changes[${i}].reason`);
      const id = raw.id !== undefined ? assertValidId(raw.id, `proposal.changes[${i}].id`) : undefined;
      if (id !== undefined && seenChangeIds.has(id)) {
        throw new Error(`Tracked change ID "${id}" already exists`);
      }

      if (kind === "add-claim") {
        if (existingClaimsById.has(claimId)) {
          throw new Error(`Cannot propose add-claim for existing claim "${claimId}"`);
        }
        if (seenAddClaimIds.has(claimId)) {
          throw new Error(`Duplicate add-claim for claimId "${claimId}" in agent proposal`);
        }
      } else {
        const existingTarget = existingClaimsById.get(claimId);
        if (!existingTarget) {
          throw new Error(`Cannot propose ${kind} for non-existent claim "${claimId}"`);
        }
        if (existingTarget.retiredAt !== undefined) {
          throw new Error(`Cannot propose ${kind}: claim "${claimId}" is already retired`);
        }
      }

      let proposedEvidence: ClaimEvidenceLink[] | undefined;
      if (raw.proposedEvidence !== undefined) {
        if (!Array.isArray(raw.proposedEvidence)) {
          throw new Error(`proposal.changes[${i}].proposedEvidence must be an array`);
        }
        const seenEvidenceCheckIds = new Set<string>();
        proposedEvidence = raw.proposedEvidence.map((item, linkIdx) => {
          if (!isPlainObject(item)) {
            throw new Error(`proposal.changes[${i}].proposedEvidence[${linkIdx}] must be an object`);
          }
          const checkId = assertValidId(item.checkId, `proposal.changes[${i}].proposedEvidence[${linkIdx}].checkId`);
          if (seenEvidenceCheckIds.has(checkId)) {
            throw new Error(`Duplicate checkId "${checkId}" in proposal.changes[${i}].proposedEvidence`);
          }
          seenEvidenceCheckIds.add(checkId);
          if (typeof item.role !== "string" || !VALID_CHECK_ROLES.has(item.role)) {
            throw new Error(`Invalid role in proposal.changes[${i}].proposedEvidence[${linkIdx}]`);
          }
          if (item.direction !== undefined && (typeof item.direction !== "string" || !VALID_DIRECTIONS.has(item.direction))) {
            throw new Error(`Invalid direction in proposal.changes[${i}].proposedEvidence[${linkIdx}]`);
          }
          let linkPredicts: MetricPrediction | undefined;
          if (item.predicts !== undefined) {
            linkPredicts = validateMetricPrediction(
              item.predicts,
              `proposal.changes[${i}].proposedEvidence[${linkIdx}].predicts`,
            );
            if (item.direction === "opposite") {
              throw new Error(
                `proposal.changes[${i}].proposedEvidence[${linkIdx}] cannot specify both predicts and direction="opposite"`,
              );
            }
          }
          return {
            checkId,
            role: item.role as CheckRole,
            ...(item.direction !== undefined ? { direction: item.direction as EvidenceDirection } : {}),
            ...(linkPredicts !== undefined ? { predicts: linkPredicts } : {}),
          };
        });
      }

      const proposedCompetingGroupId =
        raw.proposedCompetingGroupId !== undefined
          ? assertValidId(raw.proposedCompetingGroupId, `proposal.changes[${i}].proposedCompetingGroupId`)
          : undefined;
      const proposedRefinedFrom =
        raw.proposedRefinedFrom !== undefined
          ? assertValidId(raw.proposedRefinedFrom, `proposal.changes[${i}].proposedRefinedFrom`)
          : undefined;
      const proposedExplainsClaimId =
        raw.proposedExplainsClaimId !== undefined
          ? assertValidId(raw.proposedExplainsClaimId, `proposal.changes[${i}].proposedExplainsClaimId`)
          : undefined;
      const proposedMechanismColumn =
        raw.proposedMechanismColumn !== undefined
          ? assertNonEmptyString(raw.proposedMechanismColumn, `proposal.changes[${i}].proposedMechanismColumn`)
          : undefined;
      const proposedNeedsData =
        raw.proposedNeedsData !== undefined
          ? assertNonEmptyString(raw.proposedNeedsData, `proposal.changes[${i}].proposedNeedsData`)
          : undefined;

      if (proposedMechanismColumn !== undefined && proposedNeedsData !== undefined) {
        throw new Error(
          `proposal.changes[${i}] ("${claimId}") cannot specify both proposedMechanismColumn and proposedNeedsData`,
        );
      }

      const entry: ProposedChangeEntry = {
        ...(id !== undefined ? { id } : {}),
        kind,
        claimId,
        ...(raw.proposedText !== undefined ? { proposedText: raw.proposedText as string } : {}),
        ...(proposedEvidence !== undefined ? { proposedEvidence } : {}),
        ...(proposedCompetingGroupId !== undefined ? { proposedCompetingGroupId } : {}),
        ...(proposedRefinedFrom !== undefined ? { proposedRefinedFrom } : {}),
        ...(proposedExplainsClaimId !== undefined ? { proposedExplainsClaimId } : {}),
        ...(proposedMechanismColumn !== undefined ? { proposedMechanismColumn } : {}),
        ...(proposedNeedsData !== undefined ? { proposedNeedsData } : {}),
        ...(raw.targetCheckId !== undefined ? { targetCheckId: raw.targetCheckId as string } : {}),
        ...(raw.proposedRole !== undefined ? { proposedRole: raw.proposedRole as CheckRole } : {}),
        reason,
      };

      // Validate per-item against proposeChange invariants upfront.
      const dryId = id ?? `dry-chg-${i}`;
      proposeChange(
        project,
        buildProposeChangeInput(dryId, entry, { actor: "agent" }),
        "agent",
      );

      if (kind === "add-claim") {
        seenAddClaimIds.add(claimId);
      }
      if (id !== undefined) {
        seenChangeIds.add(id);
      }
      validChanges.push(entry);
    } catch (err) {
      itemErrors.push({
        itemRef,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Convergence pass enforcing cross-item dependencies, causal rival rules 1-8, and Rule 9 predicts overlap.
  const maxPasses = validChecks.length + validChanges.length + 5;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let removedAny = false;
    const validCheckMap = new Map<string, ValidatedCheckSpec>(validChecks.map((c) => [c.id, c]));
    const validAddClaimMap = new Map<string, ProposedChangeEntry>();
    for (const ch of validChanges) {
      if (ch.kind === "add-claim") {
        validAddClaimMap.set(ch.claimId, ch);
      }
    }

    const dropCheck = (checkId: string, error: string): void => {
      const idx = validChecks.findIndex((c) => c.id === checkId);
      if (idx === -1) return;
      validChecks.splice(idx, 1);
      validCheckMap.delete(checkId);
      itemErrors.push({ itemRef: `check:${checkId}`, error });
      removedAny = true;
    };

    const dropChange = (change: ProposedChangeEntry, error: string): void => {
      const idx = validChanges.indexOf(change);
      if (idx === -1) return;
      validChanges.splice(idx, 1);
      if (change.kind === "add-claim") {
        validAddClaimMap.delete(change.claimId);
      }
      itemErrors.push({ itemRef: `change:${change.claimId}`, error });
      removedAny = true;
    };

    // 1. Reject checks whose forwarded new-claim targets did not survive validation.
    for (const chk of [...validChecks]) {
      const missingTarget = chk.newClaimLinks.find((nl) => !validAddClaimMap.has(nl.claimId));
      if (missingTarget) {
        dropCheck(
          chk.id,
          `Check "${chk.id}" targets new claim "${missingTarget.claimId}" which failed validation or is missing`,
        );
      }
    }
    if (removedAny) continue;

    // 2. Reject add-claims whose explicit proposedEvidence references a check that does not exist (existing or valid new).
    for (const ch of [...validChanges]) {
      if (ch.kind !== "add-claim" || !ch.proposedEvidence) continue;
      const missingCheck = ch.proposedEvidence.find(
        (ev) => !Object.hasOwn(project.checks, ev.checkId) && !validCheckMap.has(ev.checkId),
      );
      if (missingCheck) {
        dropChange(
          ch,
          `Claim "${ch.claimId}" references check "${missingCheck.checkId}" which does not exist or failed validation`,
        );
      }
    }
    if (removedAny) continue;

    // Snapshot effective claim metadata across existing claims + surviving add-claim / reword-claim entries.
    interface EffectiveClaimMeta {
      claimId: string;
      isExisting: boolean;
      retired: boolean;
      competingGroupId?: string;
      explainsClaimId?: string;
      mechanismColumn?: string;
      needsData?: string;
    }

    const effectiveMetaByClaimId = new Map<string, EffectiveClaimMeta>();
    for (const existing of project.claims) {
      effectiveMetaByClaimId.set(existing.id, {
        claimId: existing.id,
        isExisting: true,
        retired: existing.retiredAt !== undefined,
        ...(existing.competingGroupId !== undefined ? { competingGroupId: existing.competingGroupId } : {}),
        ...(existing.explainsClaimId !== undefined ? { explainsClaimId: existing.explainsClaimId } : {}),
        ...(existing.mechanismColumn !== undefined ? { mechanismColumn: existing.mechanismColumn } : {}),
        ...(existing.needsData !== undefined ? { needsData: existing.needsData } : {}),
      });
    }
    for (const ch of validChanges) {
      if (ch.kind === "add-claim") {
        effectiveMetaByClaimId.set(ch.claimId, {
          claimId: ch.claimId,
          isExisting: false,
          retired: false,
          ...(ch.proposedCompetingGroupId !== undefined ? { competingGroupId: ch.proposedCompetingGroupId } : {}),
          ...(ch.proposedExplainsClaimId !== undefined ? { explainsClaimId: ch.proposedExplainsClaimId } : {}),
          ...(ch.proposedMechanismColumn !== undefined ? { mechanismColumn: ch.proposedMechanismColumn } : {}),
          ...(ch.proposedNeedsData !== undefined ? { needsData: ch.proposedNeedsData } : {}),
        });
      } else if (ch.kind === "reword-claim") {
        const prev = effectiveMetaByClaimId.get(ch.claimId);
        if (prev) {
          const nextMechanism =
            ch.proposedMechanismColumn !== undefined
              ? ch.proposedMechanismColumn
              : ch.proposedNeedsData !== undefined
                ? undefined
                : prev.mechanismColumn;
          const nextNeedsData =
            ch.proposedNeedsData !== undefined
              ? ch.proposedNeedsData
              : ch.proposedMechanismColumn !== undefined
                ? undefined
                : prev.needsData;
          effectiveMetaByClaimId.set(ch.claimId, {
            ...prev,
            ...(ch.proposedCompetingGroupId !== undefined ? { competingGroupId: ch.proposedCompetingGroupId } : {}),
            ...(ch.proposedExplainsClaimId !== undefined ? { explainsClaimId: ch.proposedExplainsClaimId } : {}),
            ...(nextMechanism !== undefined ? { mechanismColumn: nextMechanism } : { mechanismColumn: undefined }),
            ...(nextNeedsData !== undefined ? { needsData: nextNeedsData } : { needsData: undefined }),
          });
        }
      }
    }

    const collectLinksForClaim = (claimId: string, change?: ProposedChangeEntry): ClaimEvidenceLink[] => {
      const merged: ClaimEvidenceLink[] = [];
      const seen = new Set<string>();
      const pushLink = (link: ClaimEvidenceLink): void => {
        if (seen.has(link.checkId)) return;
        seen.add(link.checkId);
        merged.push(link);
      };
      const existingClaim = existingClaimsById.get(claimId);
      if (existingClaim) {
        for (const ev of existingClaim.evidence) pushLink(ev);
      }
      if (change?.proposedEvidence) {
        for (const ev of change.proposedEvidence) pushLink(ev);
      }
      for (const chk of validChecks) {
        for (const nl of chk.newClaimLinks) {
          if (nl.claimId === claimId) pushLink(nl.link);
        }
        for (const el of chk.links) {
          if (el.claimId === claimId) {
            pushLink({
              checkId: chk.id,
              role: el.role ?? chk.role,
              ...(el.direction !== undefined ? { direction: el.direction } : {}),
              ...(el.predicts !== undefined ? { predicts: el.predicts } : {}),
            });
          }
        }
      }
      return merged;
    };

    // 3. Enforce causal rival validation rules 1-8 on add-claim and reword-claim entries.
    for (const ch of [...validChanges]) {
      if (ch.kind !== "add-claim" && ch.kind !== "reword-claim") continue;
      const meta = effectiveMetaByClaimId.get(ch.claimId);
      if (!meta) continue;

      if (meta.explainsClaimId === undefined) {
        if (ch.proposedMechanismColumn !== undefined || ch.proposedNeedsData !== undefined) {
          dropChange(
            ch,
            `Claim "${ch.claimId}" sets proposedMechanismColumn or proposedNeedsData without proposedExplainsClaimId`,
          );
          continue;
        }
        // Non-explanation claim joining a competingGroupId that contains explanations violates Rule 2.
        if (meta.competingGroupId !== undefined) {
          const groupMembers = Array.from(effectiveMetaByClaimId.values()).filter(
            (m) => m.competingGroupId === meta.competingGroupId,
          );
          const hasExplanationMember = groupMembers.some((m) => m.explainsClaimId !== undefined);
          if (hasExplanationMember) {
            dropChange(
              ch,
              `Claim "${ch.claimId}" in competingGroupId "${meta.competingGroupId}" must set proposedExplainsClaimId to match the other causal explanations in that group`,
            );
            continue;
          }
        }
        continue;
      }

      const explainedId = meta.explainsClaimId;

      // Rule 1: Explained claim exists (existing or valid add-claim in same proposal), is not retired, and is not itself an explanation.
      const explainedMeta = effectiveMetaByClaimId.get(explainedId);
      if (!explainedMeta) {
        dropChange(
          ch,
          `Causal explanation "${ch.claimId}" references non-existent or rejected explained claim "${explainedId}"`,
        );
        continue;
      }
      if (explainedMeta.retired) {
        dropChange(
          ch,
          `Causal explanation "${ch.claimId}" cannot explain retired claim "${explainedId}"`,
        );
        continue;
      }
      if (explainedMeta.explainsClaimId !== undefined) {
        dropChange(
          ch,
          `Causal explanation "${ch.claimId}" cannot explain "${explainedId}" because "${explainedId}" is itself an explanation`,
        );
        continue;
      }

      // Rule 2: proposedCompetingGroupId required; every member explains the same claim; rival set has >= 2 members.
      const groupId = meta.competingGroupId;
      if (groupId === undefined) {
        dropChange(
          ch,
          `Causal explanation "${ch.claimId}" requires proposedCompetingGroupId`,
        );
        continue;
      }
      const groupMembers = Array.from(effectiveMetaByClaimId.values()).filter((m) => m.competingGroupId === groupId);
      const mismatchedMember = groupMembers.find((m) => m.explainsClaimId !== explainedId);
      if (mismatchedMember) {
        dropChange(
          ch,
          `Every member of competingGroupId "${groupId}" must explain the same claim "${explainedId}" (found mismatch on "${mismatchedMember.claimId}")`,
        );
        continue;
      }
      if (groupMembers.length < 2) {
        dropChange(
          ch,
          `Causal rival group "${groupId}" explaining "${explainedId}" requires at least 2 members (found ${groupMembers.length})`,
        );
        continue;
      }

      // Rule 3: Exactly one of proposedMechanismColumn or proposedNeedsData is set.
      const hasMechanism = meta.mechanismColumn !== undefined;
      const hasNeedsData = meta.needsData !== undefined;
      if (hasMechanism === hasNeedsData) {
        dropChange(
          ch,
          `Causal explanation "${ch.claimId}" must specify exactly one of proposedMechanismColumn or proposedNeedsData`,
        );
        continue;
      }

      if (hasMechanism) {
        const mechCol = meta.mechanismColumn!;

        // Rule 4: proposedMechanismColumn exists in headers of a CSV in sources/.
        if (!allCsvHeaders.has(mechCol)) {
          dropChange(
            ch,
            `Causal explanation "${ch.claimId}" proposedMechanismColumn "${mechCol}" does not exist in any CSV header in sources/`,
          );
          continue;
        }

        // Rule 5: proposedMechanismColumn is NOT one of the design columns of the explained claim's supporting checks.
        const explainedAddChange = validAddClaimMap.get(explainedId);
        const explainedLinks = collectLinksForClaim(explainedId, explainedAddChange);
        const explainedDesignCols = new Set<string>();
        for (const ev of explainedLinks) {
          if (ev.role !== "primary" && ev.role !== "replication") continue;
          const existingChk = project.checks[ev.checkId];
          if (existingChk?.design) {
            collectDesignColumnsFromDesign(existingChk.design, explainedDesignCols);
          }
          const newChk = validCheckMap.get(ev.checkId);
          if (newChk && newChk.kind === "data" && newChk.design) {
            collectDesignColumnsFromDesign(newChk.design, explainedDesignCols);
          }
        }
        if (explainedDesignCols.has(mechCol)) {
          dropChange(
            ch,
            `Causal explanation "${ch.claimId}" proposedMechanismColumn "${mechCol}" cannot reuse a design column of explained claim "${explainedId}"`,
          );
          continue;
        }

        // Rule 6: proposedMechanismColumn differs from mechanismColumn of every other member in the rival set (including retired members).
        const dupRival = groupMembers.find((m) => m.claimId !== ch.claimId && m.mechanismColumn === mechCol);
        if (dupRival) {
          dropChange(
            ch,
            `Causal explanation "${ch.claimId}" proposedMechanismColumn "${mechCol}" duplicates mechanismColumn of rival "${dupRival.claimId}" in group "${groupId}"`,
          );
          continue;
        }

        // Rule 7: proposedMechanismColumn requires a signature check created in the same proposal.
        const requiresNewSignature = ch.kind === "add-claim" || ch.proposedMechanismColumn !== undefined;
        if (requiresNewSignature) {
          const claimLinks = collectLinksForClaim(ch.claimId, ch);
          const hasSignatureCheck = claimLinks.some((link) => {
            if (link.role !== "primary" || link.predicts === undefined) return false;
            const proposedChk = validCheckMap.get(link.checkId);
            if (!proposedChk || proposedChk.kind !== "data") return false;
            if (!objectContainsStringValue(proposedChk.params, mechCol)) return false;
            return proposedChk.declaredInputs.some((input) => {
              const prof = csvProfilesByName.get(input);
              return prof !== undefined && prof.columns.some((c) => c.name === mechCol);
            });
          });
          if (!hasSignatureCheck) {
            dropChange(
              ch,
              `Causal explanation "${ch.claimId}" with proposedMechanismColumn "${mechCol}" requires a signature data check created in the same proposal, linked with role "primary" and a predicts range, whose params contain "${mechCol}" and whose declaredInputs include a CSV with that column`,
            );
            continue;
          }
        }
      } else {
        // Rule 8: proposedNeedsData is 10-300 chars and the claim has NO primary or replication links.
        const needsData = meta.needsData!;
        if (needsData.length < MIN_NEEDS_DATA_LENGTH || needsData.length > MAX_NEEDS_DATA_LENGTH) {
          dropChange(
            ch,
            `Causal explanation "${ch.claimId}" proposedNeedsData must be ${MIN_NEEDS_DATA_LENGTH} to ${MAX_NEEDS_DATA_LENGTH} characters (got ${needsData.length})`,
          );
          continue;
        }
        const claimLinks = collectLinksForClaim(ch.claimId, ch);
        const forbiddenLink = claimLinks.find((link) => link.role === "primary" || link.role === "replication");
        if (forbiddenLink) {
          dropChange(
            ch,
            `Causal explanation "${ch.claimId}" with proposedNeedsData must not have primary or replication evidence links (found "${forbiddenLink.checkId}" with role "${forbiddenLink.role}")`,
          );
          continue;
        }
      }
    }
    if (removedAny) continue;

    // 4. Rule 9: Overlapping predicts across ALL links to a check in the whole competing group (including EXISTING claims).
    interface PredictionEntry {
      claimId: string;
      groupId?: string;
      predicts: MetricPrediction;
      source: "existing" | "check" | "change";
      checkSpec?: ValidatedCheckSpec;
      changeEntry?: ProposedChangeEntry;
    }

    const predictionsByCheckId = new Map<string, PredictionEntry[]>();
    const addPred = (checkId: string, entry: PredictionEntry): void => {
      const list = predictionsByCheckId.get(checkId) ?? [];
      if (list.some((existing) => existing.claimId === entry.claimId && existing.source === entry.source)) {
        return;
      }
      list.push(entry);
      predictionsByCheckId.set(checkId, list);
    };

    for (const existing of project.claims) {
      const groupId = effectiveMetaByClaimId.get(existing.id)?.competingGroupId;
      for (const ev of existing.evidence) {
        if (ev.predicts !== undefined) {
          addPred(ev.checkId, {
            claimId: existing.id,
            ...(groupId !== undefined ? { groupId } : {}),
            predicts: ev.predicts,
            source: "existing",
          });
        }
      }
    }
    for (const chk of validChecks) {
      for (const link of chk.links) {
        if (link.predicts !== undefined) {
          const groupId = effectiveMetaByClaimId.get(link.claimId)?.competingGroupId;
          addPred(chk.id, {
            claimId: link.claimId,
            ...(groupId !== undefined ? { groupId } : {}),
            predicts: link.predicts,
            source: "check",
            checkSpec: chk,
          });
        }
      }
      for (const nl of chk.newClaimLinks) {
        if (nl.link.predicts !== undefined) {
          const groupId = effectiveMetaByClaimId.get(nl.claimId)?.competingGroupId;
          addPred(chk.id, {
            claimId: nl.claimId,
            ...(groupId !== undefined ? { groupId } : {}),
            predicts: nl.link.predicts,
            source: "check",
            checkSpec: chk,
          });
        }
      }
    }
    for (const ch of validChanges) {
      if (!ch.proposedEvidence) continue;
      const groupId = effectiveMetaByClaimId.get(ch.claimId)?.competingGroupId;
      for (const ev of ch.proposedEvidence) {
        if (ev.predicts !== undefined) {
          const existingList = predictionsByCheckId.get(ev.checkId);
          if (existingList?.some((e) => e.claimId === ch.claimId)) continue;
          addPred(ev.checkId, {
            claimId: ch.claimId,
            ...(groupId !== undefined ? { groupId } : {}),
            predicts: ev.predicts,
            source: "change",
            changeEntry: ch,
          });
        }
      }
    }

    for (const [checkId, entries] of predictionsByCheckId) {
      for (let a = 0; a < entries.length; a += 1) {
        for (let b = a + 1; b < entries.length; b += 1) {
          const first = entries[a]!;
          const second = entries[b]!;
          if (first.claimId === second.claimId) continue;
          if (first.source === "existing" && second.source === "existing") continue;
          if (!predictionsOverlap(first.predicts, second.predicts)) continue;

          const sameCompetingGroup = first.groupId !== undefined && first.groupId === second.groupId;
          const sameNewProposalCheck =
            first.source === "check" &&
            second.source === "check" &&
            first.checkSpec !== undefined &&
            first.checkSpec === second.checkSpec;
          if (!sameCompetingGroup && !sameNewProposalCheck) continue;

          const msg = `Discriminating check "${checkId}" has overlapping predicted ranges on metric "${first.predicts.metric}" for claims "${first.claimId}" and "${second.claimId}"`;
          if (first.source === "existing") {
            if (second.source === "change" && second.changeEntry) {
              dropChange(second.changeEntry, msg);
            } else if (second.source === "check" && second.checkSpec) {
              dropCheck(second.checkSpec.id, msg);
            }
          } else if (second.source === "existing") {
            if (first.source === "change" && first.changeEntry) {
              dropChange(first.changeEntry, msg);
            } else if (first.source === "check" && first.checkSpec) {
              dropCheck(first.checkSpec.id, msg);
            }
          } else if (first.source === "check" && first.checkSpec) {
            dropCheck(first.checkSpec.id, msg);
          } else if (second.source === "check" && second.checkSpec) {
            dropCheck(second.checkSpec.id, msg);
          } else {
            if (second.changeEntry) dropChange(second.changeEntry, msg);
            if (first.changeEntry) dropChange(first.changeEntry, msg);
          }
          break;
        }
        if (removedAny) break;
      }
      if (removedAny) break;
    }

    if (!removedAny) {
      break;
    }
  }

  // Forward surviving newClaimLinks onto surviving add-claims' proposedEvidence.
  const forwardedByClaimId = new Map<string, ClaimEvidenceLink[]>();
  for (const chk of validChecks) {
    for (const nl of chk.newClaimLinks) {
      const list = forwardedByClaimId.get(nl.claimId) ?? [];
      list.push(nl.link);
      forwardedByClaimId.set(nl.claimId, list);
    }
  }
  validChanges = validChanges.map((ch) => {
    if (ch.kind !== "add-claim") return ch;
    const forwarded = forwardedByClaimId.get(ch.claimId);
    if (!forwarded || forwarded.length === 0) return ch;
    const merged = [...(ch.proposedEvidence ?? [])];
    const seen = new Set(merged.map((l) => l.checkId));
    for (const extra of forwarded) {
      if (!seen.has(extra.checkId)) {
        merged.push(extra);
        seen.add(extra.checkId);
      }
    }
    return { ...ch, proposedEvidence: merged };
  });

  return { validChecks, validChanges, itemErrors };
}

async function preflightValidateProposal(
  projectDir: string,
  stagingDir: string,
  authorizedClaimIds?: ReadonlySet<string>,
): Promise<{
  itemErrors: ProposalItemError[];
  validCheckIds: string[];
  validChangeClaimIds: string[];
}> {
  let proposalPath: string;
  try {
    proposalPath = await resolveNonSymlinkFileInside(stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
  } catch (err) {
    const message = isErrnoWithCode(err, "ENOENT")
      ? `Agent run did not produce ${PROPOSAL_FILE}`
      : err instanceof Error
        ? err.message
        : String(err);
    return {
      itemErrors: [{ itemRef: PROPOSAL_FILE, error: message }],
      validCheckIds: [],
      validChangeClaimIds: [],
    };
  }

  let parsed: unknown;
  try {
    const rawText = await readFile(proposalPath, "utf8");
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      itemErrors: [
        {
          itemRef: PROPOSAL_FILE,
          error: `Invalid JSON in ${PROPOSAL_FILE}: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      validCheckIds: [],
      validChangeClaimIds: [],
    };
  }

  const projectBefore = await readProject(projectDir);
  const { validChecks, validChanges, itemErrors } = await validateProposalDocument(
    projectDir,
    stagingDir,
    projectBefore,
    parsed,
    authorizedClaimIds,
  );
  return {
    itemErrors,
    validCheckIds: validChecks.map((c) => c.id),
    validChangeClaimIds: validChanges.map((c) => c.claimId),
  };
}

async function buildDataUnitForInputs(
  projectDir: string,
  declaredInputs: readonly string[],
  options: {
    unitColumn?: string;
    unitKind?: DataUnitKind;
    studyId?: string;
    cohortIds: readonly string[];
    derivedFromHashes: readonly string[];
  },
): Promise<DataUnit> {
  if (declaredInputs.length === 1 && declaredInputs[0]!.toLowerCase().endsWith(".csv")) {
    const csvFull = await verifySourceRegularFile(projectDir, declaredInputs[0]!, "declaredInputs[0]");
    try {
      return await extractCsvDataUnit(csvFull, {
        ...(options.unitColumn !== undefined ? { unitColumn: options.unitColumn } : {}),
        ...(options.unitKind !== undefined ? { unitKind: options.unitKind } : {}),
        ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
        cohortIds: [...options.cohortIds],
        derivedFromHashes: [...options.derivedFromHashes],
      });
    } catch (err) {
      // Real-world unfiltered CSVs can contain blank cells in a proposed unit column;
      // drop unitIds rather than failing intake so independence remains conservatively unknown.
      if (options.unitColumn !== undefined && err instanceof Error && err.message.includes("blank identifier")) {
        return extractCsvDataUnit(csvFull, {
          ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
          cohortIds: [...options.cohortIds],
          derivedFromHashes: [...options.derivedFromHashes],
        });
      }
      throw err;
    }
  }

  const inputHashes: string[] = [];
  for (const input of declaredInputs) {
    inputHashes.push(await hashSourceFile(projectDir, input));
  }
  return {
    ...(options.unitKind !== undefined ? { unitKind: options.unitKind } : {}),
    ...(options.unitColumn !== undefined ? { unitColumn: options.unitColumn } : {}),
    ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
    unitIds: [],
    inputHashes: Array.from(new Set(inputHashes)).sort(),
    derivedFromHashes: Array.from(new Set(options.derivedFromHashes.map((h) => h.trim()).filter(Boolean))),
    cohortIds: Array.from(new Set(options.cohortIds.map((c) => c.trim()).filter(Boolean))),
    rowFingerprintCounts: {},
  };
}

/**
 * Deterministically validates and ingests a staged agent `proposal.json` from either
 * `options.stagingDir` (disposable workspace outside projectDir) or `work/v2-runs/<runId>/`:
 * - Validates checks and changes item-by-item (including `design` against profiled CSVs and
 *   causal rival rules 1-9), committing all valid items and reporting rejected items rather than
 *   throwing away valid work unless zero valid items survive alongside errors.
 * - Executes each proposed data check in an isolated staging workspace BEFORE committing it to
 *   `checks/<id>/`, `claims.json`, or `project.json`. If a data check fails execution
 *   (`verdict === "failed"`), it is still committed to `project.checks` for inspection, with
 *   ZERO evidence links attached to any claim.
 * - Verifies cited PDF passages via `pdfinfo`/`pdftotext`, downgrading unverified passages to
 *   `"inconclusive"` with `" (unverified passage)"`, and hashes all `declaredInputs`.
 * - Records every proposed claim edit strictly as a pending TrackedChange via `proposeChange`
 *   without ever mutating accepted `project.claims`.
 */
export async function ingestAgentProposal(
  projectDir: string,
  runId: string,
  author: AuthorStamp,
  options: IngestAgentProposalOptions = {},
): Promise<IngestAgentProposalResult> {
  const safeRunId = assertValidId(runId, "runId");
  if (
    options.maxCheckExecutions !== undefined &&
    (!Number.isInteger(options.maxCheckExecutions) || options.maxCheckExecutions < 0)
  ) {
    throw new Error(`maxCheckExecutions must be a non-negative integer (got ${String(options.maxCheckExecutions)})`);
  }

  let stagingDir: string;
  if (options.stagingDir !== undefined) {
    const realStaging = await realpath(options.stagingDir);
    const st = await stat(realStaging);
    if (!st.isDirectory()) {
      throw new Error(`Invalid stagingDir "${options.stagingDir}": not a directory`);
    }
    stagingDir = realStaging;
  } else {
    stagingDir = await resolveSafeProjectPath(projectDir, `${WORK_RUNS_REL_DIR}/${safeRunId}`, "stagingDir");
  }

  let proposalPath: string;
  try {
    proposalPath = await resolveNonSymlinkFileInside(stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      throw new Error(`Agent run "${safeRunId}" did not produce ${PROPOSAL_FILE}`);
    }
    throw err;
  }

  const rawText = await readFile(proposalPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Agent run "${safeRunId}" wrote invalid JSON in ${PROPOSAL_FILE}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const projectBefore = await readProject(projectDir);
  const beforeHashes = await readOnDiskCheckHashes(projectDir, projectBefore);
  const before = evaluateProject(projectBefore, beforeHashes);

  const { validChecks, validChanges, itemErrors } = await validateProposalDocument(
    projectDir,
    stagingDir,
    projectBefore,
    parsed,
    options.authorizedClaimIds,
  );
  const rejectedItems: ProposalItemError[] = [...itemErrors];

  if (validChecks.length === 0 && validChanges.length === 0 && rejectedItems.length > 0) {
    throw new Error(rejectedItems.map((item) => `${item.itemRef}: ${item.error}`).join("; "));
  }

  const now = options.nowIso ?? new Date().toISOString();
  const agentStamp: AuthorStamp = {
    actor: "agent",
    ...(author.agentProgram !== undefined ? { agentProgram: author.agentProgram } : {}),
    ...(author.model !== undefined ? { model: author.model } : {}),
  };

  // Prepare surviving checks and tracked changes per-item before executing anything.
  const preparedDataSpecs: Array<{
    spec: ValidatedDataCheckSpec;
    check: Check;
    script: string;
    params: Record<string, unknown>;
  }> = [];
  const preparedPassageSpecs: Array<{
    spec: ValidatedPassageCheckSpec;
    check: Check;
  }> = [];

  let dryRunProject = projectBefore;
  const droppedDryCheckIds = new Set<string>();
  for (const spec of validChecks) {
    try {
      if (spec.kind === "data") {
        const [scriptText, dataUnit] = await Promise.all([
          readFile(spec.scriptFullPath, "utf8"),
          buildDataUnitForInputs(projectDir, spec.declaredInputs, {
            ...(spec.unitColumn !== undefined ? { unitColumn: spec.unitColumn } : {}),
            ...(spec.unitKind !== undefined ? { unitKind: spec.unitKind } : {}),
            ...(spec.studyId !== undefined ? { studyId: spec.studyId } : {}),
            cohortIds: spec.cohortIds,
            derivedFromHashes: spec.derivedFromHashes,
          }),
        ]);

        const check: Check = {
          id: spec.id,
          kind: "data",
          title: spec.title,
          role: spec.role,
          verdict: "inconclusive",
          summary: spec.summary ?? spec.title,
          ...(spec.refutesClaimOnFailure !== undefined ? { refutesClaimOnFailure: spec.refutesClaimOnFailure } : {}),
          dataUnit,
          declaredInputs: [...spec.declaredInputs],
          scriptPath: `${CHECKS_DIR}/${spec.id}/script.py`,
          paramsPath: `${CHECKS_DIR}/${spec.id}/params.json`,
          outDir: `${CHECKS_DIR}/${spec.id}/out`,
          ...(spec.design !== undefined ? { design: spec.design } : {}),
          authoredBy: agentStamp,
          createdAt: now,
        };

        dryRunProject = appendAgentCheck(dryRunProject, check, spec.links, now);
        preparedDataSpecs.push({ spec, check: dryRunProject.checks[spec.id]!, script: scriptText, params: spec.params });
      } else {
        const inputHashPairs = await Promise.all(
          spec.declaredInputs.map(async (input) => [input, await hashSourceFile(projectDir, input)] as const),
        );
        const sourceHash =
          inputHashPairs.find(([input]) => input === spec.passage.sourceFile)?.[1] ??
          (await hashSourceFile(projectDir, spec.passage.sourceFile));
        const allInputHashes = Array.from(new Set([sourceHash, ...inputHashPairs.map(([, h]) => h)])).sort();

        let verdict = spec.verdict;
        let summary = spec.summary;
        if (spec.passage.sourceFile.toLowerCase().endsWith(".pdf")) {
          const pdfFullPath = await verifySourceRegularFile(
            projectDir,
            spec.passage.sourceFile,
            `passage("${spec.id}").sourceFile`,
          );
          const verification = await verifyPdfPassage(pdfFullPath, spec.passage.page, spec.passage.quote, {
            ...(options.pdfToolsFolder !== undefined ? { pdfToolsFolder: options.pdfToolsFolder } : {}),
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
          });
          if (!verification.verified) {
            verdict = "inconclusive";
            if (!summary.endsWith(" (unverified passage)")) {
              summary = `${summary} (unverified passage)`;
            }
          }
        }

        const dataUnit: DataUnit = {
          ...(spec.unitKind !== undefined ? { unitKind: spec.unitKind } : {}),
          ...(spec.studyId !== undefined ? { studyId: spec.studyId } : {}),
          unitIds: [],
          inputHashes: allInputHashes,
          derivedFromHashes: Array.from(new Set(spec.derivedFromHashes.map((h) => h.trim()).filter(Boolean))),
          cohortIds: Array.from(new Set(spec.cohortIds.map((c) => c.trim()).filter(Boolean))),
          rowFingerprintCounts: {},
        };

        const check: Check = {
          id: spec.id,
          kind: "passage",
          title: spec.title,
          role: spec.role,
          verdict,
          summary,
          ...(spec.refutesClaimOnFailure !== undefined ? { refutesClaimOnFailure: spec.refutesClaimOnFailure } : {}),
          dataUnit,
          declaredInputs: [...spec.declaredInputs],
          passage: {
            sourceFile: spec.passage.sourceFile,
            sourceHash,
            page: spec.passage.page,
            ...(spec.passage.figureOrTable !== undefined ? { figureOrTable: spec.passage.figureOrTable } : {}),
            quote: spec.passage.quote,
          },
          authoredBy: agentStamp,
          createdAt: now,
        };

        dryRunProject = appendAgentCheck(dryRunProject, check, spec.links, now);
        preparedPassageSpecs.push({ spec, check: dryRunProject.checks[spec.id]! });
      }
    } catch (err) {
      if (err instanceof CheckAbortedError) {
        throw err;
      }
      droppedDryCheckIds.add(spec.id);
      rejectedItems.push({
        itemRef: `check:${spec.id}`,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const preparedChanges: ProposedChangeEntry[] = [];
  const dryExistingChangeIds = new Set(dryRunProject.trackedChanges.map((c) => c.id));
  for (let i = 0; i < validChanges.length; i += 1) {
    const entry = validChanges[i]!;
    try {
      if (
        entry.proposedEvidence &&
        entry.proposedEvidence.some((ev) => droppedDryCheckIds.has(ev.checkId))
      ) {
        throw new Error(`Claim "${entry.claimId}" references a check that failed preparation`);
      }
      const changeId = entry.id ?? makeUniqueChangeId(safeRunId, i, dryExistingChangeIds);
      dryRunProject = proposeChange(
        dryRunProject,
        buildProposeChangeInput(changeId, entry, agentStamp),
        "agent",
        now,
      );
      dryExistingChangeIds.add(changeId);
      preparedChanges.push(entry);
    } catch (err) {
      rejectedItems.push({
        itemRef: `change:${entry.claimId}`,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (
    preparedDataSpecs.length === 0 &&
    preparedPassageSpecs.length === 0 &&
    preparedChanges.length === 0 &&
    rejectedItems.length > 0
  ) {
    throw new Error(rejectedItems.map((item) => `${item.itemRef}: ${item.error}`).join("; "));
  }

  let resolvedEnv: V2ResolvedPythonEnv | undefined;
  if (preparedDataSpecs.length > 0 && options.pythonCommand === undefined && options.resolvePythonEnv !== undefined) {
    resolvedEnv = await options.resolvePythonEnv(options.signal);
  }
  const effectivePythonCommand = options.pythonCommand ?? resolvedEnv?.pythonPath;
  const effectiveTimeoutMs = options.timeoutMs ?? DEFAULT_AGENT_CHECK_TIMEOUT_MS;

  const addedCheckIds: string[] = [];
  const addedChangeIds: string[] = [];
  const failedCheckIds = new Set<string>();
  let executedCheckCount = 0;
  let after: EvaluatedProject | undefined;

  // Execute each proposed data check BEFORE committing it to disk/project.json so sandbox
  // failures or aborts never leave unstarted checks or partial evidence links behind.
  for (const item of preparedDataSpecs) {
    if (options.maxCheckExecutions !== undefined && executedCheckCount >= options.maxCheckExecutions) {
      break;
    }
    if (options.signal?.aborted || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) {
      throw new CheckAbortedError("Agent proposal ingestion aborted before next data check", {
        executedCheckCount,
        addedCheckIds: [...addedCheckIds],
      });
    }

    const execOptions: RunSandboxedDataCheckOptions = {
      ...(effectivePythonCommand !== undefined ? { pythonCommand: effectivePythonCommand } : {}),
      timeoutMs: effectiveTimeoutMs,
      ...(options.sandboxMode !== undefined ? { sandboxMode: options.sandboxMode } : {}),
      ...(options.pythonsFolder !== undefined ? { pythonsFolder: options.pythonsFolder } : {}),
      ...(options.uvPath !== undefined ? { uvPath: options.uvPath } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.bwrapPath !== undefined ? { bwrapPath: options.bwrapPath } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options.requireFigure !== undefined ? { requireFigure: options.requireFigure } : {}),
      ...(resolvedEnv?.envLockHash !== undefined ? { envLockHash: resolvedEnv.envLockHash } : {}),
      ...(resolvedEnv?.mplCacheDir !== undefined ? { mplCacheDir: resolvedEnv.mplCacheDir } : {}),
    };

    let execResult;
    try {
      execResult = await executeSandboxedStagedDataCheck(
        projectDir,
        item.check,
        { script: item.script, params: item.params },
        execOptions,
      );
    } catch (err) {
      if (err instanceof CheckAbortedError) {
        throw new CheckAbortedError(err.message, {
          executedCheckCount,
          addedCheckIds: [...addedCheckIds],
        });
      }
      throw err;
    }

    const isFailed = execResult.updatedCheck.verdict === "failed";
    if (isFailed) {
      failedCheckIds.add(item.spec.id);
    }
    const linksToAttach = isFailed ? [] : item.spec.links;

    after = await withProjectLock(projectDir, async () => {
      if (options.signal?.aborted) {
        throw new CheckAbortedError("Agent proposal ingestion aborted before committing data check", {
          executedCheckCount,
          addedCheckIds: [...addedCheckIds],
        });
      }
      const latestProject = await readProject(projectDir);
      const nextProject = appendAgentCheck(latestProject, execResult.updatedCheck, linksToAttach, now);
      const committedCheck = nextProject.checks[item.spec.id]!;
      const checkDirFull = await resolveSafeProjectPath(projectDir, `${CHECKS_DIR}/${item.spec.id}`, `checkDir(${item.spec.id})`);
      const outFull = await resolveSafeProjectPath(
        projectDir,
        committedCheck.outDir ?? `${CHECKS_DIR}/${item.spec.id}/out`,
        `outDir(${item.spec.id})`,
      );
      let createdCheckDir = false;
      try {
        await writeCheckFiles(projectDir, committedCheck, {
          script: execResult.scriptText,
          params: item.params,
        });
        createdCheckDir = true;
        await publishStagedOutputDir(outFull, execResult.outputFiles);
        await writeProject(projectDir, nextProject);
        return await regenerateDraftMarkdown(projectDir, nextProject, now);
      } catch (err) {
        if (createdCheckDir) {
          await rm(checkDirFull, { recursive: true, force: true }).catch(() => {});
        }
        throw err;
      }
    });

    executedCheckCount += 1;
    addedCheckIds.push(item.spec.id);
  }

  // Commit passage checks and tracked changes atomically under the project lock.
  if (preparedPassageSpecs.length > 0 || preparedChanges.length > 0) {
    if (options.signal?.aborted) {
      throw new CheckAbortedError("Agent proposal ingestion aborted before committing passages/changes", {
        executedCheckCount,
        addedCheckIds: [...addedCheckIds],
      });
    }
    after = await withProjectLock(projectDir, async () => {
      let nextProject = await readProject(projectDir);
      for (const item of preparedPassageSpecs) {
        nextProject = appendAgentCheck(nextProject, item.check, item.spec.links, now);
        addedCheckIds.push(item.spec.id);
      }
      const existingChangeIds = new Set(nextProject.trackedChanges.map((c) => c.id));
      for (let i = 0; i < preparedChanges.length; i += 1) {
        const entry = preparedChanges[i]!;
        const changeId = entry.id ?? makeUniqueChangeId(safeRunId, i, existingChangeIds);
        existingChangeIds.add(changeId);
        const input = buildProposeChangeInput(changeId, entry, agentStamp, failedCheckIds);
        nextProject = proposeChange(nextProject, input, "agent", now);
        addedChangeIds.push(changeId);
      }
      await writeProject(projectDir, nextProject);
      return await regenerateDraftMarkdown(projectDir, nextProject, now);
    });
  }

  if (after === undefined) {
    const latestProject = await readProject(projectDir);
    after = await regenerateDraftMarkdown(projectDir, latestProject, now);
  }

  const diff = computeBriefingDiff(before, after);
  return {
    before,
    after,
    diff,
    addedCheckIds,
    addedChangeIds,
    executedCheckCount,
    rejectedItems,
  };
}

function normalizeSourceCsvParam(rawPath: unknown, fallbackSourceFile: string | undefined, label: string): {
  sourceRel: string;
  paramValue: string;
} {
  let raw: string;
  if (typeof rawPath === "string" && rawPath.trim().length > 0) {
    raw = rawPath.trim();
  } else if (fallbackSourceFile !== undefined) {
    raw = fallbackSourceFile.trim();
  } else {
    throw new Error(`${label} requires a source CSV filename`);
  }
  const stripped = raw.startsWith(`${SOURCES_DIR}/`) ? raw.slice(SOURCES_DIR.length + 1) : raw;
  const safeRel = assertSafeRelativePath(stripped, label);
  return {
    sourceRel: safeRel,
    paramValue: `${SOURCES_DIR}/${safeRel}`,
  };
}

function buildValidatedDeterministicBreakItParams(
  kind: V2DeterministicBreakItKind,
  rawParams: Record<string, unknown>,
  sourceFile?: string,
): { params: Record<string, unknown>; declaredInputs: string[]; title: string } {
  const primaryCsv = normalizeSourceCsvParam(rawParams.input_csv, sourceFile, "input_csv");
  const declaredInputs: string[] = [primaryCsv.sourceRel];
  const merged: Record<string, unknown> = { ...rawParams, input_csv: primaryCsv.paramValue };

  switch (kind) {
    case "leave-one-group-out": {
      const built = buildLeaveOneGroupOutParams(merged as unknown as LeaveOneGroupOutParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Leave-one-group-out (${built.group_column})`,
      };
    }
    case "cutoff-sweep": {
      const built = buildCutoffSweepParams(merged as unknown as CutoffSweepParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Cutoff sweep (${built.threshold_column})`,
      };
    }
    case "duplicate-rows": {
      const built = buildDuplicateRowsParams(merged as unknown as DuplicateRowsParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Duplicate rows check (${built.id_column})`,
      };
    }
    case "label-permutation": {
      const built = buildLabelPermutationParams(merged as unknown as LabelPermutationParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Label permutation (${built.n_permutations ?? 1000} perms)`,
      };
    }
    case "negative-control": {
      if (merged.control_csv !== undefined) {
        const controlCsv = normalizeSourceCsvParam(merged.control_csv, undefined, "control_csv");
        merged.control_csv = controlCsv.paramValue;
        if (!declaredInputs.includes(controlCsv.sourceRel)) {
          declaredInputs.push(controlCsv.sourceRel);
        }
      }
      const built = buildNegativeControlParams(merged as unknown as NegativeControlParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Negative control (${built.control_label})`,
      };
    }
    case "subgroup-reversal": {
      const built = buildSubgroupReversalParams(merged as unknown as SubgroupReversalParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Subgroup reversal (${built.stratum_column})`,
      };
    }
  }
}

/**
 * Generates one of the 6 deterministic Break-It Python scripts, attaches it append-only to
 * `claimId`, executes it inside the sandbox via `runSandboxedDataCheck`, and returns the
 * before/after evaluation and briefing diff.
 */
export async function runDeterministicBreakIt(
  projectDir: string,
  claimId: string,
  request: V2BreakItRequest,
  options: DeterministicBreakItOptions = {},
): Promise<DeterministicBreakItResult> {
  const safeClaimId = assertValidId(claimId, "claimId");
  const kind = request.deterministicKind;
  if (typeof kind !== "string" || !VALID_DETERMINISTIC_BREAK_IT_KINDS.has(kind)) {
    throw new Error(`Invalid deterministicKind "${String(kind)}"`);
  }
  const rawParams = request.params ?? {};
  if (!isPlainObject(rawParams)) {
    throw new Error("Break-It params must be a plain object");
  }

  const projectBefore = await readProject(projectDir);
  const targetClaim = projectBefore.claims.find((c) => c.id === safeClaimId);
  if (!targetClaim) {
    throw new Error(`Claim "${safeClaimId}" not found in project "${projectBefore.id}"`);
  }
  if (targetClaim.retiredAt !== undefined) {
    throw new Error(`Cannot run Break-It on retired claim "${safeClaimId}"`);
  }

  const { params, declaredInputs, title } = buildValidatedDeterministicBreakItParams(
    kind,
    rawParams,
    request.sourceFile,
  );
  for (const input of declaredInputs) {
    await verifySourceRegularFile(projectDir, input, "Break-It input CSV");
  }

  const beforeHashes = await readOnDiskCheckHashes(projectDir, projectBefore);
  const before = evaluateProject(projectBefore, beforeHashes);

  let checkId = generateValidId(`breakit-${kind}`);
  while (Object.hasOwn(projectBefore.checks, checkId)) {
    checkId = generateValidId(`breakit-${kind}`);
  }

  const scriptText = createBreakItScript(kind);
  const dataUnit = await buildDataUnitForInputs(projectDir, declaredInputs, {
    cohortIds: [],
    derivedFromHashes: [],
  });
  const now = options.nowIso ?? new Date().toISOString();
  const actor: ActorKind = options.actor ?? "scientist";

  const check: Check = {
    id: checkId,
    kind: "data",
    title,
    role: "break-it",
    verdict: "inconclusive",
    summary: `Deterministic Break-It check: ${title}`,
    dataUnit,
    declaredInputs,
    scriptPath: `${CHECKS_DIR}/${checkId}/script.py`,
    paramsPath: `${CHECKS_DIR}/${checkId}/params.json`,
    outDir: `${CHECKS_DIR}/${checkId}/out`,
    authoredBy: { actor },
    createdAt: now,
  };
  validateCheck(check);

  let resolvedEnv: V2ResolvedPythonEnv | undefined;
  if (options.pythonCommand === undefined && options.resolvePythonEnv !== undefined) {
    resolvedEnv = await options.resolvePythonEnv(options.signal);
  }
  const effectivePythonCommand = options.pythonCommand ?? resolvedEnv?.pythonPath;
  const execOptions: RunSandboxedDataCheckOptions = {
    ...(effectivePythonCommand !== undefined ? { pythonCommand: effectivePythonCommand } : {}),
    timeoutMs: options.timeoutMs ?? DEFAULT_DETERMINISTIC_BREAK_IT_TIMEOUT_MS,
    ...(options.sandboxMode !== undefined ? { sandboxMode: options.sandboxMode } : {}),
    ...(options.pythonsFolder !== undefined ? { pythonsFolder: options.pythonsFolder } : {}),
    ...(options.uvPath !== undefined ? { uvPath: options.uvPath } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.bwrapPath !== undefined ? { bwrapPath: options.bwrapPath } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.commandWrapper !== undefined ? { commandWrapper: options.commandWrapper } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
    ...(resolvedEnv?.envLockHash !== undefined ? { envLockHash: resolvedEnv.envLockHash } : {}),
    ...(resolvedEnv?.mplCacheDir !== undefined ? { mplCacheDir: resolvedEnv.mplCacheDir } : {}),
  };

  // Execute staged check BEFORE writing checks/<id>/ or project.json so sandbox errors never leave unstarted checks.
  const execResult = await executeSandboxedStagedDataCheck(
    projectDir,
    check,
    { script: scriptText, params },
    execOptions,
  );

  const { evaluated: after, check: committedCheck } = await withProjectLock(projectDir, async () => {
    const latestProject = await readProject(projectDir);
    const latestClaim = latestProject.claims.find((c) => c.id === safeClaimId);
    if (!latestClaim) {
      throw new Error(`Claim "${safeClaimId}" not found in project "${latestProject.id}"`);
    }
    if (latestClaim.retiredAt !== undefined) {
      throw new Error(`Cannot run Break-It on retired claim "${safeClaimId}"`);
    }
    let nextProject: DraftProject;
    if (actor === "agent") {
      nextProject = appendAgentCheck(
        latestProject,
        execResult.updatedCheck,
        [{ claimId: safeClaimId, role: "break-it" }],
        now,
      );
    } else {
      nextProject = {
        ...latestProject,
        checks: {
          ...latestProject.checks,
          [checkId]: execResult.updatedCheck,
        },
        claims: latestProject.claims.map((c) =>
          c.id === safeClaimId
            ? {
                ...c,
                evidence: [...c.evidence, { checkId, role: "break-it" as const }],
                updatedAt: now,
              }
            : c,
        ),
        updatedAt: now,
      };
    }

    const finalCheck = nextProject.checks[checkId]!;
    const checkDirFull = await resolveSafeProjectPath(projectDir, `${CHECKS_DIR}/${checkId}`, `checkDir(${checkId})`);
    const outFull = await resolveSafeProjectPath(
      projectDir,
      finalCheck.outDir ?? `${CHECKS_DIR}/${checkId}/out`,
      `outDir(${checkId})`,
    );
    let createdCheckDir = false;
    try {
      await writeCheckFiles(projectDir, finalCheck, { script: execResult.scriptText, params });
      createdCheckDir = true;
      await publishStagedOutputDir(outFull, execResult.outputFiles);
      await writeProject(projectDir, nextProject);
      const evaluated = await regenerateDraftMarkdown(projectDir, nextProject, now);
      return { evaluated, check: finalCheck };
    } catch (err) {
      if (createdCheckDir) {
        await rm(checkDirFull, { recursive: true, force: true }).catch(() => {});
      }
      throw err;
    }
  });

  const diff = computeBriefingDiff(before, after);
  return {
    before,
    after,
    diff,
    check: committedCheck,
  };
}

export class V2AgentRunner extends EventEmitter {
  private readonly agentPrograms: readonly AgentProgram[];
  private readonly packageCacheFolder: string;
  private readonly pythonsFolder: string;
  private readonly uvPath: string;
  private readonly pdfToolsFolder: string | undefined;
  private readonly pythonCommand: string | undefined;
  private readonly resolvePythonEnv: V2PythonEnvResolver | undefined;
  private readonly requireFigure: boolean;
  private readonly sandboxMode: V2SandboxMode;
  private readonly activeRuns = new Map<string, Map<string, TrackedActiveRun>>();
  private isClosed = false;

  constructor(options: V2AgentRunnerOptions) {
    super();
    this.agentPrograms = [...options.agentPrograms];
    this.packageCacheFolder = options.packageCacheFolder;
    this.pythonsFolder = options.pythonsFolder;
    this.uvPath = options.uvPath;
    this.pdfToolsFolder = options.pdfToolsFolder;
    this.pythonCommand = options.pythonCommand;
    this.resolvePythonEnv = options.resolvePythonEnv;
    this.requireFigure = options.requireFigure ?? false;
    this.sandboxMode = options.sandboxMode ?? "os";
  }

  listAgentPrograms(): readonly AgentProgram[] {
    return this.agentPrograms;
  }

  resolveProgramChoice(requested?: AgentProgramChoice): { program: AgentProgram; choice: AgentProgramChoice } {
    if (this.agentPrograms.length === 0) {
      throw new Error("No agent programs are configured for V2AgentRunner");
    }
    if (requested) {
      const match = this.agentPrograms.find(
        (program) => program.name.toLowerCase() === requested.agentProgram.trim().toLowerCase(),
      );
      if (!match) {
        throw new Error(`Configured agent program "${requested.agentProgram}" was not found`);
      }
      const model = requested.model.trim() || match.defaultChoice.model;
      const effort = requested.effort ?? match.defaultChoice.effort;
      return {
        program: match,
        choice: {
          agentProgram: match.name,
          model,
          ...(effort !== undefined ? { effort } : {}),
        },
      };
    }

    const fallback = this.agentPrograms[0]!;
    return {
      program: fallback,
      choice: {
        agentProgram: fallback.name,
        model: fallback.defaultChoice.model,
        ...(fallback.defaultChoice.effort !== undefined ? { effort: fallback.defaultChoice.effort } : {}),
      },
    };
  }

  resolveBreakItChoice(
    claimAuthor: AuthorStamp,
    requestedChoice?: AgentProgramChoice,
    options?: StartBreakItRunOptions,
  ): { program: AgentProgram; choice: AgentProgramChoice; note: string; isCrossProvider: boolean } {
    const useCrossProvider = options?.crossProvider ?? (requestedChoice === undefined);
    if (!useCrossProvider && requestedChoice !== undefined) {
      const resolved = this.resolveProgramChoice(requestedChoice);
      const sameProvider =
        claimAuthor.agentProgram !== undefined &&
        claimAuthor.agentProgram.trim().toLowerCase() === resolved.program.name.toLowerCase();
      return {
        ...resolved,
        isCrossProvider: !sameProvider,
        note: sameProvider
          ? `Explicitly selected ${resolved.program.name} (same provider as claim author).`
          : `Explicitly selected ${resolved.program.name} for adversarial review.`,
      };
    }

    const availableNames = this.agentPrograms.map((p) => p.name);
    const selection = selectAdversarialProvider(claimAuthor, availableNames);
    const matchedProgram = this.agentPrograms.find(
      (p) => p.name.toLowerCase() === selection.agentProgram.toLowerCase(),
    );
    if (!matchedProgram) {
      throw new Error(`Selected adversarial provider "${selection.agentProgram}" was not found`);
    }

    const preserveRequestedModel =
      requestedChoice !== undefined &&
      requestedChoice.agentProgram.trim().toLowerCase() === matchedProgram.name.toLowerCase();

    const model = preserveRequestedModel
      ? requestedChoice.model.trim() || matchedProgram.defaultChoice.model
      : matchedProgram.defaultChoice.model;
    const effort = preserveRequestedModel
      ? (requestedChoice.effort ?? matchedProgram.defaultChoice.effort)
      : matchedProgram.defaultChoice.effort;

    return {
      program: matchedProgram,
      choice: {
        agentProgram: matchedProgram.name,
        model,
        ...(effort !== undefined ? { effort } : {}),
      },
      note: selection.note,
      isCrossProvider: selection.isCrossProvider,
    };
  }

  async startIntakeRun(
    projectId: string,
    projectDir: string,
    requestedChoice?: AgentProgramChoice,
    options?: V2RunControlOptions,
  ): Promise<V2LaunchedRun> {
    const project = await readProject(projectDir);
    const [sources, { profiles: csvProfiles }] = await Promise.all([
      inspectSourcesQuick(projectDir),
      profileProjectCsvSources(projectDir),
    ]);
    const sourceNames = sources.map((s) => s.name);
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const { program, choice } = this.resolveProgramChoice(requestedChoice);
    const basePrompt = createIntakePrompt(project.question, project.scopeNotes, sourceNames, {
      csvProfiles,
      guidance,
      rejectedNotes,
    });

    return this.launchRun({
      projectId,
      projectDir,
      kind: "intake",
      label: "Initial source intake",
      program,
      choice,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(options?.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
      buildPrompt: (stagingRelDir) =>
        buildStagingProtocolInstructions(
          stagingRelDir,
          basePrompt,
          sources.length > 0 ? `Source summaries (JSON):\n${JSON.stringify(sources, null, 2)}` : undefined,
          {
            ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
            requireFigure: this.requireFigure,
          },
        ),
    });
  }

  async startAskRun(
    projectId: string,
    projectDir: string,
    prompt: string,
    options: StartAskRunOptions = {},
  ): Promise<V2LaunchedRun> {
    const trimmedPrompt = assertNonEmptyString(prompt, "prompt");
    const kind: "ask" | "literature" = options.kind ?? "ask";
    const project = await readProject(projectDir);
    const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
    const evaluated = evaluateProject(project, onDiskHashes);
    const [sources, { profiles: csvProfiles }] = await Promise.all([
      inspectSourcesQuick(projectDir),
      profileProjectCsvSources(projectDir),
    ]);
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const { program, choice } = this.resolveProgramChoice(options.choice);

    let targetClaimContext: Record<string, unknown> | undefined;
    if (options.claimId !== undefined) {
      const safeClaimId = assertValidId(options.claimId, "claimId");
      const found = evaluated.claims.find((c) => c.claim.id === safeClaimId);
      if (!found) {
        throw new Error(`Claim "${safeClaimId}" not found in project "${project.id}"`);
      }
      if (found.claim.retiredAt !== undefined) {
        throw new Error(`Cannot target retired claim "${safeClaimId}"`);
      }
      targetClaimContext = {
        id: found.claim.id,
        text: found.renderedText,
        primaryStatus: found.primaryStatus,
        predicates: found.predicates,
        isCompeting: found.isCompeting,
        hasUnknownIndependence: found.hasUnknownIndependence,
        evidence: found.claim.evidence,
      };
    }

    const contextPayload: Record<string, unknown> = {
      question: project.question,
      scopeNotes: project.scopeNotes,
      sources: sources.map((s) => ({
        name: s.name,
        kind: s.kind,
        summary: s.summary,
        ...(s.columns !== undefined ? { columns: s.columns } : {}),
      })),
      existingClaimIds: project.claims.map((c) => c.id),
      existingCheckIds: Object.keys(project.checks),
      ...(targetClaimContext !== undefined ? { targetClaim: targetClaimContext } : {}),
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

    const taskPrompt = [
      kind === "literature"
        ? "You are conducting a focused literature and provenance check for this research project."
        : "You are answering a scientist's research request by adding reproducible evidence checks or tracked claim proposals.",
      "",
      "Scientist request:",
      trimmedPrompt,
      "",
      "Project context (JSON):",
      JSON.stringify(contextPayload, null, 2),
    ].join("\n");

    return this.launchRun({
      projectId,
      projectDir,
      kind,
      label: kind === "literature" ? "Literature check" : trimmedPrompt.slice(0, 80),
      ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
      program,
      choice,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(options.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
      buildPrompt: (stagingRelDir) =>
        buildStagingProtocolInstructions(stagingRelDir, taskPrompt, undefined, {
          ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
          requireFigure: this.requireFigure,
        }),
    });
  }

  async startLiteratureRun(
    projectId: string,
    projectDir: string,
    options: StartLiteratureRunOptions = {},
  ): Promise<V2LaunchedRun> {
    const defaultPrompt =
      options.claimId !== undefined
        ? `Inspect all available literature and source documents for independent corroboration, contradicting passages, or cohort/provenance overlap affecting claim "${options.claimId}". Add cited passage checks or provenance checks targeting "${options.claimId}".`
        : "Inspect all available literature and source documents to identify independent corroboration, contradictions, and dataset provenance across project claims. Add cited passage checks or provenance checks.";

    return this.startAskRun(projectId, projectDir, options.prompt ?? defaultPrompt, {
      ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
      kind: "literature",
      ...(options.choice !== undefined ? { choice: options.choice } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(options.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
    });
  }

  async startBreakItRun(
    projectId: string,
    projectDir: string,
    claimId: string,
    requestedChoice?: AgentProgramChoice,
    options?: StartBreakItRunOptions,
  ): Promise<V2LaunchedRun> {
    const safeClaimId = assertValidId(claimId, "claimId");
    const project = await readProject(projectDir);
    const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
    const evaluated = evaluateProject(project, onDiskHashes);
    const target = evaluated.claims.find((c) => c.claim.id === safeClaimId);
    if (!target) {
      throw new Error(`Claim "${safeClaimId}" not found in project "${project.id}"`);
    }
    if (target.claim.retiredAt !== undefined) {
      throw new Error(`Cannot run Break-It on retired claim "${safeClaimId}"`);
    }

    const { profiles: csvProfiles } = await profileProjectCsvSources(projectDir);
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const resolved = this.resolveBreakItChoice(target.claim.authoredBy, requestedChoice, options);
    const basePrompt = createBreakItPrompt(target, Object.values(project.checks), resolved.note, {
      csvProfiles,
      guidance,
      rejectedNotes,
    });

    return this.launchRun({
      projectId,
      projectDir,
      kind: "break-it",
      label: `Break-It: ${safeClaimId}`,
      claimId: safeClaimId,
      program: resolved.program,
      choice: resolved.choice,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(options?.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
      buildPrompt: (stagingRelDir) =>
        buildStagingProtocolInstructions(stagingRelDir, basePrompt, undefined, {
          ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
          requireFigure: this.requireFigure,
        }),
    });
  }

  async startRivalsRun(
    projectId: string,
    projectDir: string,
    claimId: string,
    requestedChoice?: AgentProgramChoice,
    options?: V2RunControlOptions,
  ): Promise<V2LaunchedRun> {
    const safeClaimId = assertValidId(claimId, "claimId");
    const project = await readProject(projectDir);
    const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
    const evaluated = evaluateProject(project, onDiskHashes);
    const target = evaluated.claims.find((c) => c.claim.id === safeClaimId);
    if (!target) {
      throw new Error(`Claim "${safeClaimId}" not found in project "${project.id}"`);
    }
    if (target.claim.retiredAt !== undefined) {
      throw new Error(`Cannot generate rival explanations for retired claim "${safeClaimId}"`);
    }
    if (target.claim.explainsClaimId !== undefined) {
      throw new Error(
        `Cannot generate rival explanations for claim "${safeClaimId}" because it already explains "${target.claim.explainsClaimId}"`,
      );
    }

    const { profiles: csvProfiles } = await profileProjectCsvSources(projectDir);
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const { program, choice } = this.resolveProgramChoice(requestedChoice);
    const basePrompt = createRivalsPrompt(target, project, csvProfiles, guidance, rejectedNotes);

    return this.launchRun({
      projectId,
      projectDir,
      kind: "rivals",
      label: `Rivals: ${safeClaimId}`,
      claimId: safeClaimId,
      program,
      choice,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(options?.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
      buildPrompt: (stagingRelDir) =>
        buildStagingProtocolInstructions(stagingRelDir, basePrompt, undefined, {
          ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
          requireFigure: this.requireFigure,
        }),
    });
  }

  async runDeterministicBreakIt(
    projectDir: string,
    claimId: string,
    request: V2BreakItRequest,
    options: DeterministicBreakItOptions = {},
  ): Promise<DeterministicBreakItResult> {
    return runDeterministicBreakIt(projectDir, claimId, request, {
      pythonsFolder: this.pythonsFolder,
      uvPath: this.uvPath,
      sandboxMode: this.sandboxMode,
      ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
      ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
      ...options,
    });
  }

  async inspectSourcesQuick(projectDir: string): Promise<V2SourceInfo[]> {
    return inspectSourcesQuick(projectDir);
  }

  listActiveRuns(projectId?: string): V2ActiveRunReport[] {
    if (projectId !== undefined) {
      const runs = this.activeRuns.get(projectId);
      if (!runs) return [];
      return Array.from(runs.values()).map((r) => ({ ...r.report }));
    }
    const all: V2ActiveRunReport[] = [];
    for (const runs of this.activeRuns.values()) {
      for (const run of runs.values()) {
        all.push({ ...run.report });
      }
    }
    return all;
  }

  async stopRun(projectId: string, runId: string): Promise<void> {
    const run = this.activeRuns.get(projectId)?.get(runId);
    if (!run) return;
    await run.stop();
  }

  async stopProjectRuns(projectId: string): Promise<void> {
    const runs = this.activeRuns.get(projectId);
    if (!runs || runs.size === 0) return;
    await Promise.allSettled(Array.from(runs.values()).map((r) => r.stop()));
  }

  clearProject(projectId: string): void {
    this.activeRuns.delete(projectId);
  }

  async close(): Promise<void> {
    this.isClosed = true;
    const allStops: Promise<void>[] = [];
    for (const runs of this.activeRuns.values()) {
      for (const run of runs.values()) {
        allStops.push(run.stop());
      }
    }
    if (allStops.length === 0) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(allStops),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_STOP_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.activeRuns.clear();
    }
  }

  private async launchRun(params: {
    projectId: string;
    projectDir: string;
    kind: V2RunKind;
    label: string;
    claimId?: string;
    program: AgentProgram;
    choice: AgentProgramChoice;
    signal?: AbortSignal;
    deadlineMs?: number;
    authorizedClaimIds?: ReadonlySet<string>;
    maxCheckExecutions?: number;
    buildPrompt: (stagingRelDir: string) => string;
  }): Promise<V2LaunchedRun> {
    if (this.isClosed) {
      throw new Error("V2AgentRunner is closed and cannot launch new runs");
    }
    if (params.signal?.aborted) {
      throw new CheckAbortedError("Agent run aborted before launch");
    }
    if (params.deadlineMs !== undefined && Date.now() >= params.deadlineMs) {
      throw new CheckAbortedError("Agent run deadline reached before launch");
    }

    const runId = generateValidId(params.kind);
    const stagingRelDir = `${WORK_RUNS_REL_DIR}/${runId}`;

    // Create a disposable workspace OUTSIDE projectDir so the agent has zero write access to canonical project files.
    const disposableWorkDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-agent-")));
    const disposableStagingDir = path.join(disposableWorkDir, WORK_RUNS_REL_DIR, runId);
    const runLogFile = path.join(disposableStagingDir, RUN_LOG_FILE);

    let currentAgentRun: AgentRun;
    const runAbortController = new AbortController();

    const startedAt = new Date().toISOString();
    const report: V2ActiveRunReport = {
      id: runId,
      kind: params.kind,
      label: params.label,
      agentProgram: params.choice.agentProgram,
      model: params.choice.model,
      ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
      startedAt,
      progress: "Starting agent run",
    };

    const initVerifiedLogFile = async (logFilePath: string): Promise<void> => {
      const logHandle = await open(logFilePath, "wx", 0o600);
      try {
        const logStats = await logHandle.stat();
        const realStagingDir = await realpath(disposableStagingDir);
        const realLogPath = await realpath(logFilePath);
        registerVerifiedRunLog(logFilePath, {
          realPath: realLogPath,
          realDir: realStagingDir,
          dev: logStats.dev,
          ino: logStats.ino,
        });
      } finally {
        await logHandle.close();
      }
    };

    let originalInstruction = "";
    try {
      await populateDisposableWorkspace(params.projectDir, disposableWorkDir);
      await mkdir(path.join(disposableStagingDir, SCRIPTS_SUBDIR), { recursive: true });
      await mkdir(this.packageCacheFolder, { recursive: true });
      await mkdir(this.pythonsFolder, { recursive: true });
      await initVerifiedLogFile(runLogFile);

      if (params.signal?.aborted || (params.deadlineMs !== undefined && Date.now() >= params.deadlineMs)) {
        throw new CheckAbortedError("Agent run aborted during workspace setup");
      }

      originalInstruction = params.buildPrompt(stagingRelDir);
      const request: RunRequest = {
        boardFolder: disposableWorkDir,
        instruction: originalInstruction,
        model: params.choice.model,
        ...(params.choice.effort !== undefined ? { effort: params.choice.effort } : {}),
        runLogFile,
        packageCacheFolder: this.packageCacheFolder,
        pythonsFolder: this.pythonsFolder,
        uvPath: this.uvPath,
        ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
        extraWritableFolders: [disposableStagingDir],
      };

      currentAgentRun = params.program.startRun(request, (message: string) => {
        const trimmed = message.trim();
        if (trimmed.length === 0) return;
        report.progress = trimmed;
        this.emit("changed", params.projectId);
      });
    } catch (err) {
      await rm(disposableWorkDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    let tracked!: TrackedActiveRun;

    const onExternalAbort = () => {
      tracked.stopped = true;
      if (!runAbortController.signal.aborted) {
        runAbortController.abort(params.signal?.reason ?? "aborted");
      }
      void currentAgentRun.stop().catch(() => {});
    };
    if (params.signal) {
      if (params.signal.aborted) {
        onExternalAbort();
      } else {
        params.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const author: AuthorStamp = {
      actor: "agent",
      agentProgram: params.choice.agentProgram,
      model: params.choice.model,
    };

    const done: Promise<V2RunOutcome> = (async (): Promise<V2RunOutcome> => {
      let runError: string | undefined;
      let cutShort = false;
      try {
        await currentAgentRun.done;
      } catch (err) {
        if (err instanceof RunCutShort) {
          cutShort = true;
          runError = err.message;
        } else {
          runError = err instanceof Error ? err.message : String(err);
        }
      }

      if (tracked.stopped || runAbortController.signal.aborted) {
        return {
          runId,
          kind: params.kind,
          agentProgram: params.choice.agentProgram,
          model: params.choice.model,
          ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
          stopped: true,
          executedCheckCount: 0,
        };
      }

      if (runError !== undefined && !cutShort) {
        return {
          runId,
          kind: params.kind,
          agentProgram: params.choice.agentProgram,
          model: params.choice.model,
          ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
          stopped: false,
          executedCheckCount: 0,
          error: runError,
        };
      }

      // One automatic repair turn when proposal.json is missing/invalid JSON or any item fails validation.
      if (!cutShort) {
        try {
          const preflight = await preflightValidateProposal(
            params.projectDir,
            disposableStagingDir,
            params.authorizedClaimIds,
          );
          const turn1ValidCount = preflight.validCheckIds.length + preflight.validChangeClaimIds.length;
          const withinDeadline = params.deadlineMs === undefined || Date.now() < params.deadlineMs;
          if (
            preflight.itemErrors.length > 0 &&
            !tracked.stopped &&
            !runAbortController.signal.aborted &&
            withinDeadline
          ) {
            // Snapshot ONLY valid turn-1 proposal.json and scripts referenced by valid turn-1 checks
            // (never following symlinks, and restoring with rm + exclusive create "wx" so a misbehaving
            // repair turn cannot plant symlinks to write outside disposableStagingDir).
            const proposalPath = path.join(disposableStagingDir, PROPOSAL_FILE);
            const scriptsPath = path.join(disposableStagingDir, SCRIPTS_SUBDIR);
            const proposalInfo = await lstat(proposalPath).catch(() => undefined);
            const turn1ProposalText =
              proposalInfo && !proposalInfo.isSymbolicLink() && proposalInfo.isFile()
                ? await readFile(proposalPath, "utf8").catch(() => undefined)
                : undefined;
            const turn1Scripts = new Map<string, Buffer>();
            if (turn1ValidCount > 0 && turn1ProposalText !== undefined) {
              const validCheckIdSet = new Set(preflight.validCheckIds);
              let parsedTurn1: unknown;
              try {
                parsedTurn1 = JSON.parse(turn1ProposalText);
              } catch {
                parsedTurn1 = undefined;
              }
              const rawChecks =
                typeof parsedTurn1 === "object" &&
                parsedTurn1 !== null &&
                Array.isArray((parsedTurn1 as { checks?: unknown }).checks)
                  ? (parsedTurn1 as { checks: unknown[] }).checks
                  : [];
              const scriptsDirInfo = await lstat(scriptsPath).catch(() => undefined);
              if (scriptsDirInfo && !scriptsDirInfo.isSymbolicLink() && scriptsDirInfo.isDirectory()) {
                for (const rawCheck of rawChecks) {
                  if (typeof rawCheck !== "object" || rawCheck === null) continue;
                  const id = (rawCheck as { id?: unknown }).id;
                  const scriptFile = (rawCheck as { scriptFile?: unknown }).scriptFile;
                  if (typeof id !== "string" || !validCheckIdSet.has(id)) continue;
                  if (typeof scriptFile !== "string") continue;
                  let safeRel: string;
                  try {
                    safeRel = assertSafeRelativePath(scriptFile, "scriptFile");
                  } catch {
                    continue;
                  }
                  const prefix = `${SCRIPTS_SUBDIR}/`;
                  if (!safeRel.startsWith(prefix)) continue;
                  const subRel = safeRel.slice(prefix.length);
                  if (subRel.length === 0 || turn1Scripts.has(subRel)) continue;
                  // Verify every path segment under scripts/ is non-symlink before reading.
                  const segments = subRel.split("/");
                  let cur = scriptsPath;
                  let safe = true;
                  for (let i = 0; i < segments.length; i += 1) {
                    cur = path.join(cur, segments[i]!);
                    const segInfo = await lstat(cur).catch(() => undefined);
                    if (!segInfo || segInfo.isSymbolicLink()) {
                      safe = false;
                      break;
                    }
                    if (i < segments.length - 1 ? !segInfo.isDirectory() : !segInfo.isFile()) {
                      safe = false;
                      break;
                    }
                  }
                  if (safe) {
                    turn1Scripts.set(subRel, await readFile(cur));
                  }
                }
              }
            }
            const restoreTurn1Snapshot = async (): Promise<void> => {
              if (turn1ProposalText === undefined) return;
              const stagingInfo = await lstat(disposableStagingDir).catch(() => undefined);
              if (!stagingInfo || stagingInfo.isSymbolicLink() || !stagingInfo.isDirectory()) {
                throw new Error("Staging directory was tampered with during repair");
              }
              // Remove proposal.json and scripts/ without following links before recreating exclusively.
              await rm(proposalPath, { recursive: true, force: true });
              await rm(scriptsPath, { recursive: true, force: true });
              await writeFile(proposalPath, turn1ProposalText, { encoding: "utf8", flag: "wx" });
              await mkdir(scriptsPath, { recursive: false });
              for (const [subRel, bytes] of turn1Scripts) {
                const targetPath = path.join(scriptsPath, subRel);
                const parentDir = path.dirname(targetPath);
                if (parentDir !== scriptsPath) {
                  await mkdir(parentDir, { recursive: true });
                }
                await writeFile(targetPath, bytes, { flag: "wx" });
              }
            };

            report.progress = `Repairing ${preflight.itemErrors.length} rejected proposal item(s)`;
            this.emit("changed", params.projectId);
            const repairLogFile = path.join(
              disposableStagingDir,
              `run-repair-${randomBytes(4).toString("hex")}.log`,
            );
            await initVerifiedLogFile(repairLogFile);

            // Re-check stop/abort/deadline after async setup before launching the repair process.
            if (
              tracked.stopped ||
              runAbortController.signal.aborted ||
              (params.deadlineMs !== undefined && Date.now() >= params.deadlineMs)
            ) {
              if (tracked.stopped || runAbortController.signal.aborted) {
                return {
                  runId,
                  kind: params.kind,
                  agentProgram: params.choice.agentProgram,
                  model: params.choice.model,
                  ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
                  stopped: true,
                  executedCheckCount: 0,
                };
              }
            } else {
              const repairInstruction = buildRepairPrompt(
                stagingRelDir,
                preflight.itemErrors,
                preflight.validCheckIds,
                preflight.validChangeClaimIds,
                originalInstruction,
              );
              const repairRequest: RunRequest = {
                boardFolder: disposableWorkDir,
                instruction: repairInstruction,
                model: params.choice.model,
                ...(params.choice.effort !== undefined ? { effort: params.choice.effort } : {}),
                runLogFile: repairLogFile,
                packageCacheFolder: this.packageCacheFolder,
                pythonsFolder: this.pythonsFolder,
                uvPath: this.uvPath,
                ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
                extraWritableFolders: [disposableStagingDir],
              };
              const repairRun = params.program.startRun(repairRequest, (message: string) => {
                const trimmed = message.trim();
                if (trimmed.length === 0) return;
                report.progress = trimmed;
                this.emit("changed", params.projectId);
              });
              currentAgentRun = repairRun;
              tracked.agentRun = repairRun;
              let repairFailed = false;
              try {
                await repairRun.done;
              } catch (err) {
                repairFailed = true;
                if (err instanceof RunCutShort) {
                  cutShort = true;
                  runError = err.message;
                } else if (!tracked.stopped && !runAbortController.signal.aborted) {
                  runError = err instanceof Error ? err.message : String(err);
                }
              }

              if (tracked.stopped || runAbortController.signal.aborted) {
                return {
                  runId,
                  kind: params.kind,
                  agentProgram: params.choice.agentProgram,
                  model: params.choice.model,
                  ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
                  stopped: true,
                  executedCheckCount: 0,
                };
              }

              if (turn1ValidCount > 0) {
                const postRepair = await preflightValidateProposal(
                  params.projectDir,
                  disposableStagingDir,
                  params.authorizedClaimIds,
                ).catch(() => undefined);
                const postValidCount =
                  postRepair === undefined
                    ? 0
                    : postRepair.validCheckIds.length + postRepair.validChangeClaimIds.length;
                if (repairFailed || postValidCount < turn1ValidCount) {
                  await restoreTurn1Snapshot();
                }
              }
            }
          }
        } catch (err) {
          // Never reject done or discard turn-1 valid items if repair setup/startRun throws.
          if (!tracked.stopped && !runAbortController.signal.aborted) {
            runError = err instanceof Error ? err.message : String(err);
          }
        }
      }

      try {
        report.progress = "Validating and executing proposed checks";
        this.emit("changed", params.projectId);
        const ingestion = await ingestAgentProposal(params.projectDir, runId, author, {
          stagingDir: disposableStagingDir,
          pythonsFolder: this.pythonsFolder,
          uvPath: this.uvPath,
          sandboxMode: this.sandboxMode,
          requireFigure: this.requireFigure,
          ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
          ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
          ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
          signal: runAbortController.signal,
          ...(params.deadlineMs !== undefined ? { deadlineMs: params.deadlineMs } : {}),
          ...(params.authorizedClaimIds !== undefined ? { authorizedClaimIds: params.authorizedClaimIds } : {}),
          ...(params.maxCheckExecutions !== undefined ? { maxCheckExecutions: params.maxCheckExecutions } : {}),
        });
        return {
          runId,
          kind: params.kind,
          agentProgram: params.choice.agentProgram,
          model: params.choice.model,
          ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
          stopped: false,
          ingestion,
          executedCheckCount: ingestion.executedCheckCount,
          ...(runError !== undefined ? { error: runError } : {}),
        };
      } catch (err) {
        if (err instanceof CheckAbortedError || tracked.stopped || runAbortController.signal.aborted) {
          return {
            runId,
            kind: params.kind,
            agentProgram: params.choice.agentProgram,
            model: params.choice.model,
            ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
            stopped: true,
            executedCheckCount: err instanceof CheckAbortedError ? (err.executedCheckCount ?? 0) : 0,
          };
        }
        return {
          runId,
          kind: params.kind,
          agentProgram: params.choice.agentProgram,
          model: params.choice.model,
          ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
          stopped: false,
          executedCheckCount: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })().finally(async () => {
      if (params.signal) {
        params.signal.removeEventListener("abort", onExternalAbort);
      }
      await rm(disposableWorkDir, { recursive: true, force: true }).catch(() => {});
      const projectRuns = this.activeRuns.get(params.projectId);
      if (projectRuns?.has(runId)) {
        projectRuns.delete(runId);
        if (projectRuns.size === 0) {
          this.activeRuns.delete(params.projectId);
        }
        this.emit("changed", params.projectId);
      }
    });

    const stop = async (): Promise<void> => {
      tracked.stopped = true;
      if (!runAbortController.signal.aborted) {
        runAbortController.abort("run-stopped");
      }
      await currentAgentRun.stop();
      await done.catch(() => {});
    };

    tracked = {
      projectId: params.projectId,
      runId,
      report,
      agentRun: currentAgentRun,
      stopped: false,
      done,
      stop,
    };

    let projectMap = this.activeRuns.get(params.projectId);
    if (!projectMap) {
      projectMap = new Map();
      this.activeRuns.set(params.projectId, projectMap);
    }
    projectMap.set(runId, tracked);
    this.emit("changed", params.projectId);

    return {
      runId,
      report: { ...report },
      done,
      stop,
    };
  }
}

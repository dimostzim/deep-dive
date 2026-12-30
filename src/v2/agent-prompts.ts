// Minimal, unbiased prompt builders and cross-provider adversarial selector for Deep Dive v2.

import type { V2SourceInfo } from "./api-types.ts";
import type { CsvProfile } from "./csv-profile.ts";
import { resolveEffectiveCheckVerdictForClaim } from "./draft-renderer.ts";
import { computeSupersededCheckIdsForClaim, effectiveVerdict } from "./evaluator.ts";
import type { V2WorkstreamSpec } from "./orchestrator.ts";
import type {
  AuthorStamp,
  Check,
  CheckDesign,
  CheckRole,
  Claim,
  ClaimEvidenceLink,
  DraftProject,
  EvaluatedClaim,
  EvaluatedProject,
  PlannedTestRole,
  ProjectGuidanceItem,
  SearchAttemptRecord,
  TrackedChange,
  TrackedChangeKind,
} from "./types.ts";

export interface PdfPreviewSummary {
  fileName: string;
  pagesExtracted: number;
  textPreview: string;
  truncated?: boolean;
  isScannedOrUnreadable?: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isTechnicalColumnNameForScrub(col: string): boolean {
  return col.includes("_") || col.includes("-") || /\d/.test(col) || /[a-z][A-Z]/.test(col);
}

function isTechnicalStemForQuestionRedaction(stem: string): boolean {
  return stem.includes("_") || stem.includes("-") || /\d/.test(stem) || /[a-z][A-Z]/.test(stem);
}

/** Patterns identifying public web URLs (shielded before local-path scrubbing so URLs are never truncated or misclassified as local paths). Stops before backslashes and before `,`/`;` followed by whitespace or a local path root so adjacent paths like `https://example.org/study.pdf;C:\Users\...` are never swallowed. */
const PUBLIC_URL_PATTERN =
  /\b(?:https?|ftp):\/\/(?:[^\s"'`<>()[\]\\;,]|[,;](?![\s"'`<>()[\]\\]|(?:[A-Za-z]:[\\/]|~\/|\/))|\([^()\s"'`<>\\]*\))+/gi;

function shieldPublicUrls(text: string): { shielded: string; urls: string[] } {
  const urls: string[] = [];
  PUBLIC_URL_PATTERN.lastIndex = 0;
  const shielded = text.replace(PUBLIC_URL_PATTERN, (match) => {
    const idx = urls.length;
    urls.push(match);
    return `\uE000DDURL${idx}\uE001`;
  });
  return { shielded, urls };
}

function restorePublicUrls(text: string, urls: readonly string[]): string {
  if (urls.length === 0) return text;
  return text.replace(/\uE000DDURL(\d+)\uE001/g, (_m, rawIdx: string) => {
    const idx = Number(rawIdx);
    return Number.isInteger(idx) && idx >= 0 && idx < urls.length ? urls[idx]! : "";
  });
}

/** Patterns identifying quoted or unquoted local filesystem paths (including spaces, parentheses, brackets, commas, apostrophes, and Unicode segments), never matching URLs or gene/ratio pairs like TP53/IL-6. Uses disjoint single-atom alternatives to prevent catastrophic backtracking. */
const PATH_TOK_SOURCE = String.raw`(?:[\p{L}\p{M}\p{N}._'+#@&-]|,(?= )|\([^()\r\n/\\]{1,40}\)|\[[^\[\]\r\n/\\]{1,40}\])+`;
const PATH_EXT_LOOKAHEAD = String.raw`(?![\p{L}\p{M}\p{N}._'+#@&-]*\.[A-Za-z][A-Za-z0-9]{0,7} )`;
const PATH_DIR_SEG_POSIX = String.raw`(?:(?:${PATH_EXT_LOOKAHEAD}${PATH_TOK_SOURCE} ){0,6}${PATH_TOK_SOURCE}\/)`;
const PATH_DIR_SEG_ANY = String.raw`(?:(?:${PATH_EXT_LOOKAHEAD}${PATH_TOK_SOURCE} ){0,6}${PATH_TOK_SOURCE}[\\/])`;
const PATH_FILE_SEG = String.raw`(?:(?:${PATH_EXT_LOOKAHEAD}${PATH_TOK_SOURCE} ){0,4}${PATH_TOK_SOURCE}\.[A-Za-z][A-Za-z0-9]{0,7})`;
const PATH_BRACKET_ATOM = String.raw`(?:\([^()\r\n/\\]{1,40}\)|\[[^\[\]\r\n/\\]{1,40}\])`;
const PATH_FINAL_DIR_CORE = String.raw`(?:[\p{Lu}][\p{L}\p{M}\p{N}._'+#@&-]*${PATH_BRACKET_ATOM}{0,2}|[\p{L}\p{M}.'+#@&]*[_0-9-][\p{L}\p{M}\p{N}._'+#@&-]*${PATH_BRACKET_ATOM}{0,2}|[\p{L}\p{M}\p{N}._'+#@&-]+${PATH_BRACKET_ATOM}{1,2})`;
const PATH_FINAL_DIR_TOK = String.raw`(?:${PATH_FINAL_DIR_CORE}|${PATH_BRACKET_ATOM})`;
const PATH_REQ_FINAL_DIR = String.raw`${PATH_FINAL_DIR_TOK}(?:[,;]? ${PATH_FINAL_DIR_TOK}){0,6}`;
const PATH_OPT_FINAL_DIR = String.raw`(?:${PATH_REQ_FINAL_DIR})?`;

const LOCAL_PATH_PATTERNS: readonly RegExp[] = [
  // Quoted local paths (supporting escaped quotes and opposite quote chars like apostrophes inside "...").
  /"(?:[A-Za-z]:[\\/]|~\/|\/)(?:\\.|[^"\r\n])+"/gu,
  /'(?:[A-Za-z]:[\\/]|~\/|\/)(?:\\.|[^'\r\n])+'/gu,
  /`(?:[A-Za-z]:[\\/]|~\/|\/)(?:\\.|[^`\r\n])+`/gu,
  /"(?!https?:\/\/|ftp:\/\/)(?:\\.|[^"\r\n])*[\\/](?:\\.|[^"\r\n])+\.[A-Za-z][A-Za-z0-9]{0,7}"/gu,
  /'(?!https?:\/\/|ftp:\/\/)(?:\\.|[^'\r\n])*[\\/](?:\\.|[^'\r\n])+\.[A-Za-z][A-Za-z0-9]{0,7}'/gu,
  /`(?!https?:\/\/|ftp:\/\/)(?:\\.|[^`\r\n])*[\\/](?:\\.|[^`\r\n])+\.[A-Za-z][A-Za-z0-9]{0,7}`/gu,
  // Unquoted Windows paths (with optional spaces/parentheses/apostrophes in segments).
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])[A-Za-z]:[\\\\/]${PATH_DIR_SEG_ANY}*${PATH_FILE_SEG}(?![\\p{L}\\p{M}\\p{N}_])`, "gu"),
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])[A-Za-z]:[\\\\/]${PATH_DIR_SEG_ANY}+${PATH_OPT_FINAL_DIR}`, "gu"),
  /(?<![\p{L}\p{M}\p{N}_])[A-Za-z]:[\\/][^\s"'`),;\]}?!]+/gu,
  // Unquoted home-relative ~/ paths.
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])~\\/${PATH_DIR_SEG_POSIX}*${PATH_FILE_SEG}(?![\\p{L}\\p{M}\\p{N}_])`, "gu"),
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])~\\/${PATH_DIR_SEG_POSIX}+${PATH_OPT_FINAL_DIR}`, "gu"),
  /(?<![\p{L}\p{M}\p{N}_])~\/[^\s"'`),;\]}?!]+/gu,
  // Unquoted absolute POSIX paths (/Users/..., /data/..., /SCRATCH/..., etc.) with spaces, balanced parens, commas, brackets, apostrophes.
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_:/\\\\])\\/${PATH_DIR_SEG_POSIX}+${PATH_FILE_SEG}(?![\\p{L}\\p{M}\\p{N}_])`, "gu"),
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_:/\\\\])\\/${PATH_DIR_SEG_POSIX}+${PATH_REQ_FINAL_DIR}`, "gu"),
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_:/\\\\])\\/${PATH_DIR_SEG_POSIX}{2,}`, "gu"),
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_:/\\\\])\\/${PATH_TOK_SOURCE}(?:\\/${PATH_TOK_SOURCE})+`, "gu"),
  // Unquoted relative multi-segment paths ending in a filename with extension (e.g. "Patient Smith (pilot)/assay.csv").
  new RegExp(
    `(?<![\\p{L}\\p{M}\\p{N}_:/\\\\])(?:(?:[\\p{Lu}][\\p{L}\\p{M}\\p{N}._'+#@&-]*|\\([^()\\r\\n/\\\\]{1,40}\\)) ){0,5}${PATH_TOK_SOURCE}[\\\\/]${PATH_DIR_SEG_ANY}*${PATH_FILE_SEG}(?![\\p{L}\\p{M}\\p{N}_])`,
    "gu",
  ),
];

/** Patterns identifying unpublished numeric measurements or template value refs (never years like 2023-2026 or gene symbols like TP53/IL-6). */
const RAW_MEASURED_NUMBER_PATTERNS: readonly RegExp[] = [
  /\{\{[^}]+\}\}/g,
  /\b(?:p|q|r|r2|r\^2|n|sd|se|sem|iqr|or|hr|rr|auc|auroc|f1|ci|beta|mean|median|fold|log2fc|fc)\s*(?:<=|>=|≤|≥|=|<|>)\s*[+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?%?(?:\s*[-–—−]\s*[+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?%?)?/gi,
  /(?<![A-Za-z0-9_.\-])[-+]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)\s*(?:±|\+\/-)\s*(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)%?/g,
  /(?<![A-Za-z0-9_.\-])[-+]?(?:(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+|\.\d+|\d+[eE][+-]?\d+)(?:[eE][+-]?\d+)?%?|\d+\s*%)\s*[-–—−]\s*[-+]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?%?/g,
  /(?<![A-Za-z0-9_.\-])[-+]?\d+\s*[-–—−]\s*[-+]?(?:(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+|\.\d+|\d+[eE][+-]?\d+)(?:[eE][+-]?\d+)?%?|\d+\s*%)/g,
  /(?<![A-Za-z0-9_.\-])[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d+(?:[eE][+-]?\d+)?%?/g,
  /(?<![A-Za-z0-9_.\-])[-+]?\.\d+(?:[eE][+-]?\d+)?%?/g,
  /(?<![A-Za-z0-9_.\-])[-+]?\d{1,3}(?:,\d{3})+(?:[eE][+-]?\d+)?%?/g,
  /(?<![A-Za-z0-9_.\-])[-+]?\d+[eE][+-]?\d+/g,
  /(?<![A-Za-z0-9_.\-])[-+]?(?:\d+(?:\.\d+)?|\.\d+)\s*%/g,
];

function containsRawMeasuredNumber(text: string): boolean {
  const { shielded } = shieldPublicUrls(text);
  for (const pattern of LOCAL_PATH_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(shielded)) return true;
  }
  for (const pattern of RAW_MEASURED_NUMBER_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(shielded)) return true;
  }
  return false;
}

interface WebSearchScrubMatcher {
  isSensitive(text: string): boolean;
  redactQuestion(text: string): string;
}

function buildWebSearchScrubMatcher(
  sources: readonly V2SourceInfo[] = [],
  csvProfiles: readonly CsvProfile[] = [],
): WebSearchScrubMatcher {
  const fileSubstringTokens = new Set<string>();
  const fileNamePatterns: RegExp[] = [];
  const seenFileTokens = new Set<string>();
  const stemPatterns: RegExp[] = [];
  const technicalStemPatterns: RegExp[] = [];
  const seenStems = new Set<string>();
  const columnNames = new Set<string>();

  const escapeRegExpFlexSpace = (value: string): string =>
    value
      .trim()
      .split(/\s+/)
      .map(escapeRegExp)
      .join("\\s+");

  const collectFile = (rawName: string): void => {
    const normalized = rawName.replace(/\s+/g, " ").trim();
    if (normalized.length === 0) return;
    const lowerNormalized = normalized.toLowerCase();
    fileSubstringTokens.add(lowerNormalized);
    if (!seenFileTokens.has(lowerNormalized)) {
      seenFileTokens.add(lowerNormalized);
      fileNamePatterns.push(new RegExp(escapeRegExpFlexSpace(normalized), "gi"));
    }
    const base = normalized.split("/").pop() ?? normalized;
    if (base.length > 0) {
      const lowerBase = base.toLowerCase();
      fileSubstringTokens.add(lowerBase);
      if (!seenFileTokens.has(lowerBase)) {
        seenFileTokens.add(lowerBase);
        fileNamePatterns.push(new RegExp(escapeRegExpFlexSpace(base), "gi"));
      }
      const dotIdx = base.lastIndexOf(".");
      if (dotIdx > 0) {
        const stem = base.slice(0, dotIdx);
        const lowerStem = stem.toLowerCase();
        if (stem.length >= 4 && !seenStems.has(lowerStem)) {
          seenStems.add(lowerStem);
          const stemFlex = escapeRegExpFlexSpace(stem);
          const stemRe = new RegExp(`(?<![A-Za-z0-9_])${stemFlex}(?![A-Za-z0-9_])`, "i");
          stemPatterns.push(stemRe);
          if (isTechnicalStemForQuestionRedaction(stem)) {
            technicalStemPatterns.push(new RegExp(`(?<![A-Za-z0-9_])${stemFlex}(?![A-Za-z0-9_])`, "gi"));
          }
        }
      }
    }
  };

  for (const source of sources) {
    collectFile(source.name);
    for (const col of source.columns ?? []) {
      const trimmedCol = col.replace(/\s+/g, " ").trim();
      if (trimmedCol.length > 0 && isTechnicalColumnNameForScrub(trimmedCol)) {
        columnNames.add(trimmedCol);
      }
    }
  }
  for (const profile of csvProfiles) {
    collectFile(profile.fileName);
    for (const col of profile.columns) {
      const trimmedCol = col.name.replace(/\s+/g, " ").trim();
      if (trimmedCol.length > 0 && isTechnicalColumnNameForScrub(trimmedCol)) {
        columnNames.add(trimmedCol);
      }
    }
  }

  const uniqueFileSubstrings = Array.from(fileSubstringTokens);
  const columnPatterns = Array.from(columnNames).map(
    (col) => new RegExp(`(?<![A-Za-z0-9_])${escapeRegExpFlexSpace(col)}(?![A-Za-z0-9_])`, "i"),
  );
  const columnRedactPatterns = Array.from(columnNames).map(
    (col) => new RegExp(`(?<![A-Za-z0-9_])${escapeRegExpFlexSpace(col)}(?![A-Za-z0-9_])`, "gi"),
  );

  return {
    isSensitive(text: string): boolean {
      const normalized = text.replace(/\s+/g, " ").trim();
      const lower = normalized.toLowerCase();
      if (uniqueFileSubstrings.some((tok) => lower.includes(tok))) return true;
      if (stemPatterns.some((re) => re.test(normalized))) return true;
      if (columnPatterns.some((re) => re.test(normalized))) return true;
      return false;
    },
    redactQuestion(text: string): string {
      // Shield public URLs first so DOI/PDF URLs are never truncated or corrupted by path/number patterns.
      const { shielded, urls } = shieldPublicUrls(text);
      let cleaned = shielded;
      // Strip complete local paths BEFORE filename substitution so parent directory segments never survive.
      for (const re of LOCAL_PATH_PATTERNS) {
        re.lastIndex = 0;
        cleaned = cleaned.replace(re, " ");
      }
      for (const re of fileNamePatterns) {
        cleaned = cleaned.replace(re, " ");
      }
      for (const re of technicalStemPatterns) {
        cleaned = cleaned.replace(re, " ");
      }
      for (const re of columnRedactPatterns) {
        cleaned = cleaned.replace(re, " ");
      }
      // Run measured-number redaction to a fixed point (at least 2 passes, max 4) so adjacent/range tokens leave zero residue.
      for (let pass = 0; pass < 4; pass += 1) {
        let next = cleaned;
        for (const re of RAW_MEASURED_NUMBER_PATTERNS) {
          re.lastIndex = 0;
          next = next.replace(re, " ");
        }
        if (pass >= 1 && next === cleaned) {
          cleaned = next;
          break;
        }
        cleaned = next;
      }
      cleaned = restorePublicUrls(cleaned, urls);
      return cleaned
        .replace(/\(\s*[,;:\s]*\)/g, " ")
        .replace(/\s+([?,.;:])/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
    },
  };
}

/**
 * Returns `text` trimmed if it does not leak uploaded filenames (or stems >= 4 chars),
 * technical snake_case/camelCase/long column names, or raw measured numeric statistics;
 * otherwise returns `undefined`.
 */
export function scrubTextForWebSearch(
  text: string | undefined,
  sources: readonly V2SourceInfo[] = [],
  csvProfiles: readonly CsvProfile[] = [],
): string | undefined {
  if (typeof text !== "string") return undefined;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return undefined;
  if (containsRawMeasuredNumber(normalized)) return undefined;
  const matcher = buildWebSearchScrubMatcher(sources, csvProfiles);
  return matcher.isSensitive(normalized) ? undefined : normalized;
}

/**
 * Removes any accidentally embedded filenames, technical stems/column names, or raw measured
 * numeric statistics from a project question before writing `search-brief.json`.
 */
export function scrubQuestionForWebSearch(
  question: string | undefined,
  sources: readonly V2SourceInfo[] = [],
  csvProfiles: readonly CsvProfile[] = [],
): string {
  if (typeof question !== "string") return "";
  const trimmed = question.trim();
  if (trimmed.length === 0) return "";
  const matcher = buildWebSearchScrubMatcher(sources, csvProfiles);
  return matcher.redactQuestion(trimmed);
}

/**
 * Keeps only project-level Focus guidance items (`claimId === undefined`) that do NOT mention
 * any uploaded source filename (full name or stem >= 4 chars), technical column name (containing
 * `_`, `-`, digits, or camelCase), unpublished numeric measurements, or local absolute paths.
 */
export function scrubFocusNotesForWebSearch(
  guidance: readonly ProjectGuidanceItem[] | undefined,
  sources: readonly V2SourceInfo[] = [],
  csvProfiles: readonly CsvProfile[] = [],
): string[] {
  if (!guidance || guidance.length === 0) return [];
  const matcher = buildWebSearchScrubMatcher(sources, csvProfiles);

  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of guidance) {
    if (item.claimId !== undefined) continue;
    const trimmed = item.text.trim();
    if (trimmed.length === 0) continue;
    if (containsRawMeasuredNumber(trimmed) || matcher.isSensitive(trimmed)) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
  }
  return out;
}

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

export interface PromptQuestionSummary {
  id: string;
  text: string;
  answerSummary?: string;
}

export interface PromptExistingFindingSummary {
  id: string;
  text: string;
  status: string;
  questionIds?: string[];
  checkIds?: string[];
}

export interface PromptReusableCheckSummary {
  id: string;
  title: string;
  kind: string;
  verdict: string;
}

export interface PromptContextOptions {
  csvProfiles?: readonly CsvProfile[];
  guidance?: readonly ProjectGuidanceItem[];
  rejectedNotes?: readonly PromptRejectedChangeNote[];
  activeQuestion?: PromptQuestionSummary;
  otherQuestions?: readonly PromptQuestionSummary[];
  existingFindings?: readonly PromptExistingFindingSummary[];
  reusableChecks?: readonly PromptReusableCheckSummary[];
  runtimeDescription?: string;
  isFollowUp?: boolean;
}

function formatRuntimeNote(runtimeDescription?: string): string | null {
  const trimmed = runtimeDescription?.trim();
  return trimmed && trimmed.length > 0 ? `Available scientific runtime: ${trimmed}` : null;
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

const PASSAGE_QUOTE_STYLE_RULE =
  "Quote complete sentences verbatim from the cited PDF page whenever a sentence contains any contrast, caveat, negation, uncertainty, or qualification (and by default for prose whenever they fit; partial excerpts are allowed only for tables, figure captions, and long sentences without surrounding negation, uncertainty, or contrast cues—any omitted cue in the same sentence marks the passage Inconclusive); never paraphrase inside `passage.quote`, trim away surrounding negation or qualification, or guess page numbers.";

const DESIGN_METADATA_GUIDANCE =
  "declare `design` (`input_csv`, `value_column`, `comparison`, optional `unit_column`, `group_columns` max 3) and populate optional fields only when applicable: `estimand` (`\"mean-difference\" | \"adjusted\" | \"equivalence\" | \"non-parametric\"` matching the estimator), `claimAssertion` (`\"effect\" | \"no-difference\" | \"equivalence\"` matching the claim), `visit_column` (repeated-measures timepoint column when units recur across visits), `block_column` (randomization block column for blocked permutations, not general subgroup columns), and on `comparison.kind: \"threshold\"` designs only: `comparison.cutoff_param` (exact numeric key in `params`, if not `\"cutoff\"`) and `low_operator` (`\"lt\"` for `< cutoff` or `\"le\"` for `<= cutoff`)";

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
  if (design.visit_column !== undefined) {
    cols.add(design.visit_column);
  }
  if (design.block_column !== undefined) {
    cols.add(design.block_column);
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
  pdfPreviews: readonly PdfPreviewSummary[] = [],
  runtimeDescription?: string,
): string {
  const trimmedQuestion = project.question.trim();
  const isBlankQuestion = trimmedQuestion.length === 0;
  const guidance = project.guidance ?? [];
  const runtimeNote = formatRuntimeNote(runtimeDescription);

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
  if (pdfPreviews.length > 0) {
    payload.pdfPreviews = pdfPreviews.map((p) => ({
      fileName: p.fileName,
      pagesExtracted: p.pagesExtracted,
      ...(p.textPreview.length > 0 ? { textPreview: p.textPreview } : {}),
      ...(p.truncated ? { truncated: true } : {}),
      ...(p.isScannedOrUnreadable ? { isScannedOrUnreadable: true } : {}),
    }));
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
        '1. Return 0 to 2 questions (default `[]`). Every question MUST have `"effect": "focus"` resolving a genuine, mutually exclusive scientific judgment call that Deep Dive cannot simply test all options for (e.g., two incompatible target definitions or whether a known contaminated batch should be excluded).',
        '2. NEVER ask a false choice where all options can be tested together in the same run (for example, NEVER ask "feature A only vs feature B only vs both", "baseline A vs baseline B vs both", or "one subgroup vs all subgroups")—Deep Dive runs ablations and subgroup breakdowns automatically. When no genuine mutually exclusive ambiguity exists, return `"directionQuestions": []` so investigation starts immediately without extra prompts.',
        '3. NEVER use `"effect": "sets-question"` and NEVER rewrite or replace the scientist\'s typed question.',
      ];

  const questionTaskLine = isBlankQuestion
    ? '2. Set `directionQuestions` in `proposal.json` to EXACTLY 1 crisp multiple-choice question (`"effect": "sets-question"`) proposing 3 distinct, overarching research directions these files can investigate.'
    : '2. Set `directionQuestions` in `proposal.json` to 0 to 2 crisp multiple-choice focus questions (`"effect": "focus"`) ONLY if a genuine mutually exclusive decision exists; return `[]` whenever all options can simply be compared in the analysis.';

  return [
    "You are conducting a fast, lightweight orientation and direction check before analysis begins.",
    "Do NOT write Python scripts, do NOT run statistical checks, do NOT propose `checks` or `changes`, and do NOT search the web.",
    "",
    "Project input (JSON):",
    JSON.stringify(payload, null, 2),
    ...(runtimeNote !== null ? ["", runtimeNote] : []),
    "",
    "Tasks:",
    "1. Set `overviewSummary` in `proposal.json` to a structured, high-level plain-English overview for a scientist: write ONE crisp lead sentence followed by 2–4 short plain-English bullet lines separated by newlines (for example, `- Data: ...`, `- Papers: ...`, `- Possible angles: ...`). Keep it strictly high-level and easy to scan: ZERO exact row/sample/parameter counts, ZERO parenthetical metric dumps, and ZERO raw column names, snake_case identifiers, or file paths.",
    questionTaskLine,
    "",
    "Question rules:",
    ...questionRules,
    "- NEVER ask about model complexity, compute budget, number of folds, or Python packages: the first pass always starts fast and interpretable, and heavier models (such as CNNs, neural benchmarks, or specialized external tools) are proposed afterwards as follow-up Hypotheses. An architecture or method in an attached paper is context, not a mandate to train it on Step 1.",
    "- Anti-filler: ask ONLY if the answer changes which analyses or comparisons run. Never ask something the CSV/TSV column profile already answers.",
    "- Plain scientific English: write every `prompt` and option `label` without raw column names, snake_case identifiers, or filenames (for example, say 'excluding read support' or 'by transcript region' rather than raw column headers).",
    "- Keep each `prompt` at most 120 characters.",
    "- Provide 2 to 4 concrete `options` per question (`{ id, label, recommended? }`), each `label` at most 80 characters, with unique option IDs and EXACTLY ONE option marked `\"recommended\": true`.",
    "- Every question MUST include a non-empty `groundedIn` array listing exact filenames from `sources` or exact column names from `csvProfiles` for internal grounding verification (never shown as UI tags).",
    ...(pdfPreviews.length > 0
      ? [
          "- Pre-extracted first-3-page text previews for PDF sources are already provided in `pdfPreviews` above — use them directly to orient quickly instead of reading every PDF sequentially (inspect a PDF file directly only if `isScannedOrUnreadable` is true or a key detail is missing).",
        ]
      : []),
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
    ...(context.activeQuestion !== undefined ? { activeQuestionId: context.activeQuestion.id } : {}),
    ...(context.otherQuestions && context.otherQuestions.length > 0
      ? {
          otherQuestions: context.otherQuestions.map((q) => ({
            id: q.id,
            text: q.text,
          })),
        }
      : {}),
    scopeNotes: scopeNotes.trim(),
    sourceFiles: [...sourceFiles],
  };
  if (context.existingFindings && context.existingFindings.length > 0) {
    payload.existingFindings = context.existingFindings;
  }
  if (context.reusableChecks && context.reusableChecks.length > 0) {
    payload.reusableChecks = context.reusableChecks;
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

  if (trimmedQuestion.length === 0) {
    return [
      "You are conducting initial source inspection for a research project whose question has not been chosen yet.",
      "Inspect the declared source files factually without inventing statistics or fabricating analyses.",
      "",
      "Project input (JSON):",
      JSON.stringify(payload, null, 2),
      "",
      "Tasks:",
      "1. Set `overviewSummary` in `proposal.json` to a structured, high-level plain-English overview for a scientist: write ONE crisp lead sentence followed by 2–4 short plain-English bullet lines separated by newlines (for example, `- Data: ...`, `- Papers: ...`, `- Possible angles: ...`). Keep it strictly high-level and easy to scan: ZERO exact row/sample/parameter counts, ZERO parenthetical metric dumps, and ZERO raw column names, snake_case identifiers, or file paths.",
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
      `- ${PASSAGE_QUOTE_STYLE_RULE}`,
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
      `- ${PASSAGE_QUOTE_STYLE_RULE}`,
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
    "2. Propose 2 to 3 concise, falsifiable factual observation claims directly addressing the project question, each backed by at least one `role: \"primary\"` (or `\"replication\"`) data check (never link a direct measurement finding with only auxiliary `\"context\"`/`\"control\"`/`\"break-it\"` roles; use cited passage checks where papers add context or cross-checks). Keep each claim's `proposedText` to ONE short, plain-language sentence (ideally under 25 words) with NO parenthetical metric dumps, CI lists, or table references—put detailed numbers in check `metrics` and `table`. NEVER attach `proposedNeedsData` to a finding already supported by a check. Align `result.verdict` (and any `predicts`) strictly with the linked claim's own wording (not the research question): for null/descriptive findings, state what the data showed with `verdict: \"supports\"` rather than pairing `verdict: \"contradicts\"` with null-result prose.",
    `   - Whenever a primary data check compares two groups or a numeric threshold on a source CSV or TSV, ${DESIGN_METADATA_GUIDANCE} so deterministic robustness checks can run accurately.`,
    "   - Set `evidenceSourceKind` to `\"simulation\"` or `\"published-values\"` for scripts without measured data file inputs (or calculations on transcribed published values); leave `\"measured\"` (default) strictly for empirical analyses of measured data tables. Never set `refutesClaimOnFailure: true` on agent checks.",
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
    `- ${PASSAGE_QUOTE_STYLE_RULE}`,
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
    `- Propose concrete, reproducible Break-It checks (data checks with explicit parameters or verified verbatim passage checks) targeting the sharpest failure mode. ${PASSAGE_QUOTE_STYLE_RULE}`,
    "- For `role: \"break-it\"` or `role: \"control\"` checks auditing a specific primary/replication check, set `targetCheckId` to that audited primary's ID and run on at least one of its verified measured data files (untargeted stress tests remain valid when they share a verified measured input file with an active supporting primary).",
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
    `7. Whenever citing a paper via a \`kind: "passage"\` check: ${PASSAGE_QUOTE_STYLE_RULE}`,
    "8. Respect all scientist `guidance` notes and avoid repeating proposals rejected in `rejectedChangeNotes`.",
  ].join("\n");
}

export interface TargetClaimEvidenceSummary {
  checkId: string;
  role: Check["role"];
  kind?: Check["kind"];
  verdict?: Check["verdict"];
  direction?: ClaimEvidenceLink["direction"];
  predicts?: ClaimEvidenceLink["predicts"];
  hasDesign?: boolean;
  isStale?: boolean;
  sourceRemoved?: boolean;
  targetCheckId?: string;
  supersedesCheckId?: string;
}

export function summarizeTargetClaimEvidence(
  targetClaim: EvaluatedClaim | Claim,
  project: DraftProject,
  evaluated?: EvaluatedProject,
): TargetClaimEvidenceSummary[] {
  const claim = "claim" in targetClaim ? targetClaim.claim : targetClaim;
  const supersededIds =
    evaluated !== undefined
      ? computeSupersededCheckIdsForClaim(claim, project.checks, evaluated.checkFreshness)
      : "supersededCheckIds" in targetClaim && Array.isArray(targetClaim.supersededCheckIds)
        ? new Set(targetClaim.supersededCheckIds)
        : computeSupersededCheckIdsForClaim(claim, project.checks, {});
  return claim.evidence
    .filter((link) => !supersededIds.has(link.checkId))
    .map((link) => {
      const check = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
      const isStale =
        evaluated?.checkFreshness[link.checkId]?.isStale === true || check?.verdict === "stale";
      const sourceRemoved = (check?.sourceRemovedFiles?.length ?? 0) > 0;
      const claimEffectiveVerdict =
        check !== undefined
          ? resolveEffectiveCheckVerdictForClaim(claim, check, project.claims, link)
          : undefined;
      return {
        checkId: link.checkId,
        role: link.role,
        ...(check !== undefined ? { kind: check.kind, verdict: claimEffectiveVerdict } : {}),
        ...(link.direction !== undefined ? { direction: link.direction } : {}),
        ...(link.predicts !== undefined ? { predicts: link.predicts } : {}),
        ...(check?.kind === "data" ? { hasDesign: check.design !== undefined } : {}),
        ...(isStale ? { isStale: true } : {}),
        ...(sourceRemoved ? { sourceRemoved: true } : {}),
        ...(check?.targetCheckId !== undefined ? { targetCheckId: check.targetCheckId } : {}),
        ...(check?.supersedesCheckId !== undefined ? { supersedesCheckId: check.supersedesCheckId } : {}),
      };
    });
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

  const activeQuestionText = (context.activeQuestion?.text ?? project.question).trim();
  const payload: Record<string, unknown> = {
    question: activeQuestionText,
    ...(context.activeQuestion !== undefined ? { activeQuestionId: context.activeQuestion.id } : {}),
    ...(context.otherQuestions && context.otherQuestions.length > 0
      ? {
          otherQuestions: context.otherQuestions.map((q) => ({
            id: q.id,
            text: q.text,
          })),
        }
      : {}),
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
        ...(c.claim.questionIds !== undefined && c.claim.questionIds.length > 0
          ? { questionIds: c.claim.questionIds }
          : {}),
        ...(c.claim.competingGroupId !== undefined ? { competingGroupId: c.claim.competingGroupId } : {}),
        ...(c.claim.explainsClaimId !== undefined ? { explainsClaimId: c.claim.explainsClaimId } : {}),
        ...(c.claim.needsData !== undefined ? { needsData: c.claim.needsData } : {}),
        ...(c.claim.relevanceRole !== undefined ? { relevanceRole: c.claim.relevanceRole } : {}),
        ...(c.hasPassageDisagreement ? { hasPassageDisagreement: true } : {}),
      })),
  };
  if (context.reusableChecks && context.reusableChecks.length > 0) {
    payload.reusableChecks = context.reusableChecks;
  }

  const failedOrStaleById = new Map<
    string,
    {
      id: string;
      kind: Check["kind"];
      verdict: Check["verdict"];
      isStale: boolean;
      targetCheckId?: string;
      links: Array<{ claimId: string; role: CheckRole }>;
    }
  >();
  for (const evalClaim of evaluated.claims) {
    if (evalClaim.claim.retiredAt !== undefined) continue;
    const superseded = computeSupersededCheckIdsForClaim(
      evalClaim.claim,
      project.checks,
      evaluated.checkFreshness,
    );
    for (const link of evalClaim.claim.evidence) {
      if (superseded.has(link.checkId)) continue;
      const check = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
      if (!check) continue;
      const freshness = Object.hasOwn(evaluated.checkFreshness, check.id)
        ? evaluated.checkFreshness[check.id]
        : undefined;
      const isStale = freshness ? freshness.isStale : check.verdict === "stale";
      const isFailed = check.verdict === "failed";
      const isSourceRemoved = check.sourceRemovedFiles !== undefined && check.sourceRemovedFiles.length > 0;
      if (!isFailed && !isStale && !isSourceRemoved) continue;
      let entry = failedOrStaleById.get(check.id);
      if (!entry) {
        entry = {
          id: check.id,
          kind: check.kind,
          verdict: check.verdict,
          isStale,
          ...(check.targetCheckId !== undefined ? { targetCheckId: check.targetCheckId } : {}),
          links: [],
        };
        failedOrStaleById.set(check.id, entry);
      }
      if (!entry.links.some((l) => l.claimId === evalClaim.claim.id && l.role === link.role)) {
        entry.links.push({ claimId: evalClaim.claim.id, role: link.role });
      }
    }
  }
  if (failedOrStaleById.size > 0) {
    payload.failedOrStaleChecks = Array.from(failedOrStaleById.values()).map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      verdict: entry.verdict,
      ...(entry.isStale ? { isStale: true } : {}),
      ...(entry.targetCheckId !== undefined ? { targetCheckId: entry.targetCheckId } : {}),
      links: entry.links,
    }));
  }

  if (targetClaim !== undefined) {
    payload.targetClaim = {
      id: targetClaim.claim.id,
      text: targetClaim.claim.text,
      ...(targetClaim.renderedText !== targetClaim.claim.text ? { renderedText: targetClaim.renderedText } : {}),
      primaryStatus: targetClaim.primaryStatus,
      predicates: targetClaim.predicates,
      isCompeting: targetClaim.isCompeting,
      hasUnknownIndependence: targetClaim.hasUnknownIndependence,
      ...(targetClaim.claim.needsData !== undefined ? { needsData: targetClaim.claim.needsData } : {}),
      evidence: summarizeTargetClaimEvidence(targetClaim, project, evaluated),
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
    "- Keep each proposed finding concise (1 plain sentence, at most 3 numbers, bound via live value references for data checks), link every direct measurement finding with at least one `role: \"primary\"` (or `\"replication\"`) check, tag zero-input simulations or published-value scripts with `evidenceSourceKind: \"simulation\" | \"published-values\"`, and set `proposedRelevanceRole` (`\"direct\" | \"limitation\" | \"alternative\" | \"background\"`) plus `proposedRelevanceNote` (1 line).",
    "- If the current project files do NOT contain the measurements needed to test a hypothesis or answer this request quantitatively, do NOT fake a test — propose a `reword-claim` or `add-claim` setting `proposedNeedsData` (10 to 300 characters) to the exact missing measurement.",
    ...(isPapersOnly
      ? [
          `- Because there are no CSV/TSV data files, do NOT write Python scripts over hand-transcribed numbers from PDF tables unless the scientist explicitly requested a quantitative comparison of published values. Use verified verbatim \`kind: "passage"\` checks. ${PASSAGE_QUOTE_STYLE_RULE}`,
        ]
      : [
          `- Whenever citing a paper via a \`kind: "passage"\` check: ${PASSAGE_QUOTE_STYLE_RULE}`,
        ]),
    "- When retrying or replacing a failed or stale check (listed in `failedOrStaleChecks` with its claim IDs and roles) with a new check of the same kind and role, set `supersedesCheckId` to the replaced check's ID so the old failure/staleness is superseded without deleting history. When an agent script replaces a failed or stale built-in deterministic stress test, its `result.json` must also emit `details.break_it_kind` matching the superseded test (`\"label-permutation\"`, `\"leave-one-group-out\"`, `\"subgroup-reversal\"`, `\"cutoff-sweep\"`, `\"duplicate-rows\"`, or `\"negative-control\"`).",
    "- When a primary or replication check has lost its structured `design` (for example after an unknown parameter edit) or linked stress tests are stuck stale against an obsolete target that cannot be rerun in place, add a replacement primary/replication check with a complete `design`, propose a `reword-claim` updating every live value reference from the obsolete check to the replacement check, and propose `remove-evidence` tracked changes for the obsolete primary/replication check and every obsolete stress test targeting it so the scientist can accept the wording update and removals via **Use this** (wording update first, then removals) and run fresh stress tests.",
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
          `   - Because there are no local CSV/TSV data tables, do NOT write Python scripts over hand-copied PDF numbers; use verified verbatim \`kind: "passage"\` checks where papers address the hypothesis, and set \`proposedNeedsData\` (10 to 300 characters) naming the exact missing measurement whenever the papers cannot decide between the competing hypotheses. ${PASSAGE_QUOTE_STYLE_RULE}`,
        ]
      : [
          "   - If the current CSV/TSV tables contain the required measurements, write a reproducible Python check reporting confidence `intervals` and non-overlapping `predicts` ranges for the competing hypotheses, plus a figure (`out/figure.svg`).",
          "   - If the current project files do NOT contain the measurements needed to test the hypothesis, do NOT fake a test — set `proposedNeedsData` (10 to 300 characters) to the exact missing measurement.",
          `   - Whenever citing a paper via a \`kind: "passage"\` check: ${PASSAGE_QUOTE_STYLE_RULE}`,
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
    `1. Do NOT write Python scripts over hand-transcribed numbers from PDF tables. Use \`kind: "passage"\` checks with exact verbatim quotes and accurate page numbers. ${PASSAGE_QUOTE_STYLE_RULE}`,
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
  context: PromptContextOptions & { otherNewSourcesRunningInParallel?: readonly string[] } = {},
): string {
  const csvProfiles = context.csvProfiles ?? [];
  const newNamesSet = new Set(newSourceNames);
  const hasNewTabular = allSources.some((s) => newNamesSet.has(s.name) && (s.kind === "csv" || s.kind === "tsv"));
  const contextPayload = buildCompactProjectContextPayload(project, evaluated, allSources, context);
  contextPayload.newlyAddedSources = [...newSourceNames];
  if (context.otherNewSourcesRunningInParallel && context.otherNewSourcesRunningInParallel.length > 0) {
    contextPayload.otherNewSourcesRunningInParallel = [...context.otherNewSourcesRunningInParallel];
  }

  return [
    "New source file(s) were just added to this project. Perform an incremental analysis focused on what these new file(s) add, confirm, refute, or unlock.",
    ...(context.otherNewSourcesRunningInParallel && context.otherNewSourcesRunningInParallel.length > 0
      ? [
          "Other parallel workers are analyzing the files listed in `otherNewSourcesRunningInParallel` at the same time — focus strictly on `newlyAddedSources`.",
        ]
      : []),
    "",
    "Project context and newly added sources (JSON):",
    JSON.stringify(contextPayload, null, 2),
    "",
    "Tasks:",
    "1. Prioritize testing open hypotheses — especially claims with `needsData`, competing hypotheses, or `untested`/`observed` claims — against `newlyAddedSources`. Whenever `newlyAddedSources` corroborate, refine, or challenge an existing claim in `activeClaims`, attach your check directly to that existing claim ID via `targetLinks` / `targetClaimIds` rather than creating a duplicate Finding.",
    ...(hasNewTabular
      ? [
          `2. For newly added CSV/TSV files, write runnable Python checks (\`declaredInputs\` referencing the new table) with finite \`metrics\`, confidence \`intervals\`, figures (\`out/figure.svg\`), and where comparing two groups or a numeric threshold ${DESIGN_METADATA_GUIDANCE}. If a new table supplies measurements previously listed in \`needsData\`, link the check and propose a \`reword-claim\` with \`proposedNeedsData: ""\` to clear the resolved requirement. For any cited PDF \`kind: "passage"\` checks: ${PASSAGE_QUOTE_STYLE_RULE}`,
        ]
      : [
          `2. For newly added PDF papers, extract verified verbatim \`kind: "passage"\` checks (\`sourceFile\`, \`page\`, exact verbatim \`quote\`) and do NOT write Python scripts over hand-copied PDF numbers. ${PASSAGE_QUOTE_STYLE_RULE}`,
        ]),
    "3. Propose new concise 1-sentence findings (at most 3 numbers, with `proposedRelevanceRole` and `proposedRelevanceNote`) only where the new source(s) contribute distinct, question-relevant evidence not already captured by existing claims.",
    `4. Update \`answerSummary\` in \`proposal.json\` if the new source(s) change the answer: write ${ANSWER_SUMMARY_STYLE_RULE}.`,
    "5. Respect all scientist `guidance` notes and avoid repeating proposals rejected in `rejectedChangeNotes`.",
  ].join("\n");
}

export interface SearchDiscoveryBrief {
  question: string;
  query?: string;
  kind: "papers" | "data" | "any";
  /** True when discovering recommendations for scientist review (allows paywalled landmark papers and repo pages). */
  recommendOnly?: boolean;
  targetClaim?: {
    id: string;
    text?: string;
    needsData?: string;
    primaryStatus?: string;
  };
  /** Open `needsData` gaps and untested Next test descriptions (never unpublished finding results). */
  dataGaps?: Array<{
    claimId: string;
    needsData?: string;
    nextTest?: string;
  }>;
  /** Scrubbed project-level Focus rules (filename-free and column-name-free). */
  focusNotes?: string[];
  /** @deprecated Never sent to web search; kept optional for type compatibility with legacy callers. */
  existingSourceFileNames?: string[];
  blockedUrls: string[];
  blockedDois: string[];
  priorAttempts: SearchAttemptRecord[];
  maxPapers: number;
  maxTables: number;
}

/**
 * Builds the Turn A web-search discovery prompt (runs in a no-user-files workspace with `webAccess: true`).
 * Instructs the agent to return ONLY `{ "fetch": [...] }` in `proposal.json` (zero claims or checks).
 * Strips any uploaded filenames, private scope notes, or unpublished findings from the serialized brief.
 */
export function createSearchDiscoveryPrompt(
  brief: SearchDiscoveryBrief,
  stagingRelDir: string,
): string {
  const cleanFocusNotes = (brief.focusNotes ?? [])
    .map((n) => n.trim())
    .filter((n) => n.length > 0);
  const sanitizedBrief: Record<string, unknown> = {
    question: brief.question.trim(),
    ...(brief.query !== undefined && brief.query.trim().length > 0 ? { query: brief.query.trim() } : {}),
    kind: brief.kind,
    ...(brief.recommendOnly === true ? { recommendOnly: true } : {}),
    ...(brief.targetClaim !== undefined
      ? {
          targetClaim: {
            id: brief.targetClaim.id,
            ...(brief.targetClaim.needsData !== undefined && brief.targetClaim.needsData.trim().length > 0
              ? { needsData: brief.targetClaim.needsData.trim() }
              : {}),
            ...(brief.targetClaim.text !== undefined && brief.targetClaim.text.trim().length > 0
              ? { text: brief.targetClaim.text.trim() }
              : {}),
            ...(brief.targetClaim.primaryStatus !== undefined
              ? { primaryStatus: brief.targetClaim.primaryStatus }
              : {}),
          },
        }
      : {}),
    ...(brief.dataGaps !== undefined && brief.dataGaps.length > 0 ? { dataGaps: brief.dataGaps } : {}),
    ...(cleanFocusNotes.length > 0 ? { focusNotes: cleanFocusNotes } : {}),
    blockedUrls: brief.blockedUrls,
    blockedDois: brief.blockedDois,
    priorAttempts: brief.priorAttempts,
    maxPapers: brief.maxPapers,
    maxTables: brief.maxTables,
  };

  const schemaExample = {
    fetch: [
      {
        id: "cand-1",
        url: "https://example.org/paper.pdf",
        kind: "paper | table",
        title: "Exact title of the paper or public dataset",
        doi: "optional 10.xxxx/...",
        forClaimId: "optional target claim id from targetClaim or dataGaps",
        reason: "One-sentence explanation of how this source tests or challenges the question/hypothesis",
      },
    ],
  };

  const isRecommendOnly = brief.recommendOnly === true;
  const paperNoun = brief.maxPapers === 1 ? "paper" : "papers";
  const tableNoun = brief.maxTables === 1 ? "table" : "tables";
  const kindGuidance = isRecommendOnly
    ? brief.kind === "papers"
      ? `Target 3 to 6 typical (max 8, 0 allowed, never filler) high-signal scientific ${paperNoun} (kind: "paper") covering Needs data gaps, Hypotheses, and independent replication or contradicting benchmarks. Do not include datasets.`
      : brief.kind === "data"
        ? `Target 3 to 6 typical (max 8, 0 allowed, never filler) high-signal public datasets or benchmark ${tableNoun} (kind: "table") covering Needs data gaps, Hypotheses, and independent replication benchmarks. Do not include papers.`
        : `Target 3 to 6 typical (max 8 total, 0 allowed, never filler) high-signal papers (kind: "paper") and/or public datasets (kind: "table") covering Needs data gaps, Hypotheses, and independent replication or contradicting benchmarks.`
    : brief.kind === "papers"
      ? `Find up to ${brief.maxPapers} directly downloadable open-access ${paperNoun} (kind: "paper"). Do not include tables.`
      : brief.kind === "data"
        ? `Find up to ${brief.maxTables} directly downloadable public CSV or TSV data ${tableNoun} (kind: "table"). Do not include papers.`
        : `Find up to ${brief.maxPapers} directly downloadable open-access ${paperNoun} (kind: "paper") and/or up to ${brief.maxTables} directly downloadable public CSV or TSV data ${tableNoun} (kind: "table").`;

  const formatRule = isRecommendOnly
    ? "4. Still prefer direct open-access PDF links (or resolvable DOI / arXiv / PMC / bioRxiv links) for papers and raw `.csv` / `.tsv` links for tables, **but also allow** landmark paywalled papers and authoritative public dataset repository pages (GEO, Zenodo, Figshare, GitHub, supplementary `.xlsx` / `.gz` / `.zip` archives) whenever they are the canonical benchmark or source."
    : "4. Prefer direct open-access PDF links (or resolvable DOI / arXiv / PMC / bioRxiv links) for papers, and direct raw `.csv` or `.tsv` links for tables. Avoid `.xlsx`, `.zip`, `.gz`, HTML-only landing pages, or paywalled articles.";

  return [
    "You are running Turn A (web source discovery) for a scientific research project.",
    "For privacy, local user data files, filenames, private scope notes, and unpublished findings are NOT shared with this workspace. Read `search-brief.json` and search the web for relevant papers and/or public datasets.",
    "",
    "Search brief (also saved in `search-brief.json`):",
    JSON.stringify(sanitizedBrief, null, 2),
    "",
    "Discovery goals:",
    `1. ${kindGuidance}`,
    "2. Target the explicit `query`, `targetClaim` (`needsData` / `text`), `dataGaps`, `focusNotes`, or project `question` directly. When a candidate addresses a specific entry in `targetClaim` or `dataGaps`, set `forClaimId` to that claim's ID.",
    "3. Prioritize **contradicting evidence, null results, and independent replication datasets** first to counter confirmation bias.",
    formatRule,
    "5. Do NOT propose any URL or DOI listed in `blockedUrls` or `blockedDois`, and do not repeat dead-end searches already listed in `priorAttempts`.",
    isRecommendOnly
      ? "6. Quality over quantity: never pad with weak filler links; if no genuinely relevant sources exist, return `{ \"fetch\": [] }` honestly."
      : "6. If no suitable directly downloadable open-access source exists, return `{ \"fetch\": [] }` honestly.",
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
          `- For fetched PDF papers (\`kind: "paper"\`): extract verified \`kind: "passage"\` checks with exact verbatim quotes copied from the PDF text and accurate \`page\` numbers (\`passage.sourceFile: "fetched/<name>"\`). ${PASSAGE_QUOTE_STYLE_RULE} Unverified quotes from fetched PDFs are strictly rejected. Do NOT write Python scripts over hand-transcribed numbers from PDF tables.`,
        ]
      : []),
    ...(hasFetchedTable
      ? [
          `- For fetched CSV/TSV tables (\`kind: "table"\`): write reproducible Python \`kind: "data"\` checks reading \`sources/fetched/<name>\` (\`declaredInputs: ["fetched/<name>"]\`) with finite \`metrics\`, confidence \`intervals\`, a figure (\`out/figure.svg\`), and where comparing two groups or a numeric threshold ${DESIGN_METADATA_GUIDANCE}. If a fetched table resolves a claim's \`needsData\`, propose a \`reword-claim\` with \`proposedNeedsData: ""\` to clear it.`,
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
 * Produces distinct non-overlapping parallel workstreams in `proposal.json` without running Python or checks.
 */
export function createOrchestratorPlanPrompt(
  project: DraftProject,
  sources: readonly V2SourceInfo[],
  csvProfiles: readonly CsvProfile[],
  rejectedNotes: readonly string[] = [],
  options: {
    activeQuestion?: PromptQuestionSummary;
    otherQuestions?: readonly PromptQuestionSummary[];
    existingFindings?: readonly PromptExistingFindingSummary[];
    reusableChecks?: readonly PromptReusableCheckSummary[];
    runtimeDescription?: string;
  } = {},
): string {
  const hasDataSources = csvProfiles.length > 0 || sources.some((s) => s.kind !== "pdf");
  const activeQuestionText = (options.activeQuestion?.text ?? project.question).trim();
  const runtimeNote = formatRuntimeNote(options.runtimeDescription);
  const payload: Record<string, unknown> = {
    question: activeQuestionText,
    ...(options.activeQuestion !== undefined ? { activeQuestionId: options.activeQuestion.id } : {}),
    ...(options.otherQuestions && options.otherQuestions.length > 0
      ? {
          otherQuestions: options.otherQuestions.map((q) => ({
            id: q.id,
            text: q.text,
          })),
        }
      : {}),
    scopeNotes: project.scopeNotes.trim(),
    sources: sources.map((s) => ({
      name: s.name,
      kind: s.kind,
      ...(s.origin !== undefined ? { origin: s.origin } : {}),
      ...(s.summary !== undefined ? { summary: s.summary } : {}),
      ...(s.columns !== undefined ? { columns: s.columns } : {}),
    })),
  };
  if (options.existingFindings && options.existingFindings.length > 0) {
    payload.existingFindings = options.existingFindings;
  }
  if (options.reusableChecks && options.reusableChecks.length > 0) {
    payload.reusableChecks = options.reusableChecks;
  }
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
    ...(runtimeNote !== null ? ["", runtimeNote] : []),
    "",
    "Task:",
    "Split this investigation into as many genuinely distinct, non-overlapping parallel worker tasks in `proposal.json` under `workstreams` as the sources and question warrant so parallel workers can run simultaneously and land findings progressively.",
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
    "- Plan as many distinct, non-overlapping workstreams as the task genuinely warrants (minimum 2). Each worker owns a distinct scientific angle—never split a single trivial check into filler or duplicate the same script across two workers.",
    "- At least ONE workstream MUST have `estimatedSpeed: \"fast\"` (for example, a quick dataset/split/balance audit or fast baseline check) so verified findings appear on screen quickly while deeper workers finish.",
    ...(hasDataSources
      ? [
          "- Keep each first-wave data workstream fast and interpretable on CPU (1–2 focused checks per worker, target <45 s, `n_jobs=1`): focus on data audits, confounders, leakage checks, stratified ablations, and fast interpretable baselines using the base scientific stack (`numpy`, `pandas`, `scipy`, `matplotlib`, `scikit-learn`, `statsmodels`, `biopython`). Do NOT schedule deep-learning or neural-network training loops on the first wave—leave heavier models or specialized external tools for follow-up Hypotheses.",
          "- If the project includes both papers and data files, assign papers/literature baselines to a dedicated `papers` workstream so it runs in parallel with `data` workers.",
        ]
      : [
          "- Because there are no local data files, EVERY workstream MUST have `kind: \"papers\"` (verbatim verified PDF passages and cross-paper synthesis; no Python data scripts).",
        ]),
    "- Write every `title` (max 80 chars) and `goal` (max 320 chars) in plain scientific English without raw snake_case column dumps or `{{...}}` placeholders.",
    ...(options.existingFindings && options.existingFindings.length > 0
      ? [
          "- Build on `existingFindings` and `reusableChecks` from earlier questions instead of duplicating work that has already been verified.",
        ]
      : []),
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
  context: PromptContextOptions & {
    targetClaimId?: string;
    targetClaimText?: string;
    targetClaimRawText?: string;
    targetClaimEvidence?: readonly TargetClaimEvidenceSummary[];
    targetTestRole?: PlannedTestRole;
    isStressTest?: boolean;
  } = {},
): string {
  const csvProfiles = context.csvProfiles ?? [];
  const guidance = context.guidance ?? [];
  const rejectedNotes = context.rejectedNotes ?? [];
  const isPapersOnlyWorker =
    workstream.kind === "papers" || (csvProfiles.length === 0 && !hasNonPdfSourceFiles(sourceFiles));
  const targetClaimId = context.targetClaimId;
  const projectTargetClaim =
    targetClaimId !== undefined ? project.claims.find((c) => c.id === targetClaimId) : undefined;
  const resolvedTargetRawText = context.targetClaimRawText ?? projectTargetClaim?.text;
  const resolvedTargetEvidence =
    context.targetClaimEvidence ??
    (projectTargetClaim !== undefined ? summarizeTargetClaimEvidence(projectTargetClaim, project) : undefined);
  const explicitTargetRole: PlannedTestRole | undefined = context.targetTestRole ?? workstream.role;
  const runtimeNote = formatRuntimeNote(context.runtimeDescription);

  const activeQuestionText = (context.activeQuestion?.text ?? project.question).trim();
  const payload: Record<string, unknown> = {
    question: activeQuestionText,
    ...(context.activeQuestion !== undefined ? { activeQuestionId: context.activeQuestion.id } : {}),
    ...(context.otherQuestions && context.otherQuestions.length > 0
      ? {
          otherQuestions: context.otherQuestions.map((q) => ({
            id: q.id,
            text: q.text,
          })),
        }
      : {}),
    scopeNotes: project.scopeNotes.trim(),
    assignedWorkstream: workstream,
    ...(targetClaimId !== undefined
      ? {
          targetClaim: {
            id: targetClaimId,
            ...(resolvedTargetRawText !== undefined
              ? {
                  text: resolvedTargetRawText,
                  ...(context.targetClaimText !== undefined && context.targetClaimText !== resolvedTargetRawText
                    ? { renderedText: context.targetClaimText }
                    : {}),
                }
              : context.targetClaimText !== undefined
                ? { text: context.targetClaimText }
                : {}),
            ...(explicitTargetRole !== undefined ? { role: explicitTargetRole } : {}),
            ...(resolvedTargetEvidence !== undefined && resolvedTargetEvidence.length > 0
              ? { evidence: resolvedTargetEvidence }
              : {}),
          },
        }
      : {}),
    siblingWorkstreamsRunningInParallel: siblingWorkstreams
      .filter((s) => s.id !== workstream.id)
      .map((s) => s.title),
    sourceFiles: [...sourceFiles],
  };
  if (context.existingFindings && context.existingFindings.length > 0) {
    payload.existingFindings = context.existingFindings;
  }
  if (context.reusableChecks && context.reusableChecks.length > 0) {
    payload.reusableChecks = context.reusableChecks;
  }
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

  const targetModeInstructions =
    targetClaimId !== undefined
      ? [
          explicitTargetRole !== undefined
            ? `TARGET MODE (strictly enforced): You are testing existing claim \`"${targetClaimId}"\` with assigned evidence role \`"${explicitTargetRole}"\`.`
            : `TARGET MODE (strictly enforced): You are testing existing claim \`"${targetClaimId}"\`. Choose the appropriate evidence role (\`"primary"\`, \`"control"\`, or \`"break-it"\`) matching what this test evaluates.`,
          explicitTargetRole !== undefined
            ? `- Attach EVERY check directly to \`"${targetClaimId}"\` using \`targetLinks: [{ "claimId": "${targetClaimId}", "role": "${explicitTargetRole}" }]\` (use \`"primary"\` for the main test, or \`"break-it"\` / \`"control"\` for subgroup, ablation, sensitivity, or control tests so subgroup fragility downgrades the Finding to Fragile instead of falsely rejecting it). For \`"break-it"\` / \`"control"\` checks auditing a specific primary check, set \`targetCheckId\` to that primary's ID and run on at least one of its verified measured input files (untargeted tests remain valid when they share a verified measured input with an active primary).`
            : `- Attach EVERY check directly to \`"${targetClaimId}"\` using \`targetLinks: [{ "claimId": "${targetClaimId}", "role": "<primary|control|break-it>" }]\` (choose \`"primary"\` for the main test, \`"control"\` for positive/negative controls, or \`"break-it"\` for subgroup, ablation, or sensitivity checks so subgroup fragility downgrades the Finding to Fragile instead of falsely rejecting it). For \`"break-it"\` / \`"control"\` checks auditing a specific primary check, set \`targetCheckId\` to that primary's ID and run on at least one of its verified measured input files (untargeted tests remain valid when they share a verified measured input with an active primary).`,
          `- Do NOT create duplicate \`add-claim\` cards restating \`"${targetClaimId}"\`, and do NOT propose unrelated \`reword-claim\` or \`retire-claim\` edits on \`"${targetClaimId}"\`.`,
          `- Leave \`changes: []\` except for: (a) recovery \`reword-claim\` (migrating live value references to a newly introduced replacement check) or \`remove-evidence\` (removing a stale, obsolete, design-less, or replaced check) on \`"${targetClaimId}"\`, or (b) at most one genuinely separate side discovery (\`add-claim\` linked via \`proposedExplainsClaimId: "${targetClaimId}"\`).`,
          ...(context.isStressTest === true
            ? [
                "- Adversarial stress-test: try to falsify or expose hidden fragility in the target claim. If the claim genuinely withstands rigorous scrutiny, report verdict `\"supports\"` honestly.",
              ]
            : []),
        ]
      : [];

  return [
    `You are a focused parallel research worker assigned strictly to: "${workstream.title}".`,
    "Other sibling workers are running at the same time on separate workstreams—stay strictly within your assigned scope and do NOT duplicate sibling workstreams.",
    ...targetModeInstructions,
    "",
    "Worker input (JSON):",
    JSON.stringify(payload, null, 2),
    ...(runtimeNote !== null ? ["", runtimeNote] : []),
    "",
    "Tasks:",
    ...(isPapersOnlyWorker
      ? [
          `1. Produce 1 to 2 verified \`kind: "passage"\` checks with exact verbatim quotes copied from the PDF text and accurate \`page\` numbers addressing your assigned workstream. ${PASSAGE_QUOTE_STYLE_RULE}`,
          "2. Do NOT write Python scripts over hand-transcribed numbers from PDF tables.",
          ...(targetClaimId !== undefined
            ? [
                explicitTargetRole !== undefined
                  ? `3. Attach each verified passage check directly to \`"${targetClaimId}"\` via \`targetLinks\` with role \`"${explicitTargetRole}"\`. Do NOT create duplicate \`add-claim\` cards for the target claim.`
                  : `3. Attach each verified passage check directly to \`"${targetClaimId}"\` via \`targetLinks\` with the appropriate evidence role (\`"primary"\`, \`"control"\`, or \`"break-it"\`) matching what this test evaluates. Do NOT create duplicate \`add-claim\` cards for the target claim.`,
              ]
            : [
                "3. Propose 1 to 2 crisp, question-relevant findings (`add-claim`) grounded in those verified passages. Write each `proposedText` as ONE short plain-language sentence (under ~25 words, no dense parenthetical stats or table citations; keep exact numbers in the quoted passage or check `metrics`). NEVER set `proposedNeedsData` on a finding already supported by a paper excerpt—if an unmeasured follow-up (e.g. runtime, FLOPs, or a missing dataset) is worth tracking, propose it as a separate untested hypothesis (`proposedExplainsClaimId`, no supporting links, with `proposedNeedsData`).",
              ]),
        ]
      : [
          targetClaimId !== undefined
            ? explicitTargetRole !== undefined
              ? `1. Produce 1 to 2 focused, reproducible Python \`kind: "data"\` checks (plus verified PDF \`passage\` checks only if directly needed for comparison) addressing ONLY your assigned workstream. Set \`role: "${explicitTargetRole}"\` on your main check (reserve \`role: "context"\` strictly for auxiliary background excerpts). ${PASSAGE_QUOTE_STYLE_RULE}`
              : `1. Produce 1 to 2 focused, reproducible Python \`kind: "data"\` checks (plus verified PDF \`passage\` checks only if directly needed for comparison) addressing ONLY your assigned workstream. Set \`role\` to the appropriate evidence role (\`"primary"\`, \`"control"\`, or \`"break-it"\`) matching what this test evaluates (reserve \`role: "context"\` strictly for auxiliary background excerpts). ${PASSAGE_QUOTE_STYLE_RULE}`
            : `1. Produce 1 to 2 focused, reproducible Python \`kind: "data"\` checks (plus verified PDF \`passage\` checks only if directly needed for comparison) addressing ONLY your assigned workstream. Set \`role: "primary"\` on your main check (reserve \`role: "context"\` strictly for auxiliary background excerpts). ${PASSAGE_QUOTE_STYLE_RULE}`,
          targetClaimId !== undefined || context.isFollowUp === true
            ? "2. RUNTIME BUDGET & CLEAN PLOTS: Use fast interpretable checks (`n_jobs=1`, <45 s) when sufficient, OR when this targeted or follow-up test requires a deeper model or specialized library, deeper follow-up models and external tools are explicitly allowed within the 300 s hard timeout—for example, a PyTorch CNN using `mps`/`cuda`/`cpu` device fallback via `environment: { pipPackages: [\"torch\"], verifyTolerance: 0.02 }`, or alignment/specialized bioinformatics tools via `environment: { condaPackages: [\"bioconda::...\"] }`. Emit `<out>/figure.svg`, finite `metrics`, and keyed `table` summaries. Keep plots publication-clean: NO suptitles, subtitles, footnotes, or caption paragraphs baked inside the figure; use short panel labels, clear axis titles, and `bbox_inches=\"tight\"` so text never clips."
            : "2. RUNTIME BUDGET & CLEAN PLOTS: Keep each first-pass Python script fast and interpretable—target under 45 seconds on CPU with `n_jobs=1`. Focus on data audits, confounders, leakage checks, stratified ablations, and fast interpretable baselines using the base scientific stack (`numpy`, `pandas`, `scipy`, `matplotlib`, `scikit-learn`, `statsmodels`, `biopython`); do NOT train neural networks, CNNs, or run huge grid searches on the first pass. Emit `<out>/figure.svg`, finite `metrics`, and keyed `table` summaries. Keep plots publication-clean: NO suptitles, subtitles, footnotes, or caption paragraphs baked inside the figure; use short panel labels, clear axis titles, and `bbox_inches=\"tight\"` so text never clips.",
          ...(targetClaimId !== undefined
            ? [
                explicitTargetRole !== undefined
                  ? `3. Attach every check directly to \`"${targetClaimId}"\` via \`targetLinks: [{ "claimId": "${targetClaimId}", "role": "${explicitTargetRole}" }]\` rather than creating duplicate \`add-claim\` cards. Leave \`changes: []\` except for side discoveries (at most 1) and recovery \`reword-claim\` / \`remove-evidence\` proposals replacing a stale, obsolete, or design-less check on \`"${targetClaimId}"\`.`
                  : `3. Attach every check directly to \`"${targetClaimId}"\` via \`targetLinks: [{ "claimId": "${targetClaimId}", "role": "<primary|control|break-it>" }]\` choosing the role matching what this test evaluates, rather than creating duplicate \`add-claim\` cards. Leave \`changes: []\` except for side discoveries (at most 1) and recovery \`reword-claim\` / \`remove-evidence\` proposals replacing a stale, obsolete, or design-less check on \`"${targetClaimId}"\`.`,
              ]
            : [
                "3. Propose 1 to 2 crisp, question-relevant findings (`add-claim`) backed by at least one `role: \"primary\"` (or `\"replication\"`) check for every direct measurement finding (never auxiliary-only `\"context\"`/`\"control\"`/`\"break-it\"` links). Write each `proposedText` as ONE short plain-language sentence (under ~25 words, no parenthetical CI dumps or table citations) binding any headline number with a live value reference (`{{checkId:metric}}`) and putting full breakdowns in check `metrics` and `table`. NEVER attach `proposedNeedsData` to a supported finding. Align `result.verdict` (and any `predicts`) strictly with the linked claim's own wording (not the overarching question): for confirmed null/negative findings, state what the data showed with `verdict: \"supports\"` (and matching `predicts` or none); use `verdict: \"contradicts\"` ONLY when the claim's prose states the positive hypothesis being refuted.",
              ]),
        ]),
    `- Use unique check IDs prefixed with your workstream slug (for example, \`chk-${workstream.id}-...\`) so they never collide with sibling workers.`,
    ...(context.reusableChecks && context.reusableChecks.length > 0
      ? [
          "- Reuse already-verified checks in `reusableChecks` via `proposedEvidence` / `{{checkId:metric}}` whenever they already supply a needed metric, instead of re-running duplicate scripts.",
        ]
      : []),
    "- Write claim prose and titles in plain scientific English without raw snake_case column dumps.",
    "- Respect all scientist `guidance` notes and avoid repeating proposals already rejected in `rejectedChangeNotes`.",
  ].join("\n");
}

/**
 * Builds the fast Stage 3 cross-worker synthesis prompt (no Python/checks) that writes one
 * unified plain-English `answerSummary`, overarching scientific hypotheses with editable `plannedTests`,
 * and an optional `questionSuggestion` across all verified findings landed by the wave.
 */
export function createWaveSynthesisPrompt(
  project: DraftProject,
  evaluated: EvaluatedProject,
  workerSummaries: ReadonlyArray<{ title: string; findingsAdded: number; checksAdded: number }>,
  options: {
    targetClaim?: EvaluatedClaim;
    allowTargetReword?: boolean;
    activeQuestionId?: string;
    activeQuestionText?: string;
    otherQuestions?: ReadonlyArray<{ id: string; text: string; answerSummary?: string }>;
  } = {},
): string {
  const activeQuestionText = (options.activeQuestionText ?? project.question).trim();
  const otherQuestions = options.otherQuestions ?? [];
  const hasOtherQuestions = otherQuestions.length > 0;
  const primaryQuestionId = project.questions?.[0]?.id ?? "q-1";

  const liveClaims = evaluated.claims
    .filter((c) => c.claim.retiredAt === undefined)
    .map((c) => ({
      id: c.claim.id,
      status: c.primaryStatus,
      role: c.claim.relevanceRole ?? "direct",
      questionIds:
        c.claim.questionIds && c.claim.questionIds.length > 0 ? c.claim.questionIds : [primaryQuestionId],
      text: c.claim.text,
      evidenceCheckIds: c.claim.evidence.map((e) => e.checkId),
    }));

  const dismissedSuggestions = project.dismissedQuestionSuggestions ?? [];
  const synthPayload: Record<string, unknown> = {
    question: activeQuestionText,
    ...(options.activeQuestionId !== undefined ? { activeQuestionId: options.activeQuestionId } : {}),
    ...(hasOtherQuestions
      ? {
          otherQuestions: otherQuestions.map((q) => ({
            id: q.id,
            text: q.text,
            ...(q.answerSummary !== undefined && q.answerSummary.trim().length > 0
              ? { answerSummary: q.answerSummary.trim() }
              : {}),
          })),
        }
      : {}),
    completedWorkers: workerSummaries,
    liveFindings: liveClaims,
    ...(dismissedSuggestions.length > 0 ? { dismissedQuestionSuggestions: dismissedSuggestions } : {}),
    ...(options.targetClaim !== undefined
      ? {
          targetClaim: {
            id: options.targetClaim.claim.id,
            status: options.targetClaim.primaryStatus,
            text: options.targetClaim.claim.text,
            renderedText: options.targetClaim.renderedText,
            evidenceCheckIds: options.targetClaim.claim.evidence.map((e) => e.checkId),
          },
        }
      : {}),
  };

  const crossQuestionSchemaFields = hasOtherQuestions
    ? ', "crossLinks"?: [{ "claimId": "...", "questionId": "..." }], "updatedOtherAnswers"?: { "<questionId>": "..." }'
    : "";
  const refinedField =
    options.targetClaim !== undefined && options.allowTargetReword !== false
      ? ', "refinedTargetClaimText"?: "..."'
      : "";
  let stepNum = 3;
  const extraSteps: string[] = [];
  if (hasOtherQuestions) {
    stepNum += 1;
    extraSteps.push(
      `${stepNum}. OPTIONAL \`crossLinks\` and \`updatedOtherAnswers\`: whenever a verified finding in \`liveFindings\` ALSO directly bears on another question in \`otherQuestions\`, emit \`{ "claimId": "<id from liveFindings>", "questionId": "<id from otherQuestions>" }\` in \`crossLinks\`. ONLY for those other questions that gained a cross-linked finding, provide an updated plain-English answer (following the same 2-sentence style) in \`updatedOtherAnswers["<questionId>"]\`. Omit both if no finding crosses over.`,
    );
  }
  if (options.targetClaim !== undefined && options.allowTargetReword !== false) {
    stepNum += 1;
    extraSteps.push(
      `${stepNum}. OPTIONAL \`refinedTargetClaimText\`: if target claim \`"${options.targetClaim.claim.id}"\` was phrased as a rough hypothesis and should be tightened into a crisp 1-sentence finding grounded in its landed checks, provide \`refinedTargetClaimText\` (queued as a pending suggestion for scientist review); otherwise omit it.`,
    );
  }

  return [
    "You are synthesizing the results of a completed parallel investigation wave into a concise answer.",
    "Do NOT write Python scripts, do NOT run checks, do NOT propose `checks` or `changes`, and do NOT search the web.",
    "",
    "Landed project state (JSON):",
    JSON.stringify(synthPayload, null, 2),
    "",
    "Task:",
    `Write \`proposal.json\` with \`{ "answerSummary": "...", "hypotheses": [...], "questionSuggestion"?: { "kind": "refine" | "new-question", "text": "...", "rationale": "..." }${crossQuestionSchemaFields}${refinedField} }\`:`,
    `1. Set \`answerSummary\` to ${ANSWER_SUMMARY_STYLE_RULE}, combining the verified findings above for the active \`question\`.`,
    "   - Do NOT invent facts not present in `liveFindings`, and do NOT include raw `{{...}}` placeholders, parenthetical metric dumps, confidence intervals, p-values, or raw column names—leave exact metrics and figures to the Findings below.",
    "2. Set `hypotheses` to 2 to 4 **overarching scientific or mechanistic hypotheses** to investigate next (NOT tiny routine metric tweaks or narrow parameter nudges). Each item: `{ \"text\": \"1 plain overarching scientific sentence\", \"explainsClaimId\"?: \"<id from liveFindings>\", \"relatedClaimIds\"?: [\"<ids from liveFindings>\"], \"competingGroupId\"?: \"short-slug\", \"needsData\"?: \"exact missing measurement if files cannot test it\", \"plannedTests\"?: [{ \"text\": \"Concrete test step\", \"role\": \"primary\" | \"control\" | \"break-it\" }] }`.",
    "   - Set `explainsClaimId` ONLY when proposing a causal rival explanation of one specific finding. Use `relatedClaimIds` (0, 1, or multiple finding IDs from `liveFindings`) for overarching hypotheses connected to findings (or omit both if the hypothesis spans the overall question).",
    "   - Whenever a hypothesis can be tested on the current files (`needsData` omitted), attach as many concrete `plannedTests` as genuinely needed: use `role: \"primary\"` for the main test and `role: \"break-it\"` or `role: \"control\"` for subgroup, ablation, sensitivity, or negative-control angles (so subgroup fragility downgrades a Finding to Fragile rather than falsely marking it Rejected).",
    "   - When initial fast baselines leave a clear methodological gap, you may propose AT MOST ONE heavier/deeper follow-up hypothesis (for example, testing whether a lightweight PyTorch neural model matching an attached paper's architecture, or a specialized sequence/alignment test, captures nonlinear signal missed by fast baselines) with a concrete `plannedTests` step that runs ONLY when the scientist chooses to test it (never a routine metric or hyperparameter tweak).",
    "   - Include `needsData` ONLY when the current files genuinely lack the measurement needed (omit `plannedTests` when `needsData` is set).",
    "   - Write each `text` and `plannedTests[].text` in plain scientific English with NO `{{...}}` placeholders, NO raw column names, and NO dense parenthetical stats.",
    "3. OPTIONAL `questionSuggestion`: emit `{ \"kind\": \"refine\" | \"new-question\", \"text\": \"...\", \"rationale\": \"1 concise sentence\" }` ONLY when genuinely warranted:",
    "   - Use `\"kind\": \"new-question\"` ONLY when the landed findings uncover a genuinely separate overarching research question that deserves its own Answer (NEVER for a single testable Hypothesis — those belong in `hypotheses`).",
    "   - Use `\"kind\": \"refine\"` ONLY for sharper, more accurate wording of the current `question`.",
    "   - Omit `questionSuggestion` whenever the current `question` already fits well, and NEVER repeat anything in `dismissedQuestionSuggestions`, the current `question`, or any question in `otherQuestions`.",
    ...extraSteps,
    "- Leave `checks` and `changes` omitted or empty (`[]`).",
  ].join("\n");
}

/**
 * Builds a lightweight orchestrator planning prompt for any follow-up `Test` or `Ask` request.
 * Lets the orchestrator spin up as many distinct parallel subagent workstreams as genuinely warranted,
 * or return `{ "singleWorker": true }` when one focused worker is best.
 */
export function createTaskOrchestratorPlanPrompt(
  userPrompt: string,
  project: DraftProject,
  evaluated: EvaluatedProject,
  sources: readonly V2SourceInfo[],
  context: PromptContextOptions & { targetClaim?: EvaluatedClaim; isHypothesis?: boolean; planOnly?: boolean } = {},
): string {
  const csvProfiles = context.csvProfiles ?? [];
  const hasDataSources = csvProfiles.length > 0 || sources.some((s) => s.kind !== "pdf");
  const contextPayload = buildCompactProjectContextPayload(
    project,
    evaluated,
    sources,
    context,
    context.targetClaim,
  );
  const isPlanOnly = context.planOnly === true;
  const runtimeNote = formatRuntimeNote(context.runtimeDescription);

  return [
    isPlanOnly
      ? "You are the Research Orchestrator planning concrete, editable test steps for a scientist's hypothesis."
      : context.isHypothesis === true
        ? "You are the Research Orchestrator deciding how to test a scientist's proposed hypothesis."
        : "You are the Research Orchestrator deciding how to execute a scientist's test or follow-up request.",
    "Do NOT write Python scripts, do NOT run statistical checks, and do NOT search the web.",
    isPlanOnly
      ? "Return 1 or more concrete, non-overlapping test steps in `workstreams` so the scientist can review and edit the test plan before running."
      : "Instead, either split this request into as many distinct, non-overlapping parallel worker subagents as genuinely warranted (when it naturally involves multiple ablations, baselines, subgroups, controls, or data + literature checks) OR mark `{ \"singleWorker\": true }` if a single focused worker is cleaner.",
    "",
    "Request to execute:",
    userPrompt.trim(),
    "",
    "Project context (JSON):",
    JSON.stringify(contextPayload, null, 2),
    ...(runtimeNote !== null ? ["", runtimeNote] : []),
    "",
    "Rules:",
    isPlanOnly
      ? `- ALWAYS return \`{ "workstreams": [ ... ] }\` (1 or more concrete, non-overlapping planned test steps; each \`{ id, title, goal, kind: "data"|"papers"|"mixed", estimatedSpeed: "fast"|"medium"${context.targetClaim !== undefined ? ', role: "primary"|"control"|"break-it"' : ""} }\`). Do NOT return \`{ "singleWorker": true }\`.`
      : `- Return \`{ "workstreams": [ ... ] }\` (as many distinct, non-overlapping workstreams as the task genuinely warrants, minimum 2; each \`{ id, title, goal, kind: "data"|"papers"|"mixed", estimatedSpeed: "fast"|"medium"${context.targetClaim !== undefined ? ', role: "primary"|"control"|"break-it"' : ""} }\`) whenever parallel workers will produce stronger or faster results.`,
    ...(context.targetClaim !== undefined
      ? [
          `- Because this tests existing claim \`"${context.targetClaim.claim.id}"\`, assign \`role: "primary"\` to the main test and \`role: "break-it"\` or \`role: "control"\` to subgroup, ablation, sensitivity, or control tests so all checks attach cleanly to \`"${context.targetClaim.claim.id}"\`.`,
        ]
      : []),
    ...(isPlanOnly
      ? []
      : ['- Or return `{ "singleWorker": true }` if this is a single self-contained check that does not benefit from splitting.']),
    ...(hasDataSources
      ? [
          "- Keep each data workstream focused with clear, non-overlapping scope. Use fast interpretable checks (<45 s on CPU, `n_jobs=1`) when sufficient; when the request or hypothesis calls for a deeper model or specialized library, deeper follow-up workstreams (e.g., a PyTorch CNN with `mps`/`cuda`/`cpu` fallback via `environment: { pipPackages: [\"torch\"], verifyTolerance: 0.02 }`, or specialized bioinformatics/alignment tools via `environment: { condaPackages: [\"bioconda::...\"] }`) are explicitly allowed within the 300 s hard timeout.",
        ]
      : ['- Because there are no local data files, every workstream MUST have `kind: "papers"`.']),
    "- Write every `title` (max 80 chars) and `goal` (max 320 chars) in plain scientific English without raw snake_case dumps or `{{...}}` placeholders.",
    "- Leave `checks` and `changes` omitted or empty (`[]`).",
  ].join("\n");
}

/**
 * Builds a lightweight adversarial Stress-test orchestrator prompt that either splits a Break-It
 * challenge into distinct parallel falsification workstreams (`break-it`/`control` roles),
 * elects `{ "singleWorker": true }`, or accepts a direct single-turn `{ checks, changes }` proposal.
 */
export function createBreakItPlanPrompt(
  evaluatedClaim: EvaluatedClaim,
  checks: readonly Check[],
  crossProviderNote: string,
  context: PromptContextOptions = {},
): string {
  const baseBreakItContext = createBreakItPrompt(evaluatedClaim, checks, crossProviderNote, context);
  const csvProfiles = context.csvProfiles ?? [];
  const hasDataSources = csvProfiles.length > 0;
  return [
    "You are the Adversarial Stress-Test Orchestrator planning how to rigorously challenge a single scientific claim.",
    "You may EITHER:",
    `- Split the stress test into distinct, non-overlapping parallel falsification workstreams in \`proposal.json\` under \`workstreams\` (each \`{ id, title, goal, kind: ${hasDataSources ? '"data"|"papers"|"mixed"' : '"papers"'}, estimatedSpeed: "fast"|"medium", role: "break-it"|"control" }\`) covering independent failure modes (e.g., confounder/subgroup reversal, negative control, cutoff/leave-one-out sensitivity, alternative mechanism, or contradicting literature),`,
    '- Return `{ "singleWorker": true }` if a single focused stress-test check is cleaner, OR',
    "- Return a direct single-turn proposal (`{ \"checks\": [...], \"changes\": [...] }`) if one immediate check suffices.",
    "",
    "Do NOT duplicate work across workstreams. Every workstream targets ONLY this claim.",
    "",
    "Claim and adversarial brief:",
    baseBreakItContext,
  ].join("\n");
}

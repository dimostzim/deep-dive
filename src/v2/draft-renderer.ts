// Living Results Draft renderer (Markdown + self-contained XSS-safe HTML)
// and shared plain-language translation helpers for Deep Dive v2.

import type {
  AuthorStamp,
  Check,
  CheckFreshness,
  CheckRole,
  ClaimPrimaryStatus,
  EvaluatedClaim,
  EvaluatedProject,
  TrackedChange,
} from "./types.ts";

export interface RenderDraftHtmlOptions {
  /** Map of checkId -> raw SVG string or base64 image data URI to embed safely. */
  embeddedFigures?: Record<string, string>;
}

const STATUS_LABELS: Record<ClaimPrimaryStatus, string> = {
  contradicted: "CONTRADICTED",
  stale: "STALE",
  fragile: "FRAGILE",
  replicated: "REPLICATED",
  observed: "OBSERVED",
  untested: "UNTESTED",
};

const PLAIN_PRIMARY_STATUS_LABELS: Record<ClaimPrimaryStatus, string> = {
  contradicted: "Ruled out",
  stale: "Needs rerun",
  fragile: "Fragile",
  replicated: "Replicated",
  observed: "Observed",
  untested: "Untested",
};

const EVIDENCE_ROLE_LABELS: Record<CheckRole, string> = {
  primary: "Support",
  replication: "Replication",
  control: "Control",
  "break-it": "Stress test",
  context: "Paper excerpt",
};

const STOP_REASON_LABELS: Record<string, string> = {
  completed: "Completed all planned checks.",
  "awaiting-user-review": "Paused for your review of proposed changes.",
  "not-separable": "Remaining explanations cannot be separated with the current files.",
  "one-supported-survivor": "Stopped early because one finding held up while rivals were ruled out.",
  "data-insufficient": "Stopped because deciding further requires additional data.",
  "none-survived": "All tested explanations were ruled out by the available evidence.",
  "run-budget-reached": "Reached the maximum number of runs for this session.",
  "time-budget-reached": "Reached the time limit for this session.",
  "provider-quota-exhausted": "Stopped because the model usage limit was reached.",
  "stopped-by-user": "Stopped at your request.",
  "teardown-failed": "Stopped because a previous run could not be closed cleanly.",
  "no-further-actions": "Completed all planned checks.",
  // Legacy / alias stop reason keys kept for backward compatibility
  "max-runs": "Reached the maximum number of runs for this session.",
  deadline: "Reached the time limit for this session.",
  "quota-exhausted": "Stopped because the model usage limit was reached.",
  "manual-stop": "Stopped at your request.",
  "consecutive-errors": "Stopped after repeated run errors.",
  separated: "Stopped because competing explanations separated.",
  stabilized: "Stopped because claim statuses stabilized.",
};

const SAFE_IMAGE_DATA_URI = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/;

// Isomorphic UTF-8 to base64 encoding (safe in both Node 22+ and Chrome 130+ browser bundles).
function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function ensureSentence(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed === "") return "";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function trimTrailingPeriod(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/\.+$/, "");
}

function conciseClause(text: string, maxLen = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return trimTrailingPeriod(clean);
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

export function stripClaimProsePrefix(text: string): string {
  return text.replace(/^\s*candidate\s+hypothesis\s*[.:]\s*/i, "");
}

export function truncatePlainText(text: string, maxLen = 72): string {
  const clean = stripClaimProsePrefix(text).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

export function formatPrimaryStatusLabel(status: ClaimPrimaryStatus): string {
  return PLAIN_PRIMARY_STATUS_LABELS[status];
}

export function formatEvidenceRoleLabel(role: CheckRole): string {
  return EVIDENCE_ROLE_LABELS[role];
}

export function formatBreakItLine(summary: string): string {
  const cleaned = summary
    .replace(/\s+/g, " ")
    .replace(/^\s*break-?it\s*[:\-–—]\s*/i, "")
    .trim();
  return ensureSentence(cleaned);
}

export function getEffectiveNeedsData(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
): string | undefined {
  const direct = evaluated.claim.needsData?.trim();
  if (direct !== undefined && direct !== "") return direct;
  if (checks === undefined) return undefined;
  for (const link of evaluated.claim.evidence) {
    if (!Object.hasOwn(checks, link.checkId)) continue;
    const candidate = checks[link.checkId]?.result?.needsData?.trim();
    if (candidate !== undefined && candidate !== "") return candidate;
  }
  return undefined;
}

export function resolveClaimStatusTone(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
): ClaimPrimaryStatus | "needs-data" {
  if (evaluated.claim.retiredAt !== undefined || evaluated.primaryStatus === "contradicted") {
    return "contradicted";
  }
  if (evaluated.primaryStatus === "untested" && getEffectiveNeedsData(evaluated, checks) !== undefined) {
    return "needs-data";
  }
  return evaluated.primaryStatus;
}

export function formatClaimStatusLabel(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
): string {
  const tone = resolveClaimStatusTone(evaluated, checks);
  if (tone === "needs-data") {
    return "Needs data";
  }
  return PLAIN_PRIMARY_STATUS_LABELS[tone];
}

export function formatClaimWhySentence(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
): string {
  const firstContradictingSummary = (() => {
    if (checks === undefined) return undefined;
    for (const checkId of evaluated.contradictingCheckIds) {
      if (!Object.hasOwn(checks, checkId)) continue;
      const summary = checks[checkId]?.summary.trim();
      if (summary !== undefined && summary !== "") return summary;
    }
    return undefined;
  })();

  if (evaluated.claim.retiredAt !== undefined) {
    const retiredReason = evaluated.claim.retiredReason?.trim();
    if (retiredReason !== undefined && retiredReason !== "") {
      return `Ruled out: ${ensureSentence(retiredReason)}`;
    }
    if (firstContradictingSummary !== undefined) {
      return `Ruled out by evidence: ${conciseClause(firstContradictingSummary)}.`;
    }
    return "Ruled out during analysis.";
  }

  const effectiveNeedsData = getEffectiveNeedsData(evaluated, checks);

  switch (evaluated.primaryStatus) {
    case "contradicted": {
      if (firstContradictingSummary !== undefined) {
        return `Ruled out by evidence: ${conciseClause(firstContradictingSummary)}.`;
      }
      return "Ruled out by evidence.";
    }
    case "replicated":
      return "Repeated in independent data and survived attempts to break it.";
    case "fragile": {
      const firstBreakIt = evaluated.breakItSummaries[0];
      if (firstBreakIt !== undefined && firstBreakIt.trim() !== "") {
        return `Depends on an analysis choice: ${conciseClause(formatBreakItLine(firstBreakIt))}.`;
      }
      return "Depends on an analysis choice.";
    }
    case "stale":
      return "Inputs or code changed since this check last ran; needs rerun.";
    case "observed":
      if (evaluated.predicates.K >= 2) {
        return "Seen across independent datasets, but not yet stress-tested.";
      }
      return "Seen in one dataset; not yet repeated in independent data.";
    case "untested":
      if (effectiveNeedsData !== undefined) {
        return `Cannot be decided with these files; needs: ${trimTrailingPeriod(effectiveNeedsData)}.`;
      }
      if (evaluated.claim.refinedFrom !== undefined) {
        return "Narrowed follow-up; needs independent data before it counts as supported.";
      }
      return "Proposed claim; not yet tested against the data.";
  }
}

export function formatStopReasonPlain(stopReason: string | undefined): string | undefined {
  if (stopReason === undefined) return undefined;
  const trimmed = stopReason.trim();
  if (trimmed === "") return undefined;
  const normalized = trimmed.toLowerCase();
  if (Object.hasOwn(STOP_REASON_LABELS, normalized)) {
    return STOP_REASON_LABELS[normalized];
  }
  if (normalized.startsWith("error:")) {
    return "Stopped because an analysis step encountered an error.";
  }
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(trimmed)) {
    const words = trimmed.replaceAll("-", " ").toLowerCase();
    return ensureSentence(words.charAt(0).toUpperCase() + words.slice(1));
  }
  return ensureSentence(trimmed);
}

export function formatStaleReasonsPlain(
  reasons: readonly string[],
  checks?: Readonly<Record<string, Check>>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of reasons) {
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    let checkTitle: string | undefined;
    const prefixMatch = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63}):\s*(.*)$/.exec(trimmed);
    const body = prefixMatch !== null ? prefixMatch[2]!.trim() : trimmed;
    if (prefixMatch !== null && checks !== undefined && Object.hasOwn(checks, prefixMatch[1]!)) {
      const t = checks[prefixMatch[1]!]?.title.trim();
      if (t !== undefined && t !== "") checkTitle = t;
    }

    const lower = body.toLowerCase();
    let sentence: string;
    if (lower.includes("broken live value")) {
      sentence = "A number shown in this finding needs a fresh check run.";
    } else if (lower.includes("does not exist")) {
      sentence = "A linked check is missing; inspect evidence to repair it.";
    } else if (lower.includes("scripthash") || lower.includes("script hash") || lower.includes("script file")) {
      sentence = checkTitle
        ? `"${checkTitle}" script changed since its last run — rerun to update.`
        : "An analysis script changed since its last run — rerun to update.";
    } else if (lower.includes("paramshash") || lower.includes("params hash") || lower.includes("params")) {
      sentence = checkTitle
        ? `"${checkTitle}" settings changed since its last run — rerun to update.`
        : "Analysis settings changed since the last run — rerun to update.";
    } else if (lower.includes("source") || lower.includes("input")) {
      sentence = checkTitle
        ? `Input files for "${checkTitle}" changed — rerun to update.`
        : "Input files changed since the last run — rerun to update.";
    } else if (lower.includes("result")) {
      sentence = checkTitle
        ? `Saved output for "${checkTitle}" is out of date — rerun to update.`
        : "Saved check output is out of date — rerun to update.";
    } else {
      sentence = checkTitle
        ? `"${checkTitle}" needs to be rerun.`
        : "Linked evidence needs to be rerun.";
    }

    if (!seen.has(sentence)) {
      seen.add(sentence);
      out.push(sentence);
    }
  }

  return out;
}

export function formatActiveRunLabelPlain(
  run: { kind: string; claimId?: string },
  claims?: readonly EvaluatedClaim[],
): string {
  const target =
    run.claimId !== undefined && claims !== undefined
      ? claims.find((item) => item.claim.id === run.claimId)
      : undefined;
  const snippet = target !== undefined ? truncatePlainText(target.renderedText, 44) : undefined;

  switch (run.kind) {
    case "intake":
      return "Analyzing uploaded files";
    case "break-it":
      return snippet !== undefined ? `Stress-testing: ${snippet}` : "Stress-testing finding";
    case "rivals":
      return snippet !== undefined ? `Exploring rivals for: ${snippet}` : "Exploring alternative explanations";
    case "literature":
      return snippet !== undefined ? `Checking literature for: ${snippet}` : "Checking literature";
    case "ask":
    default:
      return snippet !== undefined ? `Testing: ${snippet}` : "Running follow-up analysis";
  }
}

export function formatAutopilotStepPlain(
  currentStep: string | undefined,
  claims?: readonly EvaluatedClaim[],
): string | undefined {
  if (currentStep === undefined) return undefined;
  const trimmed = currentStep.trim();
  if (trimmed === "") return undefined;

  const findSnippet = (claimId: string | undefined): string | undefined => {
    if (claimId === undefined || claims === undefined) return undefined;
    const found = claims.find((item) => item.claim.id === claimId);
    return found !== undefined ? truncatePlainText(found.renderedText, 48) : undefined;
  };

  const lower = trimmed.toLowerCase();
  if (lower.includes("intake")) {
    return "Reading uploaded files and drafting initial findings…";
  }
  if (lower.includes("deterministic break-it")) {
    const idMatch = /\bon\s+([A-Za-z0-9._-]+)\s*$/i.exec(trimmed);
    const kindMatch = /\(([^)]+)\)/.exec(trimmed);
    const kindNice = kindMatch !== null ? kindMatch[1]!.replaceAll("-", " ") : "stress test";
    const snippet = findSnippet(idMatch?.[1]);
    return snippet !== undefined
      ? `Running ${kindNice} on: ${snippet}`
      : `Running ${kindNice} stress test…`;
  }
  if (lower.startsWith("break-it")) {
    const idMatch = /\bon\s+([A-Za-z0-9._-]+)\s*$/i.exec(trimmed);
    const snippet = findSnippet(idMatch?.[1]);
    return snippet !== undefined ? `Stress-testing: ${snippet}` : "Stress-testing finding…";
  }
  if (lower.includes("rival")) {
    const idMatch = /\b(?:for|on)\s+([A-Za-z0-9._-]+)\s*$/i.exec(trimmed);
    const snippet = findSnippet(idMatch?.[1]);
    return snippet !== undefined
      ? `Generating alternative explanations for: ${snippet}`
      : "Generating alternative explanations…";
  }
  if (lower.includes("discriminating")) {
    return "Running discriminating test between competing explanations…";
  }
  if (lower.includes("literature")) {
    const idMatch = /\bon\s+([A-Za-z0-9._-]+)\s*$/i.exec(trimmed);
    const snippet = findSnippet(idMatch?.[1]);
    return snippet !== undefined ? `Checking literature for: ${snippet}` : "Checking literature…";
  }
  return "Running automated analysis step…";
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeMarkdownHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function sanitizeMarkdownInline(value: string): string {
  const singleLine = value.replace(/\r\n|\r|\n/g, " ").trim();
  const htmlSafe = escapeMarkdownHtml(singleLine)
    .replaceAll("```", "\\`\\`\\`")
    .replaceAll("~~~", "\\~\\~\\~");
  return htmlSafe
    .replace(/^([#*+\-`~])/, "\\$1")
    .replace(/^(\d+)([.)])(?=\s|$)/, "$1\\$2");
}

function formatMarkdownCodeSpan(value: string): string {
  const singleLine = value.replace(/\r\n|\r|\n/g, " ");
  let maxRun = 0;
  for (const match of singleLine.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPad = singleLine.startsWith("`") || singleLine.endsWith("`");
  return needsPad ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}

function escapeMarkdownCell(value: string): string {
  return escapeMarkdownHtml(value.replace(/\r\n|\r|\n/g, " ").trim()).replaceAll("|", "\\|");
}

function formatAuthor(author: AuthorStamp): string {
  if (author.actor === "scientist") return "scientist";
  const parts: string[] = [author.agentProgram ?? "agent"];
  if (author.model) parts.push(author.model);
  return parts.join(" / ");
}

interface OrthogonalWarning {
  label: string;
  tone: "warn" | "danger" | "ok" | "neutral";
}

function collectOrthogonalWarnings(claim: EvaluatedClaim): OrthogonalWarning[] {
  const warnings: OrthogonalWarning[] = [];
  if (claim.predicates.T && claim.primaryStatus !== "stale") {
    warnings.push({ label: "stale", tone: "warn" });
  }
  if (claim.predicates.F && claim.primaryStatus !== "fragile") {
    warnings.push({ label: "fragile", tone: "warn" });
  }
  if (claim.hasUnknownIndependence) {
    warnings.push({ label: "independence unknown", tone: "warn" });
  }
  if ((claim.refinedSupportBlockedCheckIds?.length ?? 0) > 0) {
    warnings.push({ label: "needs disjoint data", tone: "warn" });
  }
  if (claim.controlPassed === true) {
    warnings.push({ label: "control passed", tone: "ok" });
  } else if (claim.controlPassed === false) {
    warnings.push({ label: "control failed", tone: "danger" });
  }
  if (claim.isCompeting) {
    warnings.push({ label: "competing", tone: "neutral" });
  }
  if (claim.claim.reviewState === "unreviewed") {
    warnings.push({ label: "unreviewed", tone: "warn" });
  }
  if (claim.claim.needsData !== undefined && claim.claim.needsData.trim() !== "") {
    warnings.push({ label: "needs data", tone: "warn" });
  }
  return warnings;
}

type ClaimSection =
  | { kind: "single"; claim: EvaluatedClaim }
  | { kind: "competing-group"; groupId: string; claims: EvaluatedClaim[] };

function groupClaimsForDisplay(claims: readonly EvaluatedClaim[]): ClaimSection[] {
  const byGroup = new Map<string, EvaluatedClaim[]>();
  for (const evaluated of claims) {
    const groupId = evaluated.claim.competingGroupId?.trim();
    if (!groupId) continue;
    const list = byGroup.get(groupId);
    if (list) {
      list.push(evaluated);
    } else {
      byGroup.set(groupId, [evaluated]);
    }
  }

  const sections: ClaimSection[] = [];
  const emittedGroups = new Set<string>();
  for (const evaluated of claims) {
    const groupId = evaluated.claim.competingGroupId?.trim();
    if (groupId) {
      const members = byGroup.get(groupId);
      if (members && members.length >= 2) {
        if (!emittedGroups.has(groupId)) {
          emittedGroups.add(groupId);
          sections.push({ kind: "competing-group", groupId, claims: members });
        }
        continue;
      }
    }
    sections.push({ kind: "single", claim: evaluated });
  }
  return sections;
}

/**
 * Converts a supplied figure (raw SVG or safe base64 image data URI) into a safe
 * data URI suitable for `<img src="...">` so embedded SVGs can never execute scripts.
 */
function toSafeImageDataUri(rawFigure: string | undefined): string | null {
  if (!rawFigure) return null;
  const trimmed = rawFigure.trim();
  if (trimmed.length === 0) return null;
  if (SAFE_IMAGE_DATA_URI.test(trimmed)) {
    return trimmed.replace(/\s+/g, "");
  }
  if (/^(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(trimmed)) {
    const encoded = encodeUtf8Base64(trimmed);
    return `data:image/svg+xml;base64,${encoded}`;
  }
  return null;
}

function renderClaimMarkdownBlock(
  evaluated: EvaluatedClaim,
  checks: Readonly<Record<string, Check>>,
  headingPrefix: string,
): string[] {
  const lines: string[] = [];
  const statusTag = STATUS_LABELS[evaluated.primaryStatus];
  const warnings = collectOrthogonalWarnings(evaluated).map((w) => w.label);
  const badgeParts = [`[${statusTag}]`, `K=${evaluated.predicates.K}`, ...warnings.map((w) => `[${w}]`)];
  lines.push(`${headingPrefix} ${sanitizeMarkdownInline(evaluated.claim.id)} — ${badgeParts.join(" ")}`);
  lines.push("");
  lines.push(sanitizeMarkdownInline(stripClaimProsePrefix(evaluated.renderedText)));
  lines.push("");

  const plainStatus = formatClaimStatusLabel(evaluated, checks);
  const whySentence = formatClaimWhySentence(evaluated, checks);
  lines.push(`- **Summary status:** ${sanitizeMarkdownInline(plainStatus)} — ${sanitizeMarkdownInline(whySentence)}`);

  if (evaluated.claim.reviewState === "unreviewed") {
    lines.push("- **Review state:** Unreviewed (auto-accepted; awaiting scientist confirmation)");
  }
  const effectiveNeedsData = getEffectiveNeedsData(evaluated, checks);
  if (effectiveNeedsData !== undefined) {
    lines.push(`- **Needs data:** ${sanitizeMarkdownInline(effectiveNeedsData)}`);
  }
  if (evaluated.claim.retiredAt !== undefined) {
    const retiredReason = evaluated.claim.retiredReason?.trim();
    lines.push(
      `- **Ruled out:** ${sanitizeMarkdownInline(retiredReason && retiredReason !== "" ? retiredReason : "Retired during analysis.")}`,
    );
  }
  if (evaluated.claim.explainsClaimId !== undefined) {
    lines.push(`- **Explains:** ${formatMarkdownCodeSpan(evaluated.claim.explainsClaimId)}`);
  }
  if (evaluated.claim.mechanismColumn !== undefined) {
    lines.push(`- **Mechanism column:** ${formatMarkdownCodeSpan(evaluated.claim.mechanismColumn)}`);
  }
  if (evaluated.brokenValueRefs.length > 0) {
    lines.push(
      `- **Broken live values:** ${evaluated.brokenValueRefs.map((ref) => formatMarkdownCodeSpan(`[MISSING: ${ref}]`)).join(", ")}`,
    );
  }
  if (evaluated.staleReasons.length > 0) {
    lines.push(`- **Stale warnings:** ${evaluated.staleReasons.map(sanitizeMarkdownInline).join("; ")}`);
  }
  if (evaluated.breakItSummaries.length > 0) {
    for (const summary of evaluated.breakItSummaries) {
      lines.push(`- **Break-It:** ${sanitizeMarkdownInline(summary)}`);
    }
  }
  if (evaluated.claim.refinedFrom !== undefined) {
    lines.push(`- **Refined from:** ${formatMarkdownCodeSpan(evaluated.claim.refinedFrom)}`);
  }
  if ((evaluated.refinedSupportBlockedCheckIds?.length ?? 0) > 0) {
    lines.push(
      `- **Refined support requires disjoint data:** ${evaluated.refinedSupportBlockedCheckIds!.map(formatMarkdownCodeSpan).join(", ")} overlap parent claim evidence`,
    );
  }
  if (evaluated.claim.evidence.length > 0) {
    const links = evaluated.claim.evidence.map((link) => {
      const dir = link.direction === "opposite" ? ", opposite" : "";
      const pred =
        link.predicts !== undefined
          ? `, predicts ${sanitizeMarkdownInline(link.predicts.metric)} in [${link.predicts.low ?? "-Inf"}, ${link.predicts.high ?? "+Inf"}]`
          : "";
      return `${formatMarkdownCodeSpan(link.checkId)} (${sanitizeMarkdownInline(link.role)}${dir}${pred})`;
    });
    lines.push(`- **Linked checks:** ${links.join(", ")}`);
  }
  lines.push("");
  return lines;
}

function renderTrackedChangeMarkdown(change: TrackedChange, claimsById: ReadonlyMap<string, EvaluatedClaim>): string {
  const existing = claimsById.get(change.claimId);
  const parts: string[] = [
    `- **${formatMarkdownCodeSpan(change.id)} (${sanitizeMarkdownInline(change.kind)})** on ${formatMarkdownCodeSpan(change.claimId)} by ${sanitizeMarkdownInline(formatAuthor(change.authoredBy))} — ${sanitizeMarkdownInline(change.reason)}`,
  ];
  switch (change.kind) {
    case "add-claim":
      if (change.proposedText !== undefined) {
        parts.push(`  - Proposed: ${sanitizeMarkdownInline(change.proposedText)}`);
      }
      break;
    case "reword-claim":
      if (existing) {
        parts.push(`  - Current: ${sanitizeMarkdownInline(existing.renderedText)}`);
      }
      if (change.proposedText !== undefined) {
        parts.push(`  - Proposed: ${sanitizeMarkdownInline(change.proposedText)}`);
      }
      break;
    case "retire-claim":
      if (existing) {
        parts.push(`  - Current: ${sanitizeMarkdownInline(existing.renderedText)}`);
      }
      parts.push(`  - Action: Retire claim ${formatMarkdownCodeSpan(change.claimId)}`);
      break;
    case "remove-evidence":
      parts.push(
        `  - Action: Remove evidence check ${formatMarkdownCodeSpan(change.targetCheckId ?? "")} from claim ${formatMarkdownCodeSpan(change.claimId)}`,
      );
      break;
    case "reclassify-evidence":
      parts.push(
        `  - Action: Reclassify check ${formatMarkdownCodeSpan(change.targetCheckId ?? "")} on claim ${formatMarkdownCodeSpan(change.claimId)} to role ${formatMarkdownCodeSpan(change.proposedRole ?? "")}`,
      );
      break;
  }
  if (change.status === "rejected") {
    const note = change.resolutionNote?.trim();
    if (note !== undefined && note !== "") {
      parts.push(`  - Scientist rejection note: ${sanitizeMarkdownInline(note)}`);
    } else {
      parts.push("  - Rejected by scientist (do not re-propose without new evidence).");
    }
  }
  return parts.join("\n");
}

export function renderDraftMarkdown(evaluated: EvaluatedProject): string {
  const { project, claims, checkFreshness, pendingChanges, evaluatedAt } = evaluated;
  const activeClaims = claims.filter((item) => item.claim.retiredAt === undefined);
  const retiredClaims = claims.filter((item) => item.claim.retiredAt !== undefined);
  const rejectedChanges = project.trackedChanges.filter((change) => change.status === "rejected");
  const guidanceItems = project.guidance ?? [];
  const lines: string[] = [];

  lines.push(`# ${sanitizeMarkdownInline(project.title)}`);
  lines.push("");
  lines.push(
    `_Evaluated: ${sanitizeMarkdownInline(evaluatedAt)} | Claims: ${activeClaims.length}${retiredClaims.length > 0 ? ` (${retiredClaims.length} ruled out)` : ""} | Checks: ${Object.keys(project.checks).length} | Pending changes: ${pendingChanges.length}_`,
  );
  lines.push("");

  lines.push("## Question");
  lines.push("");
  lines.push(sanitizeMarkdownInline(project.question));
  lines.push("");

  if (guidanceItems.length > 0) {
    lines.push("## Scientist Guidance");
    lines.push("");
    for (const item of guidanceItems) {
      const claimTag = item.claimId !== undefined ? ` (claim ${formatMarkdownCodeSpan(item.claimId)})` : "";
      lines.push(`- ${sanitizeMarkdownInline(item.text)}${claimTag}`);
    }
    lines.push("");
  }

  if (project.scopeNotes.trim().length > 0) {
    lines.push("## Scope Notes");
    lines.push("");
    lines.push(sanitizeMarkdownInline(project.scopeNotes));
    lines.push("");
  }

  lines.push("## Claims");
  lines.push("");
  if (activeClaims.length === 0) {
    lines.push("_No claims recorded yet._");
    lines.push("");
  } else {
    const sections = groupClaimsForDisplay(activeClaims);
    for (const section of sections) {
      if (section.kind === "competing-group") {
        lines.push(`### Competing Claims (${formatMarkdownCodeSpan(section.groupId)})`);
        lines.push("");
        for (const member of section.claims) {
          lines.push(...renderClaimMarkdownBlock(member, project.checks, "####"));
        }
      } else {
        lines.push(...renderClaimMarkdownBlock(section.claim, project.checks, "###"));
      }
    }
  }

  if (retiredClaims.length > 0) {
    lines.push("## Ruled Out");
    lines.push("");
    for (const retired of retiredClaims) {
      lines.push(...renderClaimMarkdownBlock(retired, project.checks, "###"));
    }
  }

  const claimsById = new Map(claims.map((c) => [c.claim.id, c]));

  if (pendingChanges.length > 0) {
    lines.push("## Pending Tracked Changes");
    lines.push("");
    for (const change of pendingChanges) {
      lines.push(renderTrackedChangeMarkdown(change, claimsById));
    }
    lines.push("");
  }

  if (rejectedChanges.length > 0) {
    lines.push("## Rejected Tracked Changes");
    lines.push("");
    for (const change of rejectedChanges) {
      lines.push(renderTrackedChangeMarkdown(change, claimsById));
    }
    lines.push("");
  }

  lines.push("## Evidence Checks");
  lines.push("");
  const allChecks = Object.values(project.checks).sort((a, b) => a.id.localeCompare(b.id));
  if (allChecks.length === 0) {
    lines.push("_No evidence checks attached._");
    lines.push("");
  } else {
    lines.push("| Check ID | Kind | Role | Verdict | Freshness | Summary |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const check of allChecks) {
      const freshness: CheckFreshness | undefined = Object.hasOwn(checkFreshness, check.id)
        ? checkFreshness[check.id]
        : undefined;
      const freshLabel = freshness?.isStale ? `STALE (${freshness.reasons.join("; ")})` : "fresh";
      lines.push(
        `| ${formatMarkdownCodeSpan(escapeMarkdownCell(check.id))} | ${escapeMarkdownCell(check.kind)} | ${escapeMarkdownCell(check.role)} | ${escapeMarkdownCell(check.verdict)} | ${escapeMarkdownCell(freshLabel)} | ${escapeMarkdownCell(check.summary)} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

function renderCheckDrawerItemHtml(
  check: Check | undefined,
  checkId: string,
  linkRole: string,
  direction: string | undefined,
  freshness: CheckFreshness | undefined,
  embeddedFigureUri: string | null,
): string {
  if (!check) {
    return `<div class="check-item check-missing"><strong>${escapeHtml(checkId)}</strong> — missing check record</div>`;
  }
  const dirLabel = direction === "opposite" ? " · direction: opposite" : "";
  const staleHtml = freshness?.isStale
    ? `<div class="inline-alert alert-warn">Stale: ${escapeHtml(freshness.reasons.join("; "))}</div>`
    : "";

  const metricsEntries = check.result ? Object.entries(check.result.metrics) : [];
  const metricsHtml =
    metricsEntries.length > 0
      ? `<div class="metric-chips">${metricsEntries
          .map(
            ([k, v]) =>
              `<span class="metric-chip"><span class="metric-key">${escapeHtml(k)}</span>=${escapeHtml(String(v))}</span>`,
          )
          .join("")}</div>`
      : "";

  const needsDataHtml =
    check.result?.needsData !== undefined && check.result.needsData.trim() !== ""
      ? `<div class="inline-alert alert-warn">Needs data: ${escapeHtml(check.result.needsData.trim())}</div>`
      : "";

  const provenanceParts: string[] = [];
  if (check.dataUnit.cohortIds.length > 0) {
    provenanceParts.push(`cohorts: ${check.dataUnit.cohortIds.join(", ")}`);
  }
  if (check.dataUnit.unitKind) {
    const scope = check.dataUnit.studyId ? ` (${check.dataUnit.studyId})` : "";
    provenanceParts.push(`units: ${check.dataUnit.unitKind}${scope}, n=${check.dataUnit.unitIds.length}`);
  }
  if (check.declaredInputs.length > 0) {
    provenanceParts.push(`inputs: ${check.declaredInputs.join(", ")}`);
  }
  const provenanceHtml =
    provenanceParts.length > 0
      ? `<div class="check-meta">${escapeHtml(provenanceParts.join(" · "))}</div>`
      : "";

  const runHtml = check.lastRun
    ? `<div class="check-meta">Run: <code>${escapeHtml(check.lastRun.command)} ${escapeHtml(check.lastRun.args.join(" "))}</code> (${check.lastRun.durationMs} ms)</div>`
    : check.paramsPath
      ? `<div class="check-meta">Params: <code>${escapeHtml(check.paramsPath)}</code></div>`
      : "";

  const passageHtml = check.passage
    ? `<blockquote class="passage-quote">${escapeHtml(check.passage.quote)}<footer>— ${escapeHtml(check.passage.sourceFile)}, p. ${check.passage.page}${check.passage.figureOrTable ? ` (${escapeHtml(check.passage.figureOrTable)})` : ""}</footer></blockquote>`
    : "";

  const figureHtml = embeddedFigureUri
    ? `<div class="inline-figure"><img src="${escapeHtml(embeddedFigureUri)}" alt="${escapeHtml(check.title)}" class="figure-img"/></div>`
    : "";

  return `<div class="check-item">
    <div class="check-head">
      <span class="check-id">${escapeHtml(check.id)}</span>
      <span class="check-title">${escapeHtml(check.title)}</span>
      <span class="pill pill-neutral">${escapeHtml(linkRole)}${escapeHtml(dirLabel)}</span>
      <span class="pill pill-verdict-${escapeHtml(check.verdict)}">${escapeHtml(check.verdict)}</span>
    </div>
    <p class="check-summary">${escapeHtml(check.summary)}</p>
    ${staleHtml}
    ${needsDataHtml}
    ${passageHtml}
    ${metricsHtml}
    ${provenanceHtml}
    ${runHtml}
    ${figureHtml}
  </div>`;
}

function renderClaimCardHtml(
  evaluated: EvaluatedClaim,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  figureUris: ReadonlyMap<string, string>,
): string {
  const status = evaluated.primaryStatus;
  const statusLabel = STATUS_LABELS[status];
  const warnings = collectOrthogonalWarnings(evaluated);
  const whySentence = formatClaimWhySentence(evaluated, checks);
  const effectiveNeedsData = getEffectiveNeedsData(evaluated, checks);

  const warningPillsHtml = warnings
    .map((w) => `<span class="pill pill-tone-${w.tone}">${escapeHtml(w.label)}</span>`)
    .join("");

  const breakItHtml =
    evaluated.breakItSummaries.length > 0
      ? `<ul class="margin-notes">${evaluated.breakItSummaries
          .map((line) => `<li><strong>Stress test:</strong> ${escapeHtml(formatBreakItLine(line))}</li>`)
          .join("")}</ul>`
      : "";

  const needsDataHtml =
    effectiveNeedsData !== undefined
      ? `<div class="inline-alert alert-warn"><strong>Needs data:</strong> ${escapeHtml(effectiveNeedsData)}</div>`
      : "";

  const brokenHtml =
    evaluated.brokenValueRefs.length > 0
      ? `<div class="inline-alert alert-danger">Broken live values: ${evaluated.brokenValueRefs
          .map((ref) => `<code>${escapeHtml(ref)}</code>`)
          .join(", ")}</div>`
      : "";

  const staleHtml =
    evaluated.staleReasons.length > 0
      ? `<div class="inline-alert alert-warn">Stale evidence: ${escapeHtml(evaluated.staleReasons.join("; "))}</div>`
      : "";

  const bindingsHtml =
    evaluated.bindings.length > 0
      ? `<div class="bindings-block"><div class="drawer-label">Live value bindings</div><ul class="bindings-list">${evaluated.bindings
          .map(
            (b) =>
              `<li><code>${escapeHtml(b.raw)}</code> &rarr; <strong>${escapeHtml(b.formatted)}</strong></li>`,
          )
          .join("")}</ul></div>`
      : "";

  const checksHtml =
    evaluated.claim.evidence.length > 0
      ? evaluated.claim.evidence
          .map((link) =>
            renderCheckDrawerItemHtml(
              Object.hasOwn(checks, link.checkId) ? checks[link.checkId] : undefined,
              link.checkId,
              link.role,
              link.direction,
              Object.hasOwn(checkFreshness, link.checkId) ? checkFreshness[link.checkId] : undefined,
              figureUris.get(link.checkId) ?? null,
            ),
          )
          .join("")
      : `<div class="check-meta">No linked evidence checks.</div>`;

  return `<article class="claim-row" data-claim-id="${escapeHtml(evaluated.claim.id)}" data-status="${escapeHtml(status)}">
    <div class="claim-main">
      <div class="claim-id-line">
        <span class="claim-id">${escapeHtml(evaluated.claim.id)}</span>
        <span class="claim-author">authored by ${escapeHtml(formatAuthor(evaluated.claim.authoredBy))}</span>
      </div>
      <p class="claim-prose">${escapeHtml(stripClaimProsePrefix(evaluated.renderedText))}</p>
      <p class="claim-why">${escapeHtml(whySentence)}</p>
      ${needsDataHtml}
      ${brokenHtml}
      ${staleHtml}
      <details class="evidence-drawer">
        <summary>Evidence &amp; parameters (${evaluated.claim.evidence.length} check${evaluated.claim.evidence.length === 1 ? "" : "s"}, ${evaluated.bindings.length} live value${evaluated.bindings.length === 1 ? "" : "s"})</summary>
        <div class="drawer-body">
          ${bindingsHtml}
          <div class="drawer-label">Linked checks</div>
          ${checksHtml}
        </div>
      </details>
    </div>
    <aside class="claim-margin">
      <div class="status-cluster">
        <span class="pill pill-status-${escapeHtml(status)}">${escapeHtml(statusLabel)}</span>
        <span class="pill pill-k" title="Independent disjoint supporting checks">K=${evaluated.predicates.K}</span>
        ${warningPillsHtml}
      </div>
      ${breakItHtml}
    </aside>
  </article>`;
}

function renderChangeDiffLinesHtml(
  change: TrackedChange,
  existing: EvaluatedClaim | undefined,
): string {
  const diffLines: string[] = [];
  switch (change.kind) {
    case "add-claim":
      if (change.proposedText !== undefined) {
        diffLines.push(
          `<div class="diff-line diff-add"><span class="diff-sign">+</span>${escapeHtml(change.proposedText)}</div>`,
        );
      }
      break;
    case "reword-claim":
      if (existing) {
        diffLines.push(
          `<div class="diff-line diff-del"><span class="diff-sign">-</span>${escapeHtml(existing.renderedText)}</div>`,
        );
      }
      if (change.proposedText !== undefined) {
        diffLines.push(
          `<div class="diff-line diff-add"><span class="diff-sign">+</span>${escapeHtml(change.proposedText)}</div>`,
        );
      }
      break;
    case "retire-claim":
      if (existing) {
        diffLines.push(
          `<div class="diff-line diff-del"><span class="diff-sign">-</span>${escapeHtml(existing.renderedText)}</div>`,
        );
      }
      diffLines.push(
        `<div class="diff-line diff-del"><span class="diff-sign">-</span>Retire claim <code>${escapeHtml(change.claimId)}</code></div>`,
      );
      break;
    case "remove-evidence":
      diffLines.push(
        `<div class="diff-line diff-del"><span class="diff-sign">-</span>Remove evidence check <code>${escapeHtml(change.targetCheckId ?? "")}</code> from claim <code>${escapeHtml(change.claimId)}</code></div>`,
      );
      break;
    case "reclassify-evidence":
      diffLines.push(
        `<div class="diff-line diff-add"><span class="diff-sign">+</span>Reclassify check <code>${escapeHtml(change.targetCheckId ?? "")}</code> on claim <code>${escapeHtml(change.claimId)}</code> to role <code>${escapeHtml(change.proposedRole ?? "")}</code></div>`,
      );
      break;
  }
  return diffLines.join("\n");
}

function renderPendingChangesHtml(
  pendingChanges: readonly TrackedChange[],
  claimsById: ReadonlyMap<string, EvaluatedClaim>,
): string {
  if (pendingChanges.length === 0) return "";
  const items = pendingChanges
    .map((change) => {
      const existing = claimsById.get(change.claimId);
      return `<div class="change-card">
        <div class="change-head">
          <span class="pill pill-warn">${escapeHtml(change.kind)}</span>
          <strong>${escapeHtml(change.claimId)}</strong>
          <span class="change-meta">proposed by ${escapeHtml(formatAuthor(change.authoredBy))}</span>
        </div>
        <div class="change-reason">${escapeHtml(change.reason)}</div>
        ${renderChangeDiffLinesHtml(change, existing)}
      </div>`;
    })
    .join("");

  return `<section class="pending-banner" aria-label="Pending tracked changes">
    <div class="pending-banner-title">Pending Tracked Changes (${pendingChanges.length})</div>
    ${items}
  </section>`;
}

function renderRejectedChangesHtml(
  rejectedChanges: readonly TrackedChange[],
  claimsById: ReadonlyMap<string, EvaluatedClaim>,
): string {
  if (rejectedChanges.length === 0) return "";
  const items = rejectedChanges
    .map((change) => {
      const existing = claimsById.get(change.claimId);
      const note = change.resolutionNote?.trim();
      const noteHtml =
        note !== undefined && note !== ""
          ? `<div class="change-reason"><strong>Rejected note:</strong> ${escapeHtml(note)}</div>`
          : "";
      return `<div class="change-card">
        <div class="change-head">
          <span class="pill pill-tone-danger">rejected</span>
          <span class="pill pill-neutral">${escapeHtml(change.kind)}</span>
          <strong>${escapeHtml(change.claimId)}</strong>
        </div>
        <div class="change-reason">${escapeHtml(change.reason)}</div>
        ${noteHtml}
        ${renderChangeDiffLinesHtml(change, existing)}
      </div>`;
    })
    .join("");

  return `<details class="rejected-section">
    <summary>Rejected Tracked Changes (${rejectedChanges.length})</summary>
    <div class="rejected-list">${items}</div>
  </details>`;
}

function renderFiguresGalleryHtml(
  checks: readonly Check[],
  figureUris: ReadonlyMap<string, string>,
): string {
  const figureChecks = checks.filter((c) => figureUris.has(c.id) || Boolean(c.result?.figurePath));
  if (figureChecks.length === 0) {
    return `<div class="empty-gallery">No figures have been generated or embedded for this draft yet.</div>`;
  }
  const cards = figureChecks
    .map((check) => {
      const uri = figureUris.get(check.id);
      const visualHtml = uri
        ? `<img src="${escapeHtml(uri)}" alt="${escapeHtml(check.title)}" class="figure-img"/>`
        : `<div class="figure-placeholder">Figure file: <code>${escapeHtml(check.result?.figurePath ?? "")}</code> (not embedded)</div>`;
      return `<figure class="gallery-card">
        <div class="gallery-visual">${visualHtml}</div>
        <figcaption class="gallery-caption">
          <div class="gallery-head">
            <span class="check-id">${escapeHtml(check.id)}</span>
            <span class="pill pill-neutral">${escapeHtml(formatEvidenceRoleLabel(check.role))}</span>
            <span class="pill pill-verdict-${escapeHtml(check.verdict)}">${escapeHtml(check.verdict)}</span>
          </div>
          <div class="gallery-title">${escapeHtml(check.title)}</div>
          <p class="gallery-summary">${escapeHtml(check.summary)}</p>
        </figcaption>
      </figure>`;
    })
    .join("");
  return `<div class="gallery-grid">${cards}</div>`;
}

export function renderDraftHtml(
  evaluated: EvaluatedProject,
  options?: RenderDraftHtmlOptions,
): string {
  const { project, claims, checkFreshness, pendingChanges, evaluatedAt } = evaluated;
  const activeClaims = claims.filter((item) => item.claim.retiredAt === undefined);
  const retiredClaims = claims.filter((item) => item.claim.retiredAt !== undefined);
  const rejectedChanges = project.trackedChanges.filter((change) => change.status === "rejected");
  const guidanceItems = project.guidance ?? [];

  const figureUris = new Map<string, string>();
  if (options?.embeddedFigures) {
    for (const [checkId, raw] of Object.entries(options.embeddedFigures)) {
      const safeUri = toSafeImageDataUri(raw);
      if (safeUri) {
        figureUris.set(checkId, safeUri);
      }
    }
  }

  const allChecks = Object.values(project.checks).sort((a, b) => a.id.localeCompare(b.id));
  const claimsById = new Map(claims.map((c) => [c.claim.id, c]));
  const sections = groupClaimsForDisplay(activeClaims);

  const claimsHtml =
    sections.length === 0
      ? `<p class="empty-state">No active claims recorded yet.</p>`
      : sections
          .map((section) => {
            if (section.kind === "competing-group") {
              const membersHtml = section.claims
                .map((member) => renderClaimCardHtml(member, project.checks, checkFreshness, figureUris))
                .join("");
              return `<section class="competing-group" data-competing-group="${escapeHtml(section.groupId)}">
                <div class="competing-header">Competing Explanations</div>
                <div class="competing-grid">${membersHtml}</div>
              </section>`;
            }
            return renderClaimCardHtml(section.claim, project.checks, checkFreshness, figureUris);
          })
          .join("");

  const ruledOutHtml =
    retiredClaims.length > 0
      ? `<details class="ruled-out-section" open>
          <summary>Ruled out (${retiredClaims.length})</summary>
          <div class="ruled-out-list">${retiredClaims
            .map((member) => renderClaimCardHtml(member, project.checks, checkFreshness, figureUris))
            .join("")}</div>
        </details>`
      : "";

  const guidanceHtml =
    guidanceItems.length > 0
      ? `<div class="guidance-box"><strong>Guidance:</strong><ul class="guidance-list">${guidanceItems
          .map((item) => `<li>${escapeHtml(item.text)}</li>`)
          .join("")}</ul></div>`
      : "";

  const scopeHtml =
    project.scopeNotes.trim().length > 0
      ? `<div class="scope-box"><strong>Scope:</strong> ${escapeHtml(project.scopeNotes.trim())}</div>`
      : "";

  const pendingHtml = renderPendingChangesHtml(pendingChanges, claimsById);
  const rejectedHtml = renderRejectedChangesHtml(rejectedChanges, claimsById);
  const galleryHtml = renderFiguresGalleryHtml(allChecks, figureUris);
  const figureCount = allChecks.filter((c) => figureUris.has(c.id) || Boolean(c.result?.figurePath)).length;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${escapeHtml(project.title)} — Living Results Draft</title>
<style>
  :root {
    --bg: #FAF9F6;
    --paper: #FFFFFF;
    --ink: #1F2937;
    --muted: #6B7280;
    --border: #E5E7EB;
    --blue: #0072B2;
    --green: #009E73;
    --vermilion: #D55E00;
    --orange: #E69F00;
    --sky: #56B4E9;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 32px 20px 64px;
    background: var(--bg);
    color: var(--ink);
    font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
    line-height: 1.55;
  }
  .sheet {
    max-width: 1080px;
    margin: 0 auto;
    background: var(--paper);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 36px 40px 44px;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
  }
  header.doc-head {
    border-bottom: 1px solid var(--border);
    padding-bottom: 18px;
    margin-bottom: 22px;
  }
  h1 {
    margin: 0 0 8px;
    font-family: Georgia, "Times New Roman", serif;
    font-size: 28px;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: var(--ink);
  }
  .doc-meta {
    font-size: 13px;
    color: var(--muted);
  }
  .question-box {
    margin: 16px 0 10px;
    padding: 12px 16px;
    background: #F8FAFC;
    border-left: 3px solid var(--blue);
    border-radius: 4px;
    font-size: 15px;
  }
  .scope-box, .guidance-box {
    margin: 8px 0 0;
    font-size: 13.5px;
    color: var(--muted);
  }
  .guidance-list {
    margin: 4px 0 0;
    padding-left: 18px;
  }
  /* JS-free accessible tab toggle */
  .tab-radio {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }
  .tab-bar {
    display: flex;
    gap: 8px;
    border-bottom: 1px solid var(--border);
    margin: 20px 0 24px;
  }
  .tab-label {
    padding: 8px 16px;
    font-size: 14px;
    font-weight: 600;
    color: var(--muted);
    cursor: pointer;
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
  }
  #tab-draft:checked ~ .tab-bar label[for="tab-draft"],
  #tab-figures:checked ~ .tab-bar label[for="tab-figures"] {
    color: var(--blue);
    border-bottom-color: var(--blue);
  }
  .tab-panel { display: none; }
  #tab-draft:checked ~ #panel-draft { display: block; }
  #tab-figures:checked ~ #panel-figures { display: block; }

  .pending-banner {
    background: #FFFDF5;
    border: 1px solid #F3D9A4;
    border-radius: 8px;
    padding: 14px 18px;
    margin-top: 24px;
  }
  .pending-banner-title {
    font-size: 13px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #9A5B00;
    margin-bottom: 10px;
  }
  .ruled-out-section, .rejected-section {
    margin-top: 22px;
    padding: 12px 16px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: #F9FAFB;
  }
  .ruled-out-section summary, .rejected-section summary {
    cursor: pointer;
    font-weight: 600;
    font-size: 13.5px;
    color: var(--muted);
  }
  .change-card {
    background: #FFFFFF;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px 12px;
    margin-top: 8px;
  }
  .change-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 13px;
  }
  .change-meta { color: var(--muted); font-size: 12px; }
  .change-reason { font-size: 13px; color: var(--ink); margin: 6px 0; }
  .diff-line {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12.5px;
    padding: 5px 8px;
    border-radius: 4px;
    margin-top: 4px;
  }
  .diff-del { background: #FEF2F2; color: #991B1B; }
  .diff-add { background: #ECFDF5; color: #065F46; }
  .diff-sign { font-weight: 700; margin-right: 6px; }

  .competing-group {
    border: 1px dashed #CBD5E1;
    border-radius: 8px;
    padding: 16px;
    margin-bottom: 20px;
    background: #FCFCFD;
  }
  .competing-header {
    font-size: 12.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    margin-bottom: 12px;
  }
  .competing-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
    gap: 16px;
  }
  .competing-grid .claim-row {
    grid-template-columns: 1fr;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 14px 16px;
    background: var(--paper);
    margin-bottom: 0;
  }

  .claim-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 270px;
    gap: 24px;
    padding: 18px 0;
    border-bottom: 1px solid var(--border);
  }
  .claim-id-line {
    display: flex;
    gap: 10px;
    align-items: baseline;
    margin-bottom: 6px;
  }
  .claim-id {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
  }
  .claim-author { font-size: 12px; color: var(--muted); }
  .claim-prose {
    margin: 0 0 6px;
    font-family: Georgia, "Times New Roman", serif;
    font-size: 17px;
    line-height: 1.6;
  }
  .claim-why {
    margin: 0 0 10px;
    font-size: 13px;
    color: var(--muted);
  }
  .claim-margin {
    border-left: 2px solid var(--border);
    padding-left: 14px;
    font-size: 12.5px;
  }
  .status-cluster {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 8px;
  }
  .margin-notes {
    margin: 6px 0 0;
    padding-left: 16px;
    color: #374151;
  }
  .margin-notes li { margin-bottom: 4px; }

  .pill {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.03em;
    line-height: 1.5;
  }
  .pill-status-contradicted { background: #FDECEC; color: #B42318; border: 1px solid #F5C2C0; }
  .pill-status-stale { background: #FEF3C7; color: #92400E; border: 1px solid #FCD34D; }
  .pill-status-fragile { background: #FFF1E6; color: #B54708; border: 1px solid #FDBA74; }
  .pill-status-replicated { background: #E6F7F1; color: #007253; border: 1px solid #8CD9C0; }
  .pill-status-observed { background: #E8F4FA; color: #005C8F; border: 1px solid #9BD1EC; }
  .pill-status-untested { background: #F3F4F6; color: #4B5563; border: 1px solid #D1D5DB; }
  .pill-k { background: #F1F5F9; color: #0F172A; border: 1px solid #CBD5E1; }
  .pill-tone-warn, .pill-warn { background: #FEF3C7; color: #92400E; }
  .pill-tone-danger { background: #FDECEC; color: #B42318; }
  .pill-tone-ok { background: #E6F7F1; color: #007253; }
  .pill-tone-neutral, .pill-neutral { background: #F3F4F6; color: #374151; }
  .pill-verdict-supports { background: #E6F7F1; color: #007253; }
  .pill-verdict-contradicts { background: #FDECEC; color: #B42318; }
  .pill-verdict-fragile { background: #FFF1E6; color: #B54708; }
  .pill-verdict-inconclusive { background: #F3F4F6; color: #4B5563; }
  .pill-verdict-failed { background: #FDECEC; color: #B42318; }
  .pill-verdict-stale { background: #FEF3C7; color: #92400E; }

  .inline-alert {
    font-size: 12.5px;
    padding: 6px 10px;
    border-radius: 5px;
    margin: 6px 0;
  }
  .alert-danger { background: #FEF2F2; color: #991B1B; border: 1px solid #FECACA; }
  .alert-warn { background: #FFFBEB; color: #92400E; border: 1px solid #FDE68A; }

  details.evidence-drawer {
    margin-top: 8px;
    font-size: 13px;
  }
  details.evidence-drawer summary {
    cursor: pointer;
    color: var(--blue);
    font-weight: 600;
    user-select: none;
  }
  .drawer-body {
    margin-top: 10px;
    padding: 12px 14px;
    background: #F9FAFB;
    border: 1px solid var(--border);
    border-radius: 6px;
  }
  .drawer-label {
    font-size: 11.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    margin: 8px 0 6px;
  }
  .bindings-list {
    margin: 0 0 8px;
    padding-left: 18px;
    font-size: 12.5px;
  }
  .check-item {
    background: #FFFFFF;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px 12px;
    margin-top: 8px;
  }
  .check-head {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
    margin-bottom: 4px;
  }
  .check-id {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    font-weight: 700;
    color: var(--blue);
  }
  .check-title { font-weight: 600; }
  .check-summary { margin: 4px 0 6px; font-size: 13px; }
  .check-meta { font-size: 12px; color: var(--muted); margin-top: 4px; }
  .metric-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
  }
  .metric-chip {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11.5px;
    background: #F3F4F6;
    padding: 2px 6px;
    border-radius: 4px;
  }
  .metric-key { color: var(--muted); }
  .passage-quote {
    margin: 6px 0;
    padding: 6px 10px;
    border-left: 2px solid #CBD5E1;
    background: #F8FAFC;
    font-style: italic;
    font-size: 12.5px;
  }
  .passage-quote footer { font-style: normal; color: var(--muted); margin-top: 4px; }
  .inline-figure { margin-top: 8px; }
  .figure-img {
    display: block;
    max-width: 100%;
    height: auto;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: #FFFFFF;
  }

  .gallery-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(420px, 1fr));
    gap: 20px;
  }
  .gallery-card {
    margin: 0;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: #FFFFFF;
    overflow: hidden;
  }
  .gallery-visual {
    padding: 12px;
    background: #FAFAFA;
    border-bottom: 1px solid var(--border);
  }
  .gallery-caption { padding: 12px 14px; }
  .gallery-head {
    display: flex;
    gap: 6px;
    align-items: center;
    flex-wrap: wrap;
    margin-bottom: 6px;
  }
  .gallery-title { font-weight: 600; font-size: 14px; margin-bottom: 4px; }
  .gallery-summary { margin: 0; font-size: 12.5px; color: var(--muted); }
  .figure-placeholder, .empty-gallery, .empty-state {
    padding: 20px;
    text-align: center;
    color: var(--muted);
    font-size: 13.5px;
  }

  @media (max-width: 860px) {
    .sheet { padding: 20px; }
    .claim-row { grid-template-columns: 1fr; }
    .claim-margin { border-left: none; border-top: 1px solid var(--border); padding-left: 0; padding-top: 10px; }
    .gallery-grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
  <main class="sheet">
    <header class="doc-head">
      <h1>${escapeHtml(project.title)}</h1>
      <div class="doc-meta">Evaluated ${escapeHtml(evaluatedAt)} &middot; ${activeClaims.length} claim${activeClaims.length === 1 ? "" : "s"}${retiredClaims.length > 0 ? ` &middot; ${retiredClaims.length} ruled out` : ""} &middot; ${allChecks.length} check${allChecks.length === 1 ? "" : "s"} &middot; ${pendingChanges.length} pending change${pendingChanges.length === 1 ? "" : "s"}</div>
      <div class="question-box"><strong>Question:</strong> ${escapeHtml(project.question)}</div>
      ${guidanceHtml}
      ${scopeHtml}
    </header>

    <input class="tab-radio" type="radio" name="dd-view-tab" id="tab-draft" checked/>
    <input class="tab-radio" type="radio" name="dd-view-tab" id="tab-figures"/>
    <nav class="tab-bar" aria-label="View switch">
      <label class="tab-label" for="tab-draft">Draft</label>
      <label class="tab-label" for="tab-figures">Figures Gallery (${figureCount})</label>
    </nav>

    <section class="tab-panel" id="panel-draft">
      ${claimsHtml}
      ${ruledOutHtml}
      ${pendingHtml}
      ${rejectedHtml}
    </section>

    <section class="tab-panel" id="panel-figures">
      ${galleryHtml}
    </section>
  </main>
</body>
</html>
`;
}

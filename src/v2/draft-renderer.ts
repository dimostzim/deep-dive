// Living Results Draft renderer (Markdown + self-contained XSS-safe HTML) for Deep Dive v2.

import { Buffer } from "node:buffer";
import type {
  AuthorStamp,
  Check,
  CheckFreshness,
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

const SAFE_IMAGE_DATA_URI = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/;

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
  if (claim.controlPassed === true) {
    warnings.push({ label: "control passed", tone: "ok" });
  } else if (claim.controlPassed === false) {
    warnings.push({ label: "control failed", tone: "danger" });
  }
  if (claim.isCompeting) {
    warnings.push({ label: "competing", tone: "neutral" });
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
    const encoded = Buffer.from(trimmed, "utf8").toString("base64");
    return `data:image/svg+xml;base64,${encoded}`;
  }
  return null;
}

function renderClaimMarkdownBlock(evaluated: EvaluatedClaim, headingPrefix: string): string[] {
  const lines: string[] = [];
  const statusTag = STATUS_LABELS[evaluated.primaryStatus];
  const warnings = collectOrthogonalWarnings(evaluated).map((w) => w.label);
  const badgeParts = [`[${statusTag}]`, `K=${evaluated.predicates.K}`, ...warnings.map((w) => `[${w}]`)];
  lines.push(`${headingPrefix} ${sanitizeMarkdownInline(evaluated.claim.id)} — ${badgeParts.join(" ")}`);
  lines.push("");
  lines.push(sanitizeMarkdownInline(evaluated.renderedText));
  lines.push("");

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
  if (evaluated.claim.evidence.length > 0) {
    const links = evaluated.claim.evidence.map((link) => {
      const dir = link.direction === "opposite" ? ", opposite" : "";
      return `${formatMarkdownCodeSpan(link.checkId)} (${sanitizeMarkdownInline(link.role)}${dir})`;
    });
    lines.push(`- **Linked checks:** ${links.join(", ")}`);
  }
  lines.push("");
  return lines;
}

function renderPendingChangeMarkdown(change: TrackedChange, claimsById: ReadonlyMap<string, EvaluatedClaim>): string {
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
  return parts.join("\n");
}

export function renderDraftMarkdown(evaluated: EvaluatedProject): string {
  const { project, claims, checkFreshness, pendingChanges, evaluatedAt } = evaluated;
  const lines: string[] = [];

  lines.push(`# ${sanitizeMarkdownInline(project.title)}`);
  lines.push("");
  lines.push(
    `_Evaluated: ${sanitizeMarkdownInline(evaluatedAt)} | Claims: ${claims.length} | Checks: ${Object.keys(project.checks).length} | Pending changes: ${pendingChanges.length}_`,
  );
  lines.push("");

  lines.push("## Question");
  lines.push("");
  lines.push(sanitizeMarkdownInline(project.question));
  lines.push("");

  if (project.scopeNotes.trim().length > 0) {
    lines.push("## Scope Notes");
    lines.push("");
    lines.push(sanitizeMarkdownInline(project.scopeNotes));
    lines.push("");
  }

  lines.push("## Claims");
  lines.push("");
  if (claims.length === 0) {
    lines.push("_No claims recorded yet._");
    lines.push("");
  } else {
    const sections = groupClaimsForDisplay(claims);
    for (const section of sections) {
      if (section.kind === "competing-group") {
        lines.push(`### Competing Claims (${formatMarkdownCodeSpan(section.groupId)})`);
        lines.push("");
        for (const member of section.claims) {
          lines.push(...renderClaimMarkdownBlock(member, "####"));
        }
      } else {
        lines.push(...renderClaimMarkdownBlock(section.claim, "###"));
      }
    }
  }

  if (pendingChanges.length > 0) {
    const claimsById = new Map(claims.map((c) => [c.claim.id, c]));
    lines.push("## Pending Tracked Changes");
    lines.push("");
    for (const change of pendingChanges) {
      lines.push(renderPendingChangeMarkdown(change, claimsById));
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

  const warningPillsHtml = warnings
    .map((w) => `<span class="pill pill-tone-${w.tone}">${escapeHtml(w.label)}</span>`)
    .join("");

  const breakItHtml =
    evaluated.breakItSummaries.length > 0
      ? `<ul class="margin-notes">${evaluated.breakItSummaries
          .map((line) => `<li><strong>Break-It:</strong> ${escapeHtml(line)}</li>`)
          .join("")}</ul>`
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
      <p class="claim-prose">${escapeHtml(evaluated.renderedText)}</p>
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

function renderPendingChangesHtml(
  pendingChanges: readonly TrackedChange[],
  claimsById: ReadonlyMap<string, EvaluatedClaim>,
): string {
  if (pendingChanges.length === 0) return "";
  const items = pendingChanges
    .map((change) => {
      const existing = claimsById.get(change.claimId);
      const diffLines: string[] = [];
      switch (change.kind) {
        case "add-claim":
          if (change.proposedText !== undefined) {
            diffLines.push(`<div class="diff-line diff-add"><span class="diff-sign">+</span>${escapeHtml(change.proposedText)}</div>`);
          }
          break;
        case "reword-claim":
          if (existing) {
            diffLines.push(`<div class="diff-line diff-del"><span class="diff-sign">-</span>${escapeHtml(existing.renderedText)}</div>`);
          }
          if (change.proposedText !== undefined) {
            diffLines.push(`<div class="diff-line diff-add"><span class="diff-sign">+</span>${escapeHtml(change.proposedText)}</div>`);
          }
          break;
        case "retire-claim":
          if (existing) {
            diffLines.push(`<div class="diff-line diff-del"><span class="diff-sign">-</span>${escapeHtml(existing.renderedText)}</div>`);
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
      return `<div class="change-card">
        <div class="change-head">
          <span class="pill pill-warn">${escapeHtml(change.kind)}</span>
          <strong>${escapeHtml(change.claimId)}</strong>
          <span class="change-meta">proposed by ${escapeHtml(formatAuthor(change.authoredBy))}</span>
        </div>
        <div class="change-reason">${escapeHtml(change.reason)}</div>
        ${diffLines.join("\n")}
      </div>`;
    })
    .join("");

  return `<section class="pending-banner" aria-label="Pending tracked changes">
    <div class="pending-banner-title">Pending Tracked Changes (${pendingChanges.length})</div>
    ${items}
  </section>`;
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
            <span class="pill pill-neutral">${escapeHtml(check.role)}</span>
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
  const sections = groupClaimsForDisplay(claims);

  const claimsHtml =
    sections.length === 0
      ? `<p class="empty-state">No claims recorded yet.</p>`
      : sections
          .map((section) => {
            if (section.kind === "competing-group") {
              const membersHtml = section.claims
                .map((member) => renderClaimCardHtml(member, project.checks, checkFreshness, figureUris))
                .join("");
              return `<section class="competing-group" data-competing-group="${escapeHtml(section.groupId)}">
                <div class="competing-header">Competing Explanations · <code>${escapeHtml(section.groupId)}</code></div>
                <div class="competing-grid">${membersHtml}</div>
              </section>`;
            }
            return renderClaimCardHtml(section.claim, project.checks, checkFreshness, figureUris);
          })
          .join("");

  const scopeHtml =
    project.scopeNotes.trim().length > 0
      ? `<div class="scope-box"><strong>Scope:</strong> ${escapeHtml(project.scopeNotes.trim())}</div>`
      : "";

  const pendingHtml = renderPendingChangesHtml(pendingChanges, claimsById);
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
  .scope-box {
    margin: 8px 0 0;
    font-size: 13.5px;
    color: var(--muted);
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
    margin-bottom: 24px;
  }
  .pending-banner-title {
    font-size: 13px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #9A5B00;
    margin-bottom: 10px;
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
    margin: 0 0 10px;
    font-family: Georgia, "Times New Roman", serif;
    font-size: 17px;
    line-height: 1.6;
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
      <div class="doc-meta">Evaluated ${escapeHtml(evaluatedAt)} &middot; ${claims.length} claim${claims.length === 1 ? "" : "s"} &middot; ${allChecks.length} check${allChecks.length === 1 ? "" : "s"} &middot; ${pendingChanges.length} pending change${pendingChanges.length === 1 ? "" : "s"}</div>
      <div class="question-box"><strong>Question:</strong> ${escapeHtml(project.question)}</div>
      ${scopeHtml}
    </header>

    <input class="tab-radio" type="radio" name="dd-view-tab" id="tab-draft" checked/>
    <input class="tab-radio" type="radio" name="dd-view-tab" id="tab-figures"/>
    <nav class="tab-bar" aria-label="View switch">
      <label class="tab-label" for="tab-draft">Draft</label>
      <label class="tab-label" for="tab-figures">Figures Gallery (${figureCount})</label>
    </nav>

    <section class="tab-panel" id="panel-draft">
      ${pendingHtml}
      ${claimsHtml}
    </section>

    <section class="tab-panel" id="panel-figures">
      ${galleryHtml}
    </section>
  </main>
</body>
</html>
`;
}

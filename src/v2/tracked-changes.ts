// Trust-asymmetric tracked changes, append-only agent evidence, and briefing diff computation.

import { randomBytes } from "node:crypto";
import { computeSupersededCheckIdsForClaim, evaluateProject } from "./evaluator.ts";
import { parseValueRefs, resolveClaimText } from "./live-values.ts";
import {
  assertValidId,
  DEFAULT_QUESTION_ID,
  getClaimQuestionIds,
  getNormalizedProjectQuestions,
  isCorruptCheckPlaceholder,
  syncPrimaryQuestionMirrors,
  validateCheck,
  validateClaim,
  validateMetricPrediction,
} from "./store.ts";
import type {
  ActorKind,
  BriefingDiff,
  Check,
  CheckFreshness,
  CheckRole,
  Claim,
  ClaimEvidenceLink,
  ClaimRelevanceRole,
  ClaimStatusTransition,
  DraftProject,
  EvaluatedProject,
  EvidenceDirection,
  MetricPrediction,
  ProjectGuidanceItem,
  TrackedChange,
  TrackedChangeKind,
} from "./types.ts";

const VALID_ACTORS: ReadonlySet<string> = new Set<ActorKind>(["scientist", "agent"]);
const VALID_ROLES: ReadonlySet<string> = new Set<CheckRole>(["primary", "replication", "control", "break-it", "context"]);
const VALID_DIRECTIONS: ReadonlySet<string> = new Set<EvidenceDirection>(["same", "opposite"]);
const VALID_RELEVANCE_ROLES: ReadonlySet<string> = new Set<ClaimRelevanceRole>([
  "direct",
  "limitation",
  "alternative",
  "background",
]);
const VALID_CHANGE_KINDS: ReadonlySet<string> = new Set<TrackedChangeKind>([
  "add-claim",
  "reword-claim",
  "retire-claim",
  "remove-evidence",
  "reclassify-evidence",
]);

export class TrackedChangeConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrackedChangeConflictError";
  }
}

export interface AcceptChangeOptions {
  staleCheckIds?: ReadonlySet<string>;
}

export interface AppendCheckLink {
  claimId: string;
  role?: CheckRole;
  direction?: EvidenceDirection;
  predicts?: MetricPrediction;
}

export interface ProposeChangeInput {
  id: string;
  kind: TrackedChangeKind;
  claimId: string;
  proposedText?: string;
  proposedEvidence?: ClaimEvidenceLink[];
  proposedCompetingGroupId?: string;
  proposedRefinedFrom?: string;
  proposedExplainsClaimId?: string;
  proposedRelatedClaimIds?: string[];
  proposedMechanismColumn?: string;
  proposedNeedsData?: string;
  proposedRelevanceRole?: ClaimRelevanceRole;
  proposedRelevanceNote?: string;
  targetCheckId?: string;
  proposedRole?: CheckRole;
  reason: string;
  agentProgram?: string;
  model?: string;
}

export interface BriefingDiffMeta {
  elapsedMs?: number;
  stopReason?: string;
}

function assertScientistActor(actor: ActorKind, action: string): void {
  if (actor !== "scientist") {
    throw new Error(`Permission denied: only a scientist may ${action} (got actor "${String(actor)}")`);
  }
}

function assertValidActor(actor: ActorKind): void {
  if (!VALID_ACTORS.has(actor)) {
    throw new Error(`Invalid actor "${String(actor)}"`);
  }
}

function assertForbiddenProposalFields(
  proposal: ProposeChangeInput,
  forbidden: ReadonlyArray<keyof ProposeChangeInput>,
): void {
  for (const field of forbidden) {
    if (proposal[field] !== undefined) {
      throw new Error(`${proposal.kind} proposal must not specify ${field}`);
    }
  }
}

/**
 * Create-only check insertion and append-only evidence linking for autonomous agents.
 * Existing checks and existing evidence links can never be overwritten, removed, or reclassified.
 */
export function appendAgentCheck(
  project: DraftProject,
  check: Check,
  links: readonly AppendCheckLink[],
  nowIso?: string,
): DraftProject {
  if (typeof check !== "object" || check === null || Array.isArray(check)) {
    throw new Error("check must be an object");
  }
  const clonedCheck = structuredClone(check);
  // Agent-generated checks may never set refutesClaimOnFailure: true (scientist-only privilege).
  const { refutesClaimOnFailure: rawRefutes, ...clonedWithoutRefutes } = clonedCheck;
  const stampedCheck: Check = {
    ...clonedWithoutRefutes,
    ...(rawRefutes === false ? { refutesClaimOnFailure: false } : {}),
    authoredBy:
      typeof clonedCheck.authoredBy === "object" && clonedCheck.authoredBy !== null && !Array.isArray(clonedCheck.authoredBy)
        ? { ...clonedCheck.authoredBy, actor: "agent" }
        : { actor: "agent" },
  };
  validateCheck(stampedCheck);

  if (Object.hasOwn(project.checks, stampedCheck.id)) {
    throw new Error(`Check "${stampedCheck.id}" already exists; appendAgentCheck is create-only`);
  }

  const claimsById = new Map(project.claims.map((c) => [c.id, c]));
  const linksByClaimId = new Map<string, ClaimEvidenceLink>();

  for (const link of links) {
    assertValidId(link.claimId, "link.claimId");
    const targetClaim = claimsById.get(link.claimId);
    if (!targetClaim) {
      throw new Error(`Cannot link check "${stampedCheck.id}" to non-existent claim "${link.claimId}"`);
    }
    if (targetClaim.retiredAt !== undefined) {
      throw new Error(`Cannot link check "${stampedCheck.id}" to retired claim "${link.claimId}"`);
    }
    if (targetClaim.evidence.some((existing) => existing.checkId === stampedCheck.id)) {
      throw new Error(`Claim "${link.claimId}" already links check "${stampedCheck.id}"`);
    }
    if (linksByClaimId.has(link.claimId)) {
      throw new Error(`Duplicate evidence link target claim "${link.claimId}" for check "${stampedCheck.id}"`);
    }
    const role = link.role ?? stampedCheck.role;
    if (!VALID_ROLES.has(role)) {
      throw new Error(`Invalid link role "${String(role)}"`);
    }
    if (link.direction !== undefined && !VALID_DIRECTIONS.has(link.direction)) {
      throw new Error(`Invalid link direction "${String(link.direction)}"`);
    }
    let validatedPredicts: MetricPrediction | undefined;
    if (link.predicts !== undefined) {
      validatedPredicts = validateMetricPrediction(link.predicts, `link("${link.claimId}").predicts`);
      if (link.direction === "opposite") {
        throw new Error(`Link for claim "${link.claimId}" cannot specify both predicts and direction="opposite"`);
      }
    }
    linksByClaimId.set(link.claimId, {
      checkId: stampedCheck.id,
      role,
      ...(link.direction !== undefined ? { direction: link.direction } : {}),
      ...(validatedPredicts !== undefined ? { predicts: validatedPredicts } : {}),
    });
  }

  const now = nowIso ?? new Date().toISOString();
  const nextClaims = project.claims.map((claim) => {
    const addition = linksByClaimId.get(claim.id);
    if (!addition) return claim;
    return {
      ...claim,
      evidence: [...claim.evidence, addition],
      updatedAt: now,
    };
  });

  return {
    ...project,
    checks: {
      ...project.checks,
      [stampedCheck.id]: stampedCheck,
    },
    claims: nextClaims,
    updatedAt: now,
  };
}

/**
 * Records a pending TrackedChange without mutating accepted claims.
 */
export function proposeChange(
  project: DraftProject,
  proposal: ProposeChangeInput,
  actor: ActorKind,
  nowIso?: string,
): DraftProject {
  assertValidActor(actor);
  assertValidId(proposal.id, "proposal.id");
  assertValidId(proposal.claimId, "proposal.claimId");

  if (!VALID_CHANGE_KINDS.has(proposal.kind)) {
    throw new Error(`Invalid tracked change kind "${String(proposal.kind)}"`);
  }
  if (typeof proposal.reason !== "string" || proposal.reason.trim().length === 0) {
    throw new Error("Tracked change reason must be a non-empty string");
  }
  if (project.trackedChanges.some((existing) => existing.id === proposal.id)) {
    throw new Error(`Tracked change ID "${proposal.id}" already exists`);
  }

  const existingClaim = project.claims.find((c) => c.id === proposal.claimId);

  let normalizedRelatedClaimIds: string[] | undefined;
  const validateCausalFields = (): void => {
    if (proposal.proposedExplainsClaimId !== undefined) {
      const explainedId = assertValidId(proposal.proposedExplainsClaimId, "proposal.proposedExplainsClaimId");
      if (explainedId === proposal.claimId) {
        throw new Error(`${proposal.kind} proposal proposedExplainsClaimId cannot equal claimId "${proposal.claimId}"`);
      }
    }
    if (proposal.proposedRelatedClaimIds !== undefined) {
      if (!Array.isArray(proposal.proposedRelatedClaimIds)) {
        throw new Error(`${proposal.kind} proposal proposedRelatedClaimIds must be an array`);
      }
      const seen = new Set<string>();
      const parsed: string[] = [];
      for (let idx = 0; idx < proposal.proposedRelatedClaimIds.length; idx += 1) {
        const relId = assertValidId(
          proposal.proposedRelatedClaimIds[idx],
          `proposal.proposedRelatedClaimIds[${idx}]`,
        );
        if (relId === proposal.claimId) {
          throw new Error(
            `${proposal.kind} proposal proposedRelatedClaimIds cannot equal claimId "${proposal.claimId}"`,
          );
        }
        if (!seen.has(relId)) {
          seen.add(relId);
          parsed.push(relId);
        }
      }
      if (parsed.length > 0) {
        normalizedRelatedClaimIds = parsed;
      }
    }
    if (proposal.proposedMechanismColumn !== undefined) {
      if (typeof proposal.proposedMechanismColumn !== "string" || proposal.proposedMechanismColumn.trim().length === 0) {
        throw new Error(`${proposal.kind} proposal proposedMechanismColumn must be a non-empty string`);
      }
    }
    if (proposal.proposedNeedsData !== undefined) {
      if (typeof proposal.proposedNeedsData !== "string") {
        throw new Error(`${proposal.kind} proposal proposedNeedsData must be a string`);
      }
      const isClearOnReword = proposal.kind === "reword-claim" && proposal.proposedNeedsData === "";
      if (!isClearOnReword && proposal.proposedNeedsData.trim().length === 0) {
        throw new Error(`${proposal.kind} proposal proposedNeedsData must be a non-empty string`);
      }
    }
    if (
      proposal.proposedRelevanceRole !== undefined &&
      (typeof proposal.proposedRelevanceRole !== "string" || !VALID_RELEVANCE_ROLES.has(proposal.proposedRelevanceRole))
    ) {
      throw new Error(
        `Invalid ${proposal.kind} proposal proposedRelevanceRole "${String(proposal.proposedRelevanceRole)}"`,
      );
    }
    if (proposal.proposedRelevanceNote !== undefined && typeof proposal.proposedRelevanceNote !== "string") {
      throw new Error(`${proposal.kind} proposal proposedRelevanceNote must be a string`);
    }
  };

  if (proposal.kind === "add-claim") {
    assertForbiddenProposalFields(proposal, ["targetCheckId", "proposedRole"]);
    if (existingClaim) {
      throw new Error(`Cannot propose add-claim for existing claim "${proposal.claimId}"`);
    }
    if (typeof proposal.proposedText !== "string" || proposal.proposedText.trim().length === 0) {
      throw new Error("add-claim proposal requires non-empty proposedText");
    }
    if (proposal.proposedCompetingGroupId !== undefined) {
      assertValidId(proposal.proposedCompetingGroupId, "proposal.proposedCompetingGroupId");
    }
    validateCausalFields();
    if (proposal.proposedRefinedFrom !== undefined) {
      const parentId = assertValidId(proposal.proposedRefinedFrom, "proposal.proposedRefinedFrom");
      if (parentId === proposal.claimId) {
        throw new Error(`add-claim proposal proposedRefinedFrom cannot equal claimId "${proposal.claimId}"`);
      }
      const parentClaim = project.claims.find((c) => c.id === parentId);
      if (!parentClaim) {
        throw new Error(`add-claim proposal proposedRefinedFrom references non-existent claim "${parentId}"`);
      }
      if (parentClaim.refinedFrom !== undefined) {
        const evaluatedParent = evaluateProject(project).claims.find((c) => c.claim.id === parentId);
        if (!evaluatedParent || !evaluatedParent.predicates.S) {
          throw new Error(
            `Cannot refine claim "${parentId}" again until it has disjoint supporting data`,
          );
        }
      }
    }
    if (proposal.proposedEvidence !== undefined) {
      const seen = new Set<string>();
      for (const link of proposal.proposedEvidence) {
        assertValidId(link.checkId, "proposedEvidence.checkId");
        if (seen.has(link.checkId)) {
          throw new Error(`Duplicate checkId "${link.checkId}" in proposedEvidence`);
        }
        seen.add(link.checkId);
        if (!VALID_ROLES.has(link.role)) {
          throw new Error(`Invalid role "${String(link.role)}" in proposedEvidence`);
        }
        if (link.direction !== undefined && !VALID_DIRECTIONS.has(link.direction)) {
          throw new Error(`Invalid direction "${String(link.direction)}" in proposedEvidence`);
        }
        if (link.predicts !== undefined) {
          validateMetricPrediction(link.predicts, `proposedEvidence("${link.checkId}").predicts`);
          if (link.direction === "opposite") {
            throw new Error(`proposedEvidence("${link.checkId}") cannot specify both predicts and direction="opposite"`);
          }
        }
      }
    }
  } else {
    if (!existingClaim) {
      throw new Error(`Cannot propose ${proposal.kind} for non-existent claim "${proposal.claimId}"`);
    }
    if (existingClaim.retiredAt !== undefined) {
      throw new Error(`Cannot propose ${proposal.kind}: claim "${proposal.claimId}" is already retired`);
    }
    if (proposal.kind === "reword-claim") {
      assertForbiddenProposalFields(proposal, ["proposedEvidence", "proposedRefinedFrom", "targetCheckId", "proposedRole"]);
      if (typeof proposal.proposedText !== "string" || proposal.proposedText.trim().length === 0) {
        throw new Error("reword-claim proposal requires non-empty proposedText");
      }
      if (proposal.proposedCompetingGroupId !== undefined) {
        assertValidId(proposal.proposedCompetingGroupId, "proposal.proposedCompetingGroupId");
      }
      validateCausalFields();
    } else if (proposal.kind === "retire-claim") {
      assertForbiddenProposalFields(proposal, [
        "proposedText",
        "proposedEvidence",
        "proposedCompetingGroupId",
        "proposedRefinedFrom",
        "proposedExplainsClaimId",
        "proposedRelatedClaimIds",
        "proposedMechanismColumn",
        "proposedNeedsData",
        "proposedRelevanceRole",
        "proposedRelevanceNote",
        "targetCheckId",
        "proposedRole",
      ]);
      if (existingClaim.retiredAt !== undefined) {
        throw new Error(`Cannot propose retire-claim: claim "${proposal.claimId}" is already retired`);
      }
    } else if (proposal.kind === "remove-evidence") {
      assertForbiddenProposalFields(proposal, [
        "proposedText",
        "proposedEvidence",
        "proposedCompetingGroupId",
        "proposedRefinedFrom",
        "proposedExplainsClaimId",
        "proposedRelatedClaimIds",
        "proposedMechanismColumn",
        "proposedNeedsData",
        "proposedRelevanceRole",
        "proposedRelevanceNote",
        "proposedRole",
      ]);
      const targetCheckId = assertValidId(proposal.targetCheckId, "proposal.targetCheckId");
      if (!existingClaim.evidence.some((e) => e.checkId === targetCheckId)) {
        throw new Error(`Claim "${existingClaim.id}" has no linked check "${targetCheckId}" to remove`);
      }
    } else if (proposal.kind === "reclassify-evidence") {
      assertForbiddenProposalFields(proposal, [
        "proposedText",
        "proposedEvidence",
        "proposedCompetingGroupId",
        "proposedRefinedFrom",
        "proposedExplainsClaimId",
        "proposedRelatedClaimIds",
        "proposedMechanismColumn",
        "proposedNeedsData",
        "proposedRelevanceRole",
        "proposedRelevanceNote",
      ]);
      const targetCheckId = assertValidId(proposal.targetCheckId, "proposal.targetCheckId");
      if (!existingClaim.evidence.some((e) => e.checkId === targetCheckId)) {
        throw new Error(`Claim "${existingClaim.id}" has no linked check "${targetCheckId}" to reclassify`);
      }
      if (proposal.proposedRole === undefined || !VALID_ROLES.has(proposal.proposedRole)) {
        throw new Error(`reclassify-evidence proposal requires valid proposedRole (got "${String(proposal.proposedRole)}")`);
      }
    }
  }

  const now = nowIso ?? new Date().toISOString();
  const change: TrackedChange = {
    id: proposal.id,
    kind: proposal.kind,
    claimId: proposal.claimId,
    ...(proposal.proposedText !== undefined ? { proposedText: proposal.proposedText } : {}),
    ...(proposal.proposedEvidence !== undefined ? { proposedEvidence: structuredClone(proposal.proposedEvidence) } : {}),
    ...(proposal.proposedCompetingGroupId !== undefined ? { proposedCompetingGroupId: proposal.proposedCompetingGroupId } : {}),
    ...(proposal.proposedRefinedFrom !== undefined ? { proposedRefinedFrom: proposal.proposedRefinedFrom } : {}),
    ...(proposal.proposedExplainsClaimId !== undefined ? { proposedExplainsClaimId: proposal.proposedExplainsClaimId } : {}),
    ...(normalizedRelatedClaimIds !== undefined && normalizedRelatedClaimIds.length > 0
      ? { proposedRelatedClaimIds: normalizedRelatedClaimIds }
      : {}),
    ...(proposal.proposedMechanismColumn !== undefined ? { proposedMechanismColumn: proposal.proposedMechanismColumn.trim() } : {}),
    ...(proposal.proposedNeedsData !== undefined ? { proposedNeedsData: proposal.proposedNeedsData.trim() } : {}),
    ...(proposal.proposedRelevanceRole !== undefined ? { proposedRelevanceRole: proposal.proposedRelevanceRole } : {}),
    ...(proposal.proposedRelevanceNote !== undefined && proposal.proposedRelevanceNote.trim().length > 0
      ? { proposedRelevanceNote: proposal.proposedRelevanceNote.trim() }
      : {}),
    ...(proposal.targetCheckId !== undefined ? { targetCheckId: proposal.targetCheckId } : {}),
    ...(proposal.proposedRole !== undefined ? { proposedRole: proposal.proposedRole } : {}),
    reason: proposal.reason,
    status: "pending",
    authoredBy: {
      actor,
      ...(proposal.agentProgram !== undefined ? { agentProgram: proposal.agentProgram } : {}),
      ...(proposal.model !== undefined ? { model: proposal.model } : {}),
    },
    createdAt: now,
  };

  return {
    ...project,
    trackedChanges: [...project.trackedChanges, change],
    updatedAt: now,
  };
}

/**
 * Returns true when `proposedText` retains every live `{{checkId:metric}}` value reference from
 * `existingText` that points to a still-linked non-failed check.
 */
export function preservesExistingLiveRefs(
  existingText: string,
  proposedText: string,
  linkedCheckIds: ReadonlySet<string>,
  checks: Readonly<Record<string, Check>>,
): boolean {
  const existingRefs = parseValueRefs(existingText).refs;
  if (existingRefs.length === 0) return true;
  const proposedRefs = parseValueRefs(proposedText).refs;
  const proposedRefKeys = new Set(proposedRefs.map((r) => `${r.checkId}:${r.key}`));
  for (const ref of existingRefs) {
    if (!linkedCheckIds.has(ref.checkId)) {
      continue;
    }
    const check = Object.hasOwn(checks, ref.checkId) ? checks[ref.checkId] : undefined;
    if (!check || (check.verdict === "failed" && !isCorruptCheckPlaceholder(check))) {
      continue;
    }
    if (!proposedRefKeys.has(`${ref.checkId}:${ref.key}`)) {
      return false;
    }
  }
  return true;
}

export interface LiveRefMigrationOptions {
  /**
   * When provided (e.g. newly staged checks during Finding Detail Ask or newly added checks
   * during a run), only replacement checks in this set count as migration targets.
   */
  replacementCheckIds?: ReadonlySet<string>;
  /**
   * Optional role map from `claim.evidence` so role compatibility is checked against how each check
   * is linked on the claim (falling back to `check.role` when omitted).
   */
  linkedRolesByCheckId?: ReadonlyMap<string, Check["role"]>;
}

function isPrimaryOrReplicationRole(role: Check["role"] | undefined): boolean {
  return role === "primary" || role === "replication";
}

/**
 * Returns the set of dropped linked check IDs when `proposedText` validly migrates dropped live
 * value reference(s) to newly cited healthy replacement check(s) of compatible role (dropped
 * `primary`/`replication` checks may ONLY migrate to `primary`/`replication` replacement checks,
 * never auxiliary `context`/`break-it`/`control` checks). Returns an empty set if invalid.
 */
export function getMigratedLiveRefCheckIds(
  existingText: string,
  proposedText: string,
  linkedCheckIds: ReadonlySet<string>,
  checks: Readonly<Record<string, Check>>,
  options?: LiveRefMigrationOptions,
): ReadonlySet<string> {
  const empty = new Set<string>();
  const existingRefs = parseValueRefs(existingText).refs;
  const proposedRefs = parseValueRefs(proposedText).refs;
  if (existingRefs.length === 0 || proposedRefs.length === 0) {
    return empty;
  }
  const existingCheckIds = new Set(existingRefs.map((r) => r.checkId));
  const proposedRefKeys = new Set(proposedRefs.map((r) => `${r.checkId}:${r.key}`));
  const droppedCheckIds = new Set<string>();
  const droppedPrimaryCheckIds = new Set<string>();
  for (const ref of existingRefs) {
    if (!linkedCheckIds.has(ref.checkId)) {
      continue;
    }
    const check = Object.hasOwn(checks, ref.checkId) ? checks[ref.checkId] : undefined;
    if (!check) {
      continue;
    }
    if (isCorruptCheckPlaceholder(check)) {
      if (!proposedRefKeys.has(`${ref.checkId}:${ref.key}`)) {
        return empty;
      }
      continue;
    }
    if (!proposedRefKeys.has(`${ref.checkId}:${ref.key}`)) {
      droppedCheckIds.add(ref.checkId);
      const droppedRole = options?.linkedRolesByCheckId?.get(ref.checkId) ?? check.role;
      if (isPrimaryOrReplicationRole(droppedRole)) {
        droppedPrimaryCheckIds.add(ref.checkId);
      }
    }
  }
  if (droppedCheckIds.size === 0) {
    return empty;
  }
  const newlyCitedReplacementCheckIds = new Set<string>();
  const newlyCitedPrimaryReplacementCheckIds = new Set<string>();
  for (const ref of proposedRefs) {
    if (droppedCheckIds.has(ref.checkId)) continue;
    // Pre-existing already-cited checks (e.g. sibling primary chk-b) never count as a replacement.
    if (existingCheckIds.has(ref.checkId)) continue;
    if (!linkedCheckIds.has(ref.checkId)) continue;
    if (options?.replacementCheckIds !== undefined && !options.replacementCheckIds.has(ref.checkId)) {
      continue;
    }
    const check = Object.hasOwn(checks, ref.checkId) ? checks[ref.checkId] : undefined;
    if (
      check !== undefined &&
      check.verdict !== "failed" &&
      check.verdict !== "stale" &&
      !isCorruptCheckPlaceholder(check) &&
      !(check.sourceRemovedFiles !== undefined && check.sourceRemovedFiles.length > 0)
    ) {
      newlyCitedReplacementCheckIds.add(ref.checkId);
      const replacementRole = options?.linkedRolesByCheckId?.get(ref.checkId) ?? check.role;
      if (isPrimaryOrReplicationRole(replacementRole)) {
        newlyCitedPrimaryReplacementCheckIds.add(ref.checkId);
      }
    }
  }
  if (
    newlyCitedReplacementCheckIds.size === 0 ||
    newlyCitedReplacementCheckIds.size < droppedCheckIds.size ||
    newlyCitedPrimaryReplacementCheckIds.size < droppedPrimaryCheckIds.size
  ) {
    return empty;
  }
  return droppedCheckIds;
}

/**
 * Returns true when `proposedText` migrates dropped live value reference(s) from linked non-corrupt
 * checks to live value reference(s) pointing to newly cited replacement linked healthy checks
 * (not already cited in `existingText`) with compatible roles (primary/replication refs cannot
 * migrate to auxiliary context/break-it/control checks).
 */
export function isLiveRefMigrationToReplacementCheck(
  existingText: string,
  proposedText: string,
  linkedCheckIds: ReadonlySet<string>,
  checks: Readonly<Record<string, Check>>,
  options?: LiveRefMigrationOptions,
): boolean {
  return getMigratedLiveRefCheckIds(existingText, proposedText, linkedCheckIds, checks, options).size > 0;
}

/**
 * Returns true when a `remove-evidence` proposal on an unpinned (`unreviewed`) finding is a
 * legitimate recovery/cleanup removal that should remain `pending` for explicit scientist review
 * (via Use this) rather than being auto-rejected:
 * - removing a stale, failed, or source-removed check;
 * - removing a `context` check (when `allowHealthyContextRemoval` is true, the default);
 * - removing a primary/replication check ONLY when another healthy active primary/replication
 *   check remains AND `targetCheckId` itself is specifically being replaced (either it lost its
 *   structured design with stale/failed/source-removed dependents, OR a newly added/staged healthy
 *   replacement primary/replication check explicitly supersedes `targetCheckId`, OR `targetCheckId`
 *   was migrated away in a paired live-ref migration `reword-claim`, OR `targetCheckId` is a data
 *   check that lost its structured design while a newly added healthy data replacement check carries
 *   a structured design, OR `targetCheckId` is the sole pre-existing primary/replication check and
 *   is not referenced via live value refs in `claim.text`) —
 *   NEVER letting a replacement for check A also unlock removing an unrelated healthy sibling B; or
 * - removing a break-it/control check whose target primary check is missing, inactive, stale,
 *   failed, design-less, or also proposed for removal on this finding.
 * Unilateral removal of an active unreplaced healthy primary/replication check remains policy-rejected.
 */
export function isReviewableEvidenceRemoval(
  claim: Claim,
  targetCheckId: string,
  project: DraftProject,
  staleCheckIds: ReadonlySet<string>,
  pendingRemoveTargetIds: ReadonlySet<string>,
  options?: {
    allowHealthyContextRemoval?: boolean;
    replacementCheckIds?: ReadonlySet<string>;
    migratedCheckIds?: ReadonlySet<string>;
  },
): boolean {
  const targetLink = claim.evidence.find((e) => e.checkId === targetCheckId);
  if (!targetLink) {
    return false;
  }
  const targetCheck = Object.hasOwn(project.checks, targetCheckId) ? project.checks[targetCheckId] : undefined;
  if (!targetCheck || isCorruptCheckPlaceholder(targetCheck)) {
    return false;
  }
  if (
    staleCheckIds.has(targetCheckId) ||
    targetCheck.verdict === "stale" ||
    targetCheck.verdict === "failed" ||
    (targetCheck.sourceRemovedFiles !== undefined && targetCheck.sourceRemovedFiles.length > 0)
  ) {
    return true;
  }
  if (targetLink.role === "context" && options?.allowHealthyContextRemoval !== false) {
    return true;
  }
  if (targetLink.role === "primary" || targetLink.role === "replication") {
    const targetLostDesignWithStaleDependents =
      targetCheck.kind === "data" &&
      targetCheck.design === undefined &&
      claim.evidence.some((e) => {
        if (e.checkId === targetCheckId) return false;
        if (e.role !== "break-it" && e.role !== "control") return false;
        const dep = Object.hasOwn(project.checks, e.checkId) ? project.checks[e.checkId] : undefined;
        if (!dep || dep.targetCheckId !== targetCheckId) return false;
        return (
          staleCheckIds.has(dep.id) ||
          dep.verdict === "stale" ||
          dep.verdict === "failed" ||
          (dep.sourceRemovedFiles !== undefined && dep.sourceRemovedFiles.length > 0)
        );
      });
    const healthySurvivingPrimaries: Check[] = [];
    for (const e of claim.evidence) {
      if (e.checkId === targetCheckId) continue;
      if (pendingRemoveTargetIds.has(e.checkId)) continue;
      if (e.role !== "primary" && e.role !== "replication") continue;
      const other = Object.hasOwn(project.checks, e.checkId) ? project.checks[e.checkId] : undefined;
      if (!other || isCorruptCheckPlaceholder(other)) continue;
      if (other.verdict === "failed" || other.verdict === "stale" || staleCheckIds.has(other.id)) continue;
      if (other.sourceRemovedFiles !== undefined && other.sourceRemovedFiles.length > 0) continue;
      healthySurvivingPrimaries.push(other);
    }
    if (healthySurvivingPrimaries.length === 0) {
      return false;
    }
    if (targetLostDesignWithStaleDependents) {
      return true;
    }
    const replacementIds = options?.replacementCheckIds;
    if (replacementIds === undefined || replacementIds.size === 0) {
      return false;
    }
    const healthyReplacementPrimaries = healthySurvivingPrimaries.filter((other) => replacementIds.has(other.id));
    if (healthyReplacementPrimaries.length === 0) {
      return false;
    }
    // Require `targetCheckId` itself to be specifically superseded or migrated to the replacement —
    // never let a new primary C replacing A also unlock removing an unrelated healthy sibling B.
    if (healthyReplacementPrimaries.some((other) => other.supersedesCheckId === targetCheckId)) {
      return true;
    }
    if (options?.migratedCheckIds?.has(targetCheckId) === true) {
      return true;
    }
    const freshnessFromStale: Record<string, CheckFreshness> = {};
    for (const staleId of staleCheckIds) {
      freshnessFromStale[staleId] = { checkId: staleId, isStale: true, reasons: [] };
    }
    const supersededIds = computeSupersededCheckIdsForClaim(claim, project.checks, freshnessFromStale);
    // Allow replacing a design-less data primary/replication check without an explicit
    // supersedesCheckId/live-ref link ONLY when it is the unique design-less active pre-existing
    // primary/replication data check on the claim (excluding superseded failed/stale attempts,
    // so two active design-less siblings A and B never ambiguously unlock removing both).
    if (
      targetCheck.kind === "data" &&
      targetCheck.design === undefined &&
      healthyReplacementPrimaries.some((other) => other.kind === "data" && other.design !== undefined)
    ) {
      const designlessActiveCoreCount = claim.evidence.filter((e) => {
        if (e.role !== "primary" && e.role !== "replication") return false;
        if (replacementIds.has(e.checkId)) return false;
        if (supersededIds.has(e.checkId)) return false;
        const other = Object.hasOwn(project.checks, e.checkId) ? project.checks[e.checkId] : undefined;
        if (!other || isCorruptCheckPlaceholder(other)) return false;
        return other.kind === "data" && other.design === undefined;
      }).length;
      if (designlessActiveCoreCount === 1) {
        return true;
      }
    }
    const preExistingPrimaries = claim.evidence.filter(
      (e) =>
        (e.role === "primary" || e.role === "replication") &&
        !replacementIds.has(e.checkId) &&
        !supersededIds.has(e.checkId),
    );
    const targetReferencedInClaimText = parseValueRefs(claim.text).refs.some((r) => r.checkId === targetCheckId);
    return preExistingPrimaries.length === 1 && preExistingPrimaries[0]!.checkId === targetCheckId && !targetReferencedInClaimText;
  }
  if (targetLink.role === "break-it" || targetLink.role === "control") {
    const parentId = targetCheck.targetCheckId;
    if (parentId === undefined) return false;
    if (pendingRemoveTargetIds.has(parentId)) return true;
    const parentLink = claim.evidence.find(
      (e) => e.checkId === parentId && (e.role === "primary" || e.role === "replication"),
    );
    if (!parentLink) return true;
    const parentCheck = Object.hasOwn(project.checks, parentId) ? project.checks[parentId] : undefined;
    if (!parentCheck) return true;
    if (
      staleCheckIds.has(parentId) ||
      parentCheck.verdict === "stale" ||
      parentCheck.verdict === "failed" ||
      (parentCheck.sourceRemovedFiles !== undefined && parentCheck.sourceRemovedFiles.length > 0) ||
      (parentCheck.kind === "data" && parentCheck.design === undefined)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Shared predicate for target-mode (`focusClaimId`) recovery proposals:
 * allows ONLY:
 * 1. `reword-claim` migrating dropped live value reference(s) to newly introduced healthy replacement check(s) of compatible role linked to `claim`, OR
 * 2. `remove-evidence` for a stale/failed/source-removed check, a specifically replaced primary/replication check (or design-less primary with stale dependents) when a healthy replacement primary/replication check is linked, or an obsolete stress test targeting a missing, inactive, stale, failed, source-removed, design-less, or also-removed primary check.
 * Rejects unrelated edits (arbitrary rewordings, dropping a live ref to an auxiliary check or pre-existing sibling check, removals of unrelated healthy non-replaced primaries, or healthy context removals).
 */
export function isRecoveryChangeForClaim(
  change: {
    kind: string;
    claimId: string;
    proposedText?: string;
    targetCheckId?: string;
  },
  claim: Claim,
  project: DraftProject,
  staleCheckIds: ReadonlySet<string>,
  pendingRemoveTargetIds: ReadonlySet<string>,
  options?: { replacementCheckIds?: ReadonlySet<string>; migratedCheckIds?: ReadonlySet<string> },
): boolean {
  if (change.claimId !== claim.id) {
    return false;
  }
  const linkedRolesByCheckId = new Map(claim.evidence.map((e) => [e.checkId, e.role] as const));
  if (change.kind === "reword-claim") {
    if (typeof change.proposedText !== "string") return false;
    if (!isSubstantiveClaimTextChange(claim.text, change.proposedText)) return false;
    const linkedCheckIds = new Set(claim.evidence.map((e) => e.checkId));
    return isLiveRefMigrationToReplacementCheck(
      claim.text,
      change.proposedText,
      linkedCheckIds,
      project.checks,
      {
        linkedRolesByCheckId,
        ...(options?.replacementCheckIds !== undefined ? { replacementCheckIds: options.replacementCheckIds } : {}),
      },
    );
  }
  if (change.kind === "remove-evidence") {
    const targetCheckId = typeof change.targetCheckId === "string" ? change.targetCheckId.trim() : "";
    if (targetCheckId.length === 0) return false;
    return isReviewableEvidenceRemoval(claim, targetCheckId, project, staleCheckIds, pendingRemoveTargetIds, {
      allowHealthyContextRemoval: false,
      ...(options?.replacementCheckIds !== undefined ? { replacementCheckIds: options.replacementCheckIds } : {}),
      ...(options?.migratedCheckIds !== undefined ? { migratedCheckIds: options.migratedCheckIds } : {}),
    });
  }
  return false;
}

export function isSubstantiveClaimTextChange(previousText: string, nextText: string): boolean {
  return previousText.trim() !== nextText.trim();
}

/**
 * Pure Full-Auto trust boundary: allows auto-accepting new claims (as unreviewed),
 * metadata-only rewords (or rewords on untested claims without linked evidence),
 * and retiring active unreviewed contradicted claims.
 * Never silently auto-accepts substantive text rewrites on claims that already have linked evidence,
 * never mutates scientist-confirmed claims, and never removes or reclassifies evidence.
 */
export function isFullAutoAcceptable(change: TrackedChange, evaluated: EvaluatedProject): boolean {
  if (change.status !== "pending") {
    return false;
  }
  switch (change.kind) {
    case "add-claim":
      return !evaluated.claims.some((c) => c.claim.id === change.claimId);
    case "reword-claim": {
      const target = evaluated.claims.find((c) => c.claim.id === change.claimId);
      if (target === undefined || target.claim.retiredAt !== undefined || target.claim.reviewState !== "unreviewed") {
        return false;
      }
      const proposedText = change.proposedText ?? "";
      // Never auto-accept substantive text rewrites on a claim that already has linked evidence;
      // the scientist must explicitly review and confirm wording changes against current evidence.
      if (
        target.claim.evidence.length > 0 &&
        isSubstantiveClaimTextChange(target.claim.text, proposedText)
      ) {
        return false;
      }
      const linkedCheckIds = new Set(target.claim.evidence.map((e) => e.checkId));
      return preservesExistingLiveRefs(
        target.claim.text,
        proposedText,
        linkedCheckIds,
        evaluated.project.checks,
      );
    }
    case "retire-claim": {
      const target = evaluated.claims.find((c) => c.claim.id === change.claimId);
      return (
        target !== undefined &&
        target.claim.retiredAt === undefined &&
        target.claim.reviewState === "unreviewed" &&
        target.predicates.D === true
      );
    }
    case "remove-evidence":
    case "reclassify-evidence":
      return false;
  }
}

function collectStaleCheckIds(
  project: DraftProject,
  evaluated?: EvaluatedProject,
  extraStaleCheckIds?: ReadonlySet<string>,
): Set<string> {
  const staleCheckIds = new Set<string>();
  if (evaluated) {
    for (const [checkId, freshness] of Object.entries(evaluated.checkFreshness)) {
      if (freshness.isStale) staleCheckIds.add(checkId);
    }
  }
  for (const check of Object.values(project.checks)) {
    if (check.verdict === "stale") staleCheckIds.add(check.id);
  }
  if (extraStaleCheckIds) {
    for (const checkId of extraStaleCheckIds) {
      staleCheckIds.add(checkId);
    }
  }
  return staleCheckIds;
}

function formatUnresolvedRefConflictMessage(
  kind: "add-claim" | "reword-claim",
  brokenRefs: readonly string[],
  staleCheckIds: ReadonlySet<string>,
): string {
  const hitsStale = brokenRefs.some((raw) => {
    const parsed = parseValueRefs(raw);
    return parsed.refs.some((ref) => staleCheckIds.has(ref.checkId));
  });
  const suffix = hitsStale ? " — one or more referenced checks are stale and must be re-run first" : "";
  return `Cannot accept ${kind}: unresolved live value reference(s) (${brokenRefs.join(", ")})${suffix}`;
}

function wouldFormExplainsCycle(
  claims: readonly Claim[],
  claimId: string,
  explainsClaimId: string,
): boolean {
  const claimsById = new Map(claims.map((c) => [c.id, c]));
  const visited = new Set<string>([claimId]);
  let cursor: string | undefined = explainsClaimId;
  while (cursor !== undefined) {
    if (visited.has(cursor)) {
      return true;
    }
    visited.add(cursor);
    cursor = claimsById.get(cursor)?.explainsClaimId;
  }
  return false;
}

function applyAcceptedChange(
  project: DraftProject,
  changeIndex: number,
  now: string,
  options: {
    resolvedBy: "scientist" | "full-auto";
    markAddedClaimUnreviewed: boolean;
    onlyChangeIds?: ReadonlySet<string>;
    staleCheckIds?: ReadonlySet<string>;
  },
): DraftProject {
  const change = project.trackedChanges[changeIndex]!;
  const effectiveStaleIds = options.staleCheckIds ?? collectStaleCheckIds(project);
  let nextClaims: Claim[];

  switch (change.kind) {
    case "add-claim": {
      if (project.claims.some((c) => c.id === change.claimId)) {
        throw new TrackedChangeConflictError(`Cannot accept add-claim: claim "${change.claimId}" already exists`);
      }
      if (!change.proposedText || change.proposedText.trim().length === 0) {
        throw new TrackedChangeConflictError(`Tracked change "${change.id}" is missing proposedText`);
      }
      if (
        change.proposedExplainsClaimId !== undefined &&
        !project.claims.some((c) => c.id === change.proposedExplainsClaimId)
      ) {
        throw new TrackedChangeConflictError("The finding this hypothesis explains has not been accepted yet.");
      }
      const acceptedRelatedClaimIds =
        change.proposedRelatedClaimIds !== undefined
          ? change.proposedRelatedClaimIds.filter(
              (relId) =>
                relId !== change.claimId &&
                relId !== change.proposedExplainsClaimId &&
                project.claims.some((c) => c.id === relId && c.retiredAt === undefined),
            )
          : undefined;
      const newClaim: Claim = {
        id: change.claimId,
        text: change.proposedText,
        evidence: change.proposedEvidence ? structuredClone(change.proposedEvidence) : [],
        ...(change.proposedCompetingGroupId !== undefined ? { competingGroupId: change.proposedCompetingGroupId } : {}),
        ...(change.proposedRefinedFrom !== undefined ? { refinedFrom: change.proposedRefinedFrom } : {}),
        ...(change.proposedExplainsClaimId !== undefined ? { explainsClaimId: change.proposedExplainsClaimId } : {}),
        ...(acceptedRelatedClaimIds !== undefined && acceptedRelatedClaimIds.length > 0
          ? { relatedClaimIds: acceptedRelatedClaimIds }
          : {}),
        ...(change.proposedMechanismColumn !== undefined ? { mechanismColumn: change.proposedMechanismColumn } : {}),
        ...(change.proposedNeedsData !== undefined ? { needsData: change.proposedNeedsData } : {}),
        ...(change.proposedRelevanceRole !== undefined ? { relevanceRole: change.proposedRelevanceRole } : {}),
        ...(change.proposedRelevanceNote !== undefined ? { relevanceNote: change.proposedRelevanceNote } : {}),
        ...(options.markAddedClaimUnreviewed ? { reviewState: "unreviewed" as const } : {}),
        authoredBy: { ...change.authoredBy },
        createdAt: now,
        updatedAt: now,
      };
      validateClaim(newClaim);
      const resolved = resolveClaimText(newClaim, project.checks, effectiveStaleIds);
      if (resolved.brokenRefs.length > 0) {
        throw new TrackedChangeConflictError(
          formatUnresolvedRefConflictMessage("add-claim", resolved.brokenRefs, effectiveStaleIds),
        );
      }
      nextClaims = [...project.claims, newClaim];
      break;
    }

    case "reword-claim": {
      if (!change.proposedText || change.proposedText.trim().length === 0) {
        throw new TrackedChangeConflictError(`Tracked change "${change.id}" is missing proposedText`);
      }
      const targetIdx = project.claims.findIndex((c) => c.id === change.claimId);
      if (targetIdx === -1) {
        throw new TrackedChangeConflictError(`Cannot accept reword-claim: claim "${change.claimId}" does not exist`);
      }
      const currentClaim = project.claims[targetIdx]!;
      if (currentClaim.retiredAt !== undefined) {
        throw new TrackedChangeConflictError(`Cannot accept reword-claim: claim "${change.claimId}" is retired`);
      }
      if (change.proposedExplainsClaimId !== undefined) {
        if (!project.claims.some((c) => c.id === change.proposedExplainsClaimId)) {
          throw new TrackedChangeConflictError("The finding this hypothesis explains has not been accepted yet.");
        }
        if (wouldFormExplainsCycle(project.claims, currentClaim.id, change.proposedExplainsClaimId)) {
          throw new TrackedChangeConflictError(
            `Cannot accept reword-claim: explainsClaimId "${change.proposedExplainsClaimId}" forms a cycle.`,
          );
        }
      }
      const {
        reviewState: _clearedReview,
        needsData: currentNeedsData,
        mechanismColumn: currentMechanismColumn,
        needsDataClearedCheckIds: currentClearedCheckIds,
        needsDataClearedSnapshots: currentClearedSnapshots,
        relatedClaimIds: currentRelatedClaimIds,
        textEditedAfterEvidenceAt: currentTextEditedAfterEvidenceAt,
        wordingConfirmedBasis: currentWordingConfirmedBasis,
        ...baseClaim
      } = currentClaim;
      const substantiveWordingChange = isSubstantiveClaimTextChange(currentClaim.text, change.proposedText);
      const hasLinkedEvidence = currentClaim.evidence.length > 0;
      const markWordingEditedAfterEvidence = substantiveWordingChange && hasLinkedEvidence;
      const effectiveExplainsId = change.proposedExplainsClaimId ?? currentClaim.explainsClaimId;
      const nextRelatedClaimIds =
        change.proposedRelatedClaimIds !== undefined
          ? change.proposedRelatedClaimIds.filter(
              (relId) =>
                relId !== currentClaim.id &&
                relId !== effectiveExplainsId &&
                project.claims.some((c) => c.id === relId && c.retiredAt === undefined),
            )
          : currentRelatedClaimIds;
      const clearingNeedsData = change.proposedNeedsData === "";
      const settingNeedsData = change.proposedNeedsData !== undefined && !clearingNeedsData;
      const nextMechanismColumn =
        change.proposedMechanismColumn !== undefined
          ? change.proposedMechanismColumn
          : settingNeedsData
            ? undefined
            : currentMechanismColumn;
      const nextNeedsData = clearingNeedsData
        ? undefined
        : settingNeedsData
          ? change.proposedNeedsData
          : change.proposedMechanismColumn !== undefined
            ? undefined
            : currentNeedsData;
      let nextNeedsDataClearedCheckIds = currentClearedCheckIds;
      let nextNeedsDataClearedSnapshots = currentClearedSnapshots;
      if (clearingNeedsData) {
        const cleared = computeClearedNeedsDataSnapshots(currentClaim, project.checks);
        nextNeedsDataClearedCheckIds = cleared.needsDataClearedCheckIds;
        nextNeedsDataClearedSnapshots = cleared.needsDataClearedSnapshots;
      }
      const updatedClaim: Claim = {
        ...baseClaim,
        ...(options.resolvedBy === "full-auto" && currentClaim.reviewState !== undefined
          ? { reviewState: currentClaim.reviewState }
          : {}),
        text: change.proposedText,
        ...(change.proposedCompetingGroupId !== undefined
          ? { competingGroupId: change.proposedCompetingGroupId }
          : {}),
        ...(change.proposedExplainsClaimId !== undefined
          ? { explainsClaimId: change.proposedExplainsClaimId }
          : {}),
        ...(nextRelatedClaimIds !== undefined && nextRelatedClaimIds.length > 0
          ? { relatedClaimIds: nextRelatedClaimIds }
          : {}),
        ...(nextMechanismColumn !== undefined ? { mechanismColumn: nextMechanismColumn } : {}),
        ...(nextNeedsData !== undefined ? { needsData: nextNeedsData } : {}),
        ...(nextNeedsDataClearedCheckIds !== undefined
          ? { needsDataClearedCheckIds: nextNeedsDataClearedCheckIds }
          : {}),
        ...(nextNeedsDataClearedSnapshots !== undefined
          ? { needsDataClearedSnapshots: nextNeedsDataClearedSnapshots }
          : {}),
        ...(change.proposedRelevanceRole !== undefined ? { relevanceRole: change.proposedRelevanceRole } : {}),
        ...(change.proposedRelevanceNote !== undefined ? { relevanceNote: change.proposedRelevanceNote } : {}),
        ...(markWordingEditedAfterEvidence
          ? { textEditedAfterEvidenceAt: now }
          : {
              ...(currentTextEditedAfterEvidenceAt !== undefined
                ? { textEditedAfterEvidenceAt: currentTextEditedAfterEvidenceAt }
                : {}),
              ...(currentWordingConfirmedBasis !== undefined
                ? { wordingConfirmedBasis: currentWordingConfirmedBasis }
                : {}),
            }),
        updatedAt: now,
      };
      validateClaim(updatedClaim);
      const resolved = resolveClaimText(updatedClaim, project.checks, effectiveStaleIds);
      if (resolved.brokenRefs.length > 0) {
        throw new TrackedChangeConflictError(
          formatUnresolvedRefConflictMessage("reword-claim", resolved.brokenRefs, effectiveStaleIds),
        );
      }
      nextClaims = project.claims.map((claim, idx) => (idx === targetIdx ? updatedClaim : claim));
      break;
    }

    case "retire-claim": {
      const retiredClaim = project.claims.find((c) => c.id === change.claimId);
      if (!retiredClaim) {
        throw new TrackedChangeConflictError(`Cannot accept retire-claim: claim "${change.claimId}" does not exist`);
      }
      if (retiredClaim.retiredAt !== undefined) {
        throw new TrackedChangeConflictError(`Cannot accept retire-claim: claim "${change.claimId}" is already retired`);
      }
      const retiredEvidenceIds = [
        ...retiredClaim.evidence.filter((e) => e.role !== "context").map((e) => e.checkId),
        ...(retiredClaim.refinedFromCheckIds ?? []),
      ];
      nextClaims = project.claims.map((c) => {
        if (c.id === retiredClaim.id) {
          return {
            ...c,
            retiredAt: now,
            retiredReason: change.reason,
            retiredKind: "contradicted" as const,
            updatedAt: now,
          };
        }
        if (c.refinedFrom !== retiredClaim.id || retiredEvidenceIds.length === 0) {
          return c;
        }
        const preserved = Array.from(new Set([...(c.refinedFromCheckIds ?? []), ...retiredEvidenceIds]));
        return { ...c, refinedFromCheckIds: preserved, updatedAt: now };
      });
      break;
    }

    case "remove-evidence": {
      const targetCheckId = change.targetCheckId;
      if (!targetCheckId) {
        throw new TrackedChangeConflictError(`Tracked change "${change.id}" is missing targetCheckId`);
      }
      const targetClaim = project.claims.find((c) => c.id === change.claimId);
      if (!targetClaim) {
        throw new TrackedChangeConflictError(`Cannot accept remove-evidence: claim "${change.claimId}" does not exist`);
      }
      if (targetClaim.retiredAt !== undefined) {
        throw new TrackedChangeConflictError(`Cannot accept remove-evidence: claim "${change.claimId}" is retired`);
      }
      if (!targetClaim.evidence.some((e) => e.checkId === targetCheckId)) {
        throw new TrackedChangeConflictError(
          `Cannot accept remove-evidence: check "${targetCheckId}" is not linked to claim "${change.claimId}"`,
        );
      }
      if (parseValueRefs(targetClaim.text).refs.some((ref) => ref.checkId === targetCheckId)) {
        throw new TrackedChangeConflictError(
          `Cannot accept remove-evidence: claim "${change.claimId}" text still references check "${targetCheckId}"`,
        );
      }
      nextClaims = project.claims.map((claim) =>
        claim.id === change.claimId
          ? {
              ...claim,
              evidence: claim.evidence.filter((e) => e.checkId !== targetCheckId),
              updatedAt: now,
            }
          : claim,
      );
      break;
    }

    case "reclassify-evidence": {
      const targetCheckId = change.targetCheckId;
      const proposedRole = change.proposedRole;
      if (!targetCheckId || !proposedRole || !VALID_ROLES.has(proposedRole)) {
        throw new TrackedChangeConflictError(
          `Tracked change "${change.id}" is missing valid targetCheckId or proposedRole`,
        );
      }
      const targetClaim = project.claims.find((c) => c.id === change.claimId);
      if (!targetClaim) {
        throw new TrackedChangeConflictError(
          `Cannot accept reclassify-evidence: claim "${change.claimId}" does not exist`,
        );
      }
      if (targetClaim.retiredAt !== undefined) {
        throw new TrackedChangeConflictError(`Cannot accept reclassify-evidence: claim "${change.claimId}" is retired`);
      }
      if (!targetClaim.evidence.some((e) => e.checkId === targetCheckId)) {
        throw new TrackedChangeConflictError(
          `Cannot accept reclassify-evidence: check "${targetCheckId}" is not linked to claim "${change.claimId}"`,
        );
      }
      nextClaims = project.claims.map((claim) =>
        claim.id === change.claimId
          ? {
              ...claim,
              evidence: claim.evidence.map((e) => (e.checkId === targetCheckId ? { ...e, role: proposedRole } : e)),
              updatedAt: now,
            }
          : claim,
      );
      break;
    }
  }

  const nextTrackedChanges = project.trackedChanges.map((item, idx) => {
    if (idx === changeIndex) {
      return { ...item, status: "accepted" as const, resolvedAt: now, resolvedBy: options.resolvedBy };
    }
    if (
      change.kind === "retire-claim" &&
      item.status === "pending" &&
      item.claimId === change.claimId &&
      (!options.onlyChangeIds || options.onlyChangeIds.has(item.id))
    ) {
      return { ...item, status: "rejected" as const, resolvedAt: now, resolvedBy: options.resolvedBy };
    }
    return item;
  });

  return {
    ...project,
    claims: nextClaims,
    trackedChanges: nextTrackedChanges,
    updatedAt: now,
  };
}

export function acceptChange(
  project: DraftProject,
  changeId: string,
  actor: ActorKind,
  nowIso?: string,
  options?: AcceptChangeOptions,
): DraftProject {
  assertScientistActor(actor, "accept a tracked change");

  const changeIndex = project.trackedChanges.findIndex((c) => c.id === changeId);
  if (changeIndex === -1) {
    throw new Error(`Tracked change "${changeId}" not found`);
  }
  const change = project.trackedChanges[changeIndex]!;
  if (change.status !== "pending") {
    throw new TrackedChangeConflictError(`Tracked change "${changeId}" is already ${change.status}`);
  }

  const now = nowIso ?? new Date().toISOString();
  return applyAcceptedChange(project, changeIndex, now, {
    resolvedBy: "scientist",
    markAddedClaimUnreviewed: false,
    staleCheckIds: collectStaleCheckIds(project, undefined, options?.staleCheckIds),
  });
}

export function acceptChangeForFullAuto(
  project: DraftProject,
  changeId: string,
  evaluated: EvaluatedProject,
  nowIso?: string,
  options?: AcceptChangeOptions,
): DraftProject {
  if (evaluated.project !== project) {
    throw new Error("acceptChangeForFullAuto requires an EvaluatedProject computed from the current project");
  }
  const changeIndex = project.trackedChanges.findIndex((c) => c.id === changeId);
  if (changeIndex === -1) {
    throw new Error(`Tracked change "${changeId}" not found`);
  }
  const change = project.trackedChanges[changeIndex]!;
  if (change.status !== "pending") {
    throw new TrackedChangeConflictError(`Tracked change "${changeId}" is already ${change.status}`);
  }
  if (!isFullAutoAcceptable(change, evaluated)) {
    throw new Error(`Full-Auto policy forbids accepting ${change.kind} change "${changeId}" on claim "${change.claimId}"`);
  }

  const now = nowIso ?? new Date().toISOString();
  return applyAcceptedChange(project, changeIndex, now, {
    resolvedBy: "full-auto",
    markAddedClaimUnreviewed: true,
    staleCheckIds: collectStaleCheckIds(project, evaluated, options?.staleCheckIds),
  });
}

export function rejectChange(
  project: DraftProject,
  changeId: string,
  actor: ActorKind,
  nowIso?: string,
  resolutionNote?: string,
): DraftProject {
  assertScientistActor(actor, "reject a tracked change");

  const changeIndex = project.trackedChanges.findIndex((c) => c.id === changeId);
  if (changeIndex === -1) {
    throw new Error(`Tracked change "${changeId}" not found`);
  }
  const change = project.trackedChanges[changeIndex]!;
  if (change.status !== "pending") {
    throw new Error(`Tracked change "${changeId}" is already ${change.status}`);
  }

  const now = nowIso ?? new Date().toISOString();
  const trimmedNote = typeof resolutionNote === "string" ? resolutionNote.trim() : "";
  const nextTrackedChanges = project.trackedChanges.map((item, idx) =>
    idx === changeIndex
      ? {
          ...item,
          status: "rejected" as const,
          resolvedAt: now,
          resolvedBy: "scientist" as const,
          ...(trimmedNote.length > 0 ? { resolutionNote: trimmedNote } : {}),
        }
      : item,
  );

  return {
    ...project,
    trackedChanges: nextTrackedChanges,
    updatedAt: now,
  };
}

export interface ApplyDirectRunPolicyOptions {
  onlyChangeIds?: ReadonlySet<string>;
  /** Checks newly added during this run that qualify as recovery replacements. */
  newlyAddedCheckIds?: ReadonlySet<string>;
  nowIso?: string;
}

function computeClearedNeedsDataSnapshots(
  claim: Claim,
  checks: Readonly<Record<string, Check>>,
): {
  needsDataClearedCheckIds?: string[];
  needsDataClearedSnapshots?: Record<string, string>;
} {
  const linkedNeedsDataIds: string[] = [];
  const mergedSnapshots: Record<string, string> = { ...(claim.needsDataClearedSnapshots ?? {}) };
  for (const link of claim.evidence) {
    const checkId = link.checkId;
    const linkedCheck = Object.hasOwn(checks, checkId) ? checks[checkId] : undefined;
    const checkNeedsData = linkedCheck?.result?.needsData;
    if (typeof checkNeedsData === "string" && checkNeedsData.trim().length > 0) {
      linkedNeedsDataIds.push(checkId);
      mergedSnapshots[checkId] = `${linkedCheck?.lastRun?.resultHash ?? ""}|${checkNeedsData.trim()}`;
    }
  }
  const mergedCleared = Array.from(new Set([...(claim.needsDataClearedCheckIds ?? []), ...linkedNeedsDataIds]));
  return {
    ...(mergedCleared.length > 0 ? { needsDataClearedCheckIds: mergedCleared } : {}),
    ...(Object.keys(mergedSnapshots).length > 0 ? { needsDataClearedSnapshots: mergedSnapshots } : {}),
  };
}

export interface ApplyDirectRunPolicyResult {
  project: DraftProject;
  acceptedChangeIds: string[];
  rejectedUnresolvedIds: string[];
  rejectedPolicyIds: string[];
  keptPendingForPinnedIds: string[];
  keptPendingForReviewIds: string[];
}

function rejectChangeWithNote(
  project: DraftProject,
  changeIndex: number,
  now: string,
  resolutionNote: string,
): DraftProject {
  return {
    ...project,
    trackedChanges: project.trackedChanges.map((item, idx) =>
      idx === changeIndex
        ? {
            ...item,
            status: "rejected" as const,
            resolvedAt: now,
            resolvedBy: "full-auto" as const,
            resolutionNote,
          }
        : item,
    ),
    updatedAt: now,
  };
}

/**
 * Applies direct-results acceptance policy after any run:
 * - Publishes validated new claims immediately as unreviewed (unpinned), auto-rejecting any
 *   claim with broken {{checkId:key}} value references so broken findings never reach the draft.
 * - Keeps modifications to pinned/scientist-protected claims pending for inline Keep mine / Use this.
 * - On unpinned claims, applies ONLY changes permitted by `isFullAutoAcceptable` (blocking
 *   remove-evidence, reclassify-evidence, and retiring non-contradicted claims, and blocking
 *   broken value references on rewords).
 */
/**
 * Topologically orders pending `add-claim` changes so any claim referenced by another
 * pending change's `proposedExplainsClaimId`, `proposedRefinedFrom`, or
 * `proposedRelatedClaimIds` is accepted first. Ties (and any residual cycle) preserve
 * original array order.
 */
export function orderPendingAddChangesByDependency(addChanges: readonly TrackedChange[]): TrackedChange[] {
  if (addChanges.length <= 1) return [...addChanges];
  const indexByClaimId = new Map<string, number>();
  for (let i = 0; i < addChanges.length; i += 1) {
    const cid = addChanges[i]!.claimId;
    if (!indexByClaimId.has(cid)) {
      indexByClaimId.set(cid, i);
    }
  }
  const inDegree = new Array<number>(addChanges.length).fill(0);
  const dependents: number[][] = Array.from({ length: addChanges.length }, () => []);

  for (let i = 0; i < addChanges.length; i += 1) {
    const ch = addChanges[i]!;
    const depIndices = new Set<number>();
    const addDep = (refClaimId?: string): void => {
      if (refClaimId === undefined || refClaimId === ch.claimId) return;
      const depIdx = indexByClaimId.get(refClaimId);
      if (depIdx !== undefined && depIdx !== i) {
        depIndices.add(depIdx);
      }
    };
    addDep(ch.proposedExplainsClaimId);
    addDep(ch.proposedRefinedFrom);
    if (ch.proposedRelatedClaimIds !== undefined) {
      for (const relId of ch.proposedRelatedClaimIds) {
        addDep(relId);
      }
    }
    inDegree[i] = depIndices.size;
    for (const depIdx of depIndices) {
      dependents[depIdx]!.push(i);
    }
  }

  const ready: number[] = [];
  for (let i = 0; i < addChanges.length; i += 1) {
    if (inDegree[i] === 0) ready.push(i);
  }
  const orderedIndices: number[] = [];
  const emitted = new Set<number>();
  while (ready.length > 0) {
    ready.sort((a, b) => a - b);
    const idx = ready.shift()!;
    orderedIndices.push(idx);
    emitted.add(idx);
    for (const nextIdx of dependents[idx]!) {
      inDegree[nextIdx] = (inDegree[nextIdx] ?? 1) - 1;
      if (inDegree[nextIdx] === 0) {
        ready.push(nextIdx);
      }
    }
  }
  for (let i = 0; i < addChanges.length; i += 1) {
    if (!emitted.has(i)) {
      orderedIndices.push(i);
    }
  }
  return orderedIndices.map((idx) => addChanges[idx]!);
}

export function applyDirectRunPolicy(
  project: DraftProject,
  evaluated: EvaluatedProject,
  options?: ApplyDirectRunPolicyOptions,
): ApplyDirectRunPolicyResult {
  if (evaluated.project !== project) {
    throw new Error("applyDirectRunPolicy requires an EvaluatedProject computed from the current project");
  }

  const now = options?.nowIso ?? new Date().toISOString();
  const staleCheckIds = collectStaleCheckIds(project, evaluated);

  const rawCandidates = project.trackedChanges.filter(
    (change) => change.status === "pending" && (!options?.onlyChangeIds || options.onlyChangeIds.has(change.id)),
  );
  // Order pending add-claim changes topologically so parent/related findings are always
  // accepted before hypotheses referencing them via explainsClaimId, refinedFrom, or relatedClaimIds.
  const pendingAddChanges: TrackedChange[] = [];
  const otherChangeIds: string[] = [];
  for (const change of rawCandidates) {
    if (change.kind === "add-claim") {
      pendingAddChanges.push(change);
    } else {
      otherChangeIds.push(change.id);
    }
  }
  const orderedAddIds = orderPendingAddChangesByDependency(pendingAddChanges).map((c) => c.id);
  const candidateIds = [...orderedAddIds, ...otherChangeIds];

  let currentProject = project;
  const acceptedChangeIds: string[] = [];
  const rejectedUnresolvedIds: string[] = [];
  const rejectedPolicyIds: string[] = [];
  const keptPendingForPinnedIds: string[] = [];
  const keptPendingForReviewIds: string[] = [];

  for (const changeId of candidateIds) {
    const changeIndex = currentProject.trackedChanges.findIndex((c) => c.id === changeId);
    if (changeIndex === -1) continue;
    const change = currentProject.trackedChanges[changeIndex]!;
    if (change.status !== "pending") continue;

    if (change.kind === "add-claim") {
      if (currentProject.claims.some((c) => c.id === change.claimId)) {
        continue;
      }
      if (
        change.proposedExplainsClaimId !== undefined &&
        !currentProject.claims.some((c) => c.id === change.proposedExplainsClaimId)
      ) {
        currentProject = rejectChangeWithNote(
          currentProject,
          changeIndex,
          now,
          "Explained finding was not accepted",
        );
        rejectedPolicyIds.push(change.id);
        continue;
      }
      const candidateClaim: Claim = {
        id: change.claimId,
        text: change.proposedText ?? "",
        evidence: change.proposedEvidence ?? [],
        authoredBy: change.authoredBy,
        createdAt: now,
        updatedAt: now,
      };
      const resolved = resolveClaimText(candidateClaim, currentProject.checks, staleCheckIds);
      if (resolved.brokenRefs.length > 0) {
        currentProject = rejectChangeWithNote(currentProject, changeIndex, now, "Unresolved value reference");
        rejectedUnresolvedIds.push(change.id);
        continue;
      }
      currentProject = applyAcceptedChange(currentProject, changeIndex, now, {
        resolvedBy: "full-auto",
        markAddedClaimUnreviewed: true,
        ...(options?.onlyChangeIds ? { onlyChangeIds: options.onlyChangeIds } : {}),
        staleCheckIds,
      });
      acceptedChangeIds.push(change.id);
      continue;
    }

    const targetClaim = currentProject.claims.find((c) => c.id === change.claimId);
    if (!targetClaim || targetClaim.retiredAt !== undefined) {
      continue;
    }

    if (targetClaim.reviewState !== "unreviewed") {
      keptPendingForPinnedIds.push(change.id);
      continue;
    }

    if (change.kind === "reword-claim") {
      const candidateClaim: Claim = {
        ...targetClaim,
        text: change.proposedText ?? "",
      };
      const resolved = resolveClaimText(candidateClaim, currentProject.checks, staleCheckIds);
      if (resolved.brokenRefs.length > 0) {
        currentProject = rejectChangeWithNote(currentProject, changeIndex, now, "Unresolved value reference");
        rejectedUnresolvedIds.push(change.id);
        continue;
      }
    }

    const evalForPolicy = evaluated.claims.some((c) => c.claim.id === change.claimId)
      ? evaluated
      : evaluateProject(currentProject);
    const dropsLiveRefs =
      change.kind === "reword-claim" &&
      !preservesExistingLiveRefs(
        targetClaim.text,
        change.proposedText ?? "",
        new Set(targetClaim.evidence.map((e) => e.checkId)),
        currentProject.checks,
      );
    if (change.kind === "reword-claim") {
      if (
        change.proposedExplainsClaimId !== undefined &&
        (!currentProject.claims.some((c) => c.id === change.proposedExplainsClaimId) ||
          wouldFormExplainsCycle(currentProject.claims, targetClaim.id, change.proposedExplainsClaimId))
      ) {
        currentProject = rejectChangeWithNote(
          currentProject,
          changeIndex,
          now,
          "Explained finding was not accepted",
        );
        rejectedPolicyIds.push(change.id);
        continue;
      }
      const linkedCheckIds = new Set(targetClaim.evidence.map((e) => e.checkId));
      const linkedRolesByCheckId = new Map(targetClaim.evidence.map((e) => [e.checkId, e.role] as const));
      const migratesLiveRefs =
        dropsLiveRefs &&
        isLiveRefMigrationToReplacementCheck(
          targetClaim.text,
          change.proposedText ?? "",
          linkedCheckIds,
          currentProject.checks,
          {
            linkedRolesByCheckId,
            ...(options?.newlyAddedCheckIds !== undefined
              ? { replacementCheckIds: options.newlyAddedCheckIds }
              : {}),
          },
        );
      const isSubstantiveEvidenceReword =
        targetClaim.evidence.length > 0 &&
        isSubstantiveClaimTextChange(targetClaim.text, change.proposedText ?? "");
      if ((!dropsLiveRefs || migratesLiveRefs) && isSubstantiveEvidenceReword) {
        // Keep valid substantive rewordings (including live-ref migrations to a replacement check)
        // on unpinned evidence-backed claims pending for explicit scientist review rather than
        // auto-rejecting them; preserve claim.needsData until accepted.
        keptPendingForReviewIds.push(change.id);
        continue;
      }
    }

    if (change.kind === "remove-evidence" && change.targetCheckId !== undefined) {
      const pendingRemoveTargetIds = new Set<string>();
      const migratedCheckIds = new Set<string>();
      const linkedCheckIds = new Set(targetClaim.evidence.map((e) => e.checkId));
      const linkedRolesByCheckId = new Map(targetClaim.evidence.map((e) => [e.checkId, e.role] as const));
      for (const item of currentProject.trackedChanges) {
        if (item.status !== "pending" || item.claimId !== targetClaim.id) {
          continue;
        }
        if (item.kind === "remove-evidence" && item.targetCheckId !== undefined) {
          pendingRemoveTargetIds.add(item.targetCheckId);
        } else if (item.kind === "reword-claim" && typeof item.proposedText === "string") {
          const invalidExplains =
            item.proposedExplainsClaimId !== undefined &&
            (!currentProject.claims.some((c) => c.id === item.proposedExplainsClaimId) ||
              wouldFormExplainsCycle(currentProject.claims, targetClaim.id, item.proposedExplainsClaimId));
          if (!invalidExplains) {
            for (const migratedId of getMigratedLiveRefCheckIds(
              targetClaim.text,
              item.proposedText,
              linkedCheckIds,
              currentProject.checks,
              {
                linkedRolesByCheckId,
                ...(options?.newlyAddedCheckIds !== undefined
                  ? { replacementCheckIds: options.newlyAddedCheckIds }
                  : {}),
              },
            )) {
              migratedCheckIds.add(migratedId);
            }
          }
        }
      }
      if (
        isReviewableEvidenceRemoval(
          targetClaim,
          change.targetCheckId,
          currentProject,
          staleCheckIds,
          pendingRemoveTargetIds,
          {
            ...(options?.newlyAddedCheckIds !== undefined
              ? { replacementCheckIds: options.newlyAddedCheckIds }
              : {}),
            ...(migratedCheckIds.size > 0 ? { migratedCheckIds } : {}),
          },
        )
      ) {
        // Keep legitimate recovery/cleanup evidence removals pending for explicit scientist review
        // (Use this) rather than auto-rejecting them on default unpinned findings.
        keptPendingForReviewIds.push(change.id);
        continue;
      }
    }

    if (dropsLiveRefs || !isFullAutoAcceptable(change, evalForPolicy)) {
      currentProject = rejectChangeWithNote(
        currentProject,
        changeIndex,
        now,
        "Requires explicit scientist decision",
      );
      rejectedPolicyIds.push(change.id);
      continue;
    }

    currentProject = applyAcceptedChange(currentProject, changeIndex, now, {
      resolvedBy: "full-auto",
      markAddedClaimUnreviewed: true,
      ...(options?.onlyChangeIds ? { onlyChangeIds: options.onlyChangeIds } : {}),
      staleCheckIds,
    });
    acceptedChangeIds.push(change.id);
  }

  return {
    project: currentProject,
    acceptedChangeIds,
    rejectedUnresolvedIds,
    rejectedPolicyIds,
    keptPendingForPinnedIds,
    keptPendingForReviewIds,
  };
}

export function confirmClaim(
  project: DraftProject,
  claimId: string,
  actor: ActorKind,
  nowIso?: string,
): DraftProject {
  assertScientistActor(actor, "confirm a claim");
  return pinClaim(project, claimId, true, actor, nowIso);
}

/**
 * Pins (protects from automatic overwrite by clearing reviewState) or unpins
 * (sets reviewState="unreviewed") an active claim.
 */
export function pinClaim(
  project: DraftProject,
  claimId: string,
  pinned: boolean,
  actor: ActorKind = "scientist",
  nowIso?: string,
): DraftProject {
  assertScientistActor(actor, pinned ? "pin a claim" : "unpin a claim");
  const targetClaim = project.claims.find((c) => c.id === claimId);
  if (!targetClaim) {
    throw new Error(`Claim "${claimId}" not found`);
  }
  if (targetClaim.retiredAt !== undefined) {
    throw new Error(`Cannot ${pinned ? "pin" : "unpin"} retired claim "${claimId}"`);
  }
  if (pinned && targetClaim.reviewState === undefined) {
    return project;
  }
  if (!pinned && targetClaim.reviewState === "unreviewed") {
    return project;
  }
  const now = nowIso ?? new Date().toISOString();
  return {
    ...project,
    claims: project.claims.map((claim) => {
      if (claim.id !== claimId) return claim;
      if (pinned) {
        const { reviewState: _cleared, ...rest } = claim;
        return { ...rest, updatedAt: now };
      }
      return { ...claim, reviewState: "unreviewed" as const, updatedAt: now };
    }),
    updatedAt: now,
  };
}

function createUniqueGuidanceId(existing: readonly ProjectGuidanceItem[] | undefined): string {
  const used = new Set((existing ?? []).map((item) => item.id));
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = `gdc-${randomBytes(4).toString("hex")}`;
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  throw new Error("Unable to allocate a unique guidance ID");
}

/**
 * Non-destructively retires a claim and, when a reason is provided, records it as a
 * visible Focus guidance chip linked to that claim.
 */
export function dismissClaim(
  project: DraftProject,
  claimId: string,
  reason?: string,
  actor: ActorKind = "scientist",
  nowIso?: string,
): DraftProject {
  assertScientistActor(actor, "dismiss a claim");
  const targetClaim = project.claims.find((c) => c.id === claimId);
  if (!targetClaim) {
    throw new Error(`Claim "${claimId}" not found`);
  }
  if (targetClaim.retiredAt !== undefined) {
    throw new Error(`Cannot dismiss claim "${claimId}": already retired`);
  }

  const now = nowIso ?? new Date().toISOString();
  const trimmedReason = typeof reason === "string" ? reason.trim() : "";
  const retiredReason = trimmedReason.length > 0 ? trimmedReason : "Dismissed by scientist";

  const retiredEvidenceIds = [
    ...targetClaim.evidence.filter((e) => e.role !== "context").map((e) => e.checkId),
    ...(targetClaim.refinedFromCheckIds ?? []),
  ];

  const nextClaims = project.claims.map((c) => {
    if (c.id === targetClaim.id) {
      return {
        ...c,
        retiredAt: now,
        retiredReason,
        retiredKind: "dismissed" as const,
        updatedAt: now,
      };
    }
    if (c.refinedFrom !== targetClaim.id || retiredEvidenceIds.length === 0) {
      return c;
    }
    const preserved = Array.from(new Set([...(c.refinedFromCheckIds ?? []), ...retiredEvidenceIds]));
    return { ...c, refinedFromCheckIds: preserved, updatedAt: now };
  });

  const nextTrackedChanges = project.trackedChanges.map((item) =>
    item.status === "pending" && item.claimId === targetClaim.id
      ? { ...item, status: "rejected" as const, resolvedAt: now, resolvedBy: "scientist" as const }
      : item,
  );

  let nextGuidance = project.guidance;
  if (trimmedReason.length > 0) {
    const chip: ProjectGuidanceItem = {
      id: createUniqueGuidanceId(project.guidance),
      text: trimmedReason,
      claimId: targetClaim.id,
      createdAt: now,
    };
    nextGuidance = [...(project.guidance ?? []), chip];
  }

  return {
    ...project,
    claims: nextClaims,
    trackedChanges: nextTrackedChanges,
    ...(nextGuidance !== undefined ? { guidance: nextGuidance } : {}),
    updatedAt: now,
  };
}

export interface RestoreDismissedClaimOptions {
  /** Optional set of relative source paths currently present in sources/ on disk. */
  existingSourceFiles?: ReadonlySet<string>;
}

export interface RestoreDismissedClaimResult {
  project: DraftProject;
  restoredClaim: Claim;
  removedGuidanceIds: string[];
  removedSourceCheckIds: string[];
  removedSourceFiles: string[];
}

/**
 * Restores a claim retired with `retiredKind === "dismissed"`:
 * - Rejects claims that are active or retired for any other reason (`contradicted`, `source-removed`, or legacy unknown).
 * - Preserves `refinedFromCheckIds` on the claim and all descendants.
 * - Never resurrects rejected `trackedChanges`.
 * - Removes dismissal-created Focus guidance items linked to this claim.
 * - Marks existing `answerSummary` on affected questions stale (`answerStaleReason: "edited"`).
 * - Reports linked checks whose sources were removed since dismissal.
 */
export function restoreDismissedClaim(
  project: DraftProject,
  claimId: string,
  actor: ActorKind = "scientist",
  nowIso?: string,
  options?: RestoreDismissedClaimOptions,
): RestoreDismissedClaimResult {
  assertScientistActor(actor, "restore a dismissed claim");
  const targetClaim = project.claims.find((c) => c.id === claimId);
  if (!targetClaim) {
    throw new Error(`Claim "${claimId}" not found`);
  }
  if (targetClaim.retiredAt === undefined) {
    throw new TrackedChangeConflictError(`Cannot restore claim "${claimId}": claim is not retired`);
  }
  if (targetClaim.retiredKind !== "dismissed") {
    throw new TrackedChangeConflictError(
      `Cannot restore claim "${claimId}": only dismissed claims can be restored (retiredKind is "${targetClaim.retiredKind ?? "unknown"}")`,
    );
  }

  const now = nowIso ?? new Date().toISOString();
  const dismissalAt = targetClaim.retiredAt;
  const dismissalReason = (targetClaim.retiredReason ?? "").trim();

  const {
    retiredAt: _clearedRetiredAt,
    retiredReason: _clearedRetiredReason,
    retiredKind: _clearedRetiredKind,
    ...restClaim
  } = targetClaim;
  const restoredClaim: Claim = {
    ...restClaim,
    updatedAt: now,
  };

  // Preserve refinedFromCheckIds on all claims and never resurrect rejected trackedChanges.
  const nextClaims = project.claims.map((c) => (c.id === targetClaim.id ? restoredClaim : c));

  // Remove dismissal-created Focus notes linked to this claim while keeping unrelated guidance.
  const removedGuidanceIds: string[] = [];
  let nextGuidance = project.guidance;
  if (project.guidance !== undefined && project.guidance.length > 0) {
    const keptGuidance: ProjectGuidanceItem[] = [];
    for (const item of project.guidance) {
      const isDismissalNote =
        item.claimId === targetClaim.id &&
        (item.createdAt === dismissalAt ||
          (dismissalReason.length > 0 && item.text.trim() === dismissalReason));
      if (isDismissalNote) {
        removedGuidanceIds.push(item.id);
      } else {
        keptGuidance.push(item);
      }
    }
    nextGuidance = keptGuidance;
  }

  // Report linked checks whose source files were removed since dismissal.
  const removedSourceCheckIds: string[] = [];
  const removedSourceFilesSet = new Set<string>();
  const existingSourceFiles = options?.existingSourceFiles;
  for (const link of targetClaim.evidence) {
    const linkedCheck = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
    if (!linkedCheck) continue;
    let checkHasRemovedSource = false;
    if (linkedCheck.sourceRemovedFiles !== undefined && linkedCheck.sourceRemovedFiles.length > 0) {
      checkHasRemovedSource = true;
      for (const rel of linkedCheck.sourceRemovedFiles) {
        removedSourceFilesSet.add(rel);
      }
    }
    if (existingSourceFiles !== undefined) {
      for (const inp of linkedCheck.declaredInputs) {
        if (!existingSourceFiles.has(inp)) {
          checkHasRemovedSource = true;
          removedSourceFilesSet.add(inp);
        }
      }
      if (linkedCheck.passage?.sourceFile !== undefined && !existingSourceFiles.has(linkedCheck.passage.sourceFile)) {
        checkHasRemovedSource = true;
        removedSourceFilesSet.add(linkedCheck.passage.sourceFile);
      }
    }
    if (checkHasRemovedSource) {
      removedSourceCheckIds.push(linkedCheck.id);
    }
  }

  // Mark existing Answers on affected questions stale without clearing answerSummary or recomputing answerBasis.
  let nextProject: DraftProject = {
    ...project,
    claims: nextClaims,
    ...(nextGuidance !== undefined ? { guidance: nextGuidance } : {}),
    updatedAt: now,
  };
  const normalizedQuestions = getNormalizedProjectQuestions(nextProject);
  if (normalizedQuestions.length > 0) {
    const primaryQuestionId = normalizedQuestions[0]!.id ?? DEFAULT_QUESTION_ID;
    const affectedQuestionIds = new Set(getClaimQuestionIds(restoredClaim, primaryQuestionId));
    let anyQuestionMarked = false;
    const nextQuestions = normalizedQuestions.map((q) => {
      if (!affectedQuestionIds.has(q.id)) return q;
      if (q.answerSummary === undefined || q.answerSummary.trim().length === 0) return q;
      anyQuestionMarked = true;
      return {
        ...q,
        answerStaleReason: "edited" as const,
        updatedAt: now,
      };
    });
    if (anyQuestionMarked) {
      nextProject = syncPrimaryQuestionMirrors({
        ...nextProject,
        questions: nextQuestions,
        updatedAt: now,
      });
    }
  }

  return {
    project: nextProject,
    restoredClaim,
    removedGuidanceIds,
    removedSourceCheckIds,
    removedSourceFiles: Array.from(removedSourceFilesSet),
  };
}

export function detachEvidence(
  project: DraftProject,
  claimId: string,
  checkId: string,
  actor: ActorKind,
  nowIso?: string,
): DraftProject {
  assertScientistActor(actor, "detach evidence from a claim");
  const targetClaim = project.claims.find((c) => c.id === claimId);
  if (!targetClaim) {
    throw new Error(`Claim "${claimId}" not found`);
  }
  if (targetClaim.retiredAt !== undefined) {
    throw new Error(`Cannot detach evidence from retired claim "${claimId}"`);
  }
  if (!targetClaim.evidence.some((e) => e.checkId === checkId)) {
    throw new Error(`Check "${checkId}" is not linked to claim "${claimId}"`);
  }

  const now = nowIso ?? new Date().toISOString();
  return {
    ...project,
    claims: project.claims.map((claim) =>
      claim.id === claimId
        ? { ...claim, evidence: claim.evidence.filter((e) => e.checkId !== checkId), updatedAt: now }
        : claim,
    ),
    updatedAt: now,
  };
}

export function reclassifyEvidence(
  project: DraftProject,
  claimId: string,
  checkId: string,
  newRole: CheckRole,
  actor: ActorKind,
  nowIso?: string,
): DraftProject {
  assertScientistActor(actor, "reclassify evidence on a claim");
  if (!VALID_ROLES.has(newRole)) {
    throw new Error(`Invalid check role "${String(newRole)}"`);
  }
  const targetClaim = project.claims.find((c) => c.id === claimId);
  if (!targetClaim) {
    throw new Error(`Claim "${claimId}" not found`);
  }
  if (targetClaim.retiredAt !== undefined) {
    throw new Error(`Cannot reclassify evidence on retired claim "${claimId}"`);
  }
  if (!targetClaim.evidence.some((e) => e.checkId === checkId)) {
    throw new Error(`Check "${checkId}" is not linked to claim "${claimId}"`);
  }

  const now = nowIso ?? new Date().toISOString();
  return {
    ...project,
    claims: project.claims.map((claim) =>
      claim.id === claimId
        ? {
            ...claim,
            evidence: claim.evidence.map((e) => (e.checkId === checkId ? { ...e, role: newRole } : e)),
            updatedAt: now,
          }
        : claim,
    ),
    updatedAt: now,
  };
}

export function computeBriefingDiff(
  before: EvaluatedProject,
  after: EvaluatedProject,
  meta?: BriefingDiffMeta,
): BriefingDiff {
  const beforeClaims = new Map(before.claims.map((c) => [c.claim.id, c]));
  const afterClaims = new Map(after.claims.map((c) => [c.claim.id, c]));
  const statusTransitions: ClaimStatusTransition[] = [];

  for (const afterClaim of after.claims) {
    const id = afterClaim.claim.id;
    const beforeClaim = beforeClaims.get(id);
    if (!beforeClaim) {
      if (afterClaim.claim.retiredAt !== undefined) {
        statusTransitions.push({
          claimId: id,
          afterStatus: afterClaim.primaryStatus,
          afterK: afterClaim.predicates.K,
          summary: `Claim "${id}" added and retired (${afterClaim.primaryStatus}, K=${afterClaim.predicates.K})`,
        });
      } else {
        statusTransitions.push({
          claimId: id,
          afterStatus: afterClaim.primaryStatus,
          afterK: afterClaim.predicates.K,
          summary: `Claim "${id}" added (${afterClaim.primaryStatus}, K=${afterClaim.predicates.K})`,
        });
      }
    } else if (beforeClaim.claim.retiredAt === undefined && afterClaim.claim.retiredAt !== undefined) {
      statusTransitions.push({
        claimId: id,
        beforeStatus: beforeClaim.primaryStatus,
        beforeK: beforeClaim.predicates.K,
        summary: `Claim "${id}" retired (was ${beforeClaim.primaryStatus}, K=${beforeClaim.predicates.K})`,
      });
    } else if (
      afterClaim.claim.retiredAt === undefined &&
      (beforeClaim.primaryStatus !== afterClaim.primaryStatus ||
        beforeClaim.predicates.K !== afterClaim.predicates.K)
    ) {
      statusTransitions.push({
        claimId: id,
        beforeStatus: beforeClaim.primaryStatus,
        afterStatus: afterClaim.primaryStatus,
        beforeK: beforeClaim.predicates.K,
        afterK: afterClaim.predicates.K,
        summary: `Claim "${id}" changed from ${beforeClaim.primaryStatus} (K=${beforeClaim.predicates.K}) to ${afterClaim.primaryStatus} (K=${afterClaim.predicates.K})`,
      });
    }
  }

  for (const beforeClaim of before.claims) {
    const id = beforeClaim.claim.id;
    if (!afterClaims.has(id)) {
      statusTransitions.push({
        claimId: id,
        beforeStatus: beforeClaim.primaryStatus,
        beforeK: beforeClaim.predicates.K,
        summary: `Claim "${id}" retired (was ${beforeClaim.primaryStatus}, K=${beforeClaim.predicates.K})`,
      });
    }
  }

  const beforeCheckIds = new Set(Object.keys(before.project.checks));
  const addedCheckIds = Object.keys(after.project.checks).filter((id) => !beforeCheckIds.has(id));

  const linkedAsBreakIt = new Set<string>();
  for (const claim of after.project.claims) {
    for (const link of claim.evidence) {
      if (link.role === "break-it") linkedAsBreakIt.add(link.checkId);
    }
  }

  const newBreakItSummaries: BriefingDiff["newBreakItSummaries"] = [];
  for (const checkId of addedCheckIds) {
    const check = Object.hasOwn(after.project.checks, checkId) ? after.project.checks[checkId] : undefined;
    if (check && (check.role === "break-it" || linkedAsBreakIt.has(checkId))) {
      newBreakItSummaries.push({
        checkId: check.id,
        summary: check.result?.summary ?? check.summary,
        verdict: check.verdict,
      });
    }
  }

  const beforePendingIds = new Set(before.pendingChanges.map((c) => c.id));
  const newPendingChangeIds = after.pendingChanges
    .map((c) => c.id)
    .filter((id) => !beforePendingIds.has(id));

  return {
    statusTransitions,
    addedCheckIds,
    newBreakItSummaries,
    newPendingChangeIds,
    ...(meta?.elapsedMs !== undefined ? { elapsedMs: meta.elapsedMs } : {}),
    ...(meta?.stopReason !== undefined ? { stopReason: meta.stopReason } : {}),
  };
}

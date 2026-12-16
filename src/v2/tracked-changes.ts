// Trust-asymmetric tracked changes, append-only agent evidence, and briefing diff computation.

import { assertValidId, validateCheck, validateClaim } from "./store.ts";
import type {
  ActorKind,
  BriefingDiff,
  Check,
  CheckRole,
  Claim,
  ClaimEvidenceLink,
  ClaimStatusTransition,
  DraftProject,
  EvaluatedProject,
  EvidenceDirection,
  TrackedChange,
  TrackedChangeKind,
} from "./types.ts";

const VALID_ACTORS: ReadonlySet<string> = new Set<ActorKind>(["scientist", "agent"]);
const VALID_ROLES: ReadonlySet<string> = new Set<CheckRole>(["primary", "replication", "control", "break-it", "context"]);
const VALID_DIRECTIONS: ReadonlySet<string> = new Set<EvidenceDirection>(["same", "opposite"]);
const VALID_CHANGE_KINDS: ReadonlySet<string> = new Set<TrackedChangeKind>([
  "add-claim",
  "reword-claim",
  "retire-claim",
  "remove-evidence",
  "reclassify-evidence",
]);

export interface AppendCheckLink {
  claimId: string;
  role?: CheckRole;
  direction?: EvidenceDirection;
}

export interface ProposeChangeInput {
  id: string;
  kind: TrackedChangeKind;
  claimId: string;
  proposedText?: string;
  proposedEvidence?: ClaimEvidenceLink[];
  proposedCompetingGroupId?: string;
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
  const stampedCheck: Check = {
    ...clonedCheck,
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
    linksByClaimId.set(link.claimId, {
      checkId: stampedCheck.id,
      role,
      ...(link.direction !== undefined ? { direction: link.direction } : {}),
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
      }
    }
  } else {
    if (!existingClaim) {
      throw new Error(`Cannot propose ${proposal.kind} for non-existent claim "${proposal.claimId}"`);
    }
    if (proposal.kind === "reword-claim") {
      assertForbiddenProposalFields(proposal, ["proposedEvidence", "targetCheckId", "proposedRole"]);
      if (typeof proposal.proposedText !== "string" || proposal.proposedText.trim().length === 0) {
        throw new Error("reword-claim proposal requires non-empty proposedText");
      }
      if (proposal.proposedCompetingGroupId !== undefined) {
        assertValidId(proposal.proposedCompetingGroupId, "proposal.proposedCompetingGroupId");
      }
    } else if (proposal.kind === "retire-claim") {
      assertForbiddenProposalFields(proposal, [
        "proposedText",
        "proposedEvidence",
        "proposedCompetingGroupId",
        "targetCheckId",
        "proposedRole",
      ]);
    } else if (proposal.kind === "remove-evidence") {
      assertForbiddenProposalFields(proposal, [
        "proposedText",
        "proposedEvidence",
        "proposedCompetingGroupId",
        "proposedRole",
      ]);
      const targetCheckId = assertValidId(proposal.targetCheckId, "proposal.targetCheckId");
      if (!existingClaim.evidence.some((e) => e.checkId === targetCheckId)) {
        throw new Error(`Claim "${existingClaim.id}" has no linked check "${targetCheckId}" to remove`);
      }
    } else if (proposal.kind === "reclassify-evidence") {
      assertForbiddenProposalFields(proposal, ["proposedText", "proposedEvidence", "proposedCompetingGroupId"]);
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

export function acceptChange(
  project: DraftProject,
  changeId: string,
  actor: ActorKind,
  nowIso?: string,
): DraftProject {
  assertScientistActor(actor, "accept a tracked change");

  const changeIndex = project.trackedChanges.findIndex((c) => c.id === changeId);
  if (changeIndex === -1) {
    throw new Error(`Tracked change "${changeId}" not found`);
  }
  const change = project.trackedChanges[changeIndex]!;
  if (change.status !== "pending") {
    throw new Error(`Tracked change "${changeId}" is already ${change.status}`);
  }

  const now = nowIso ?? new Date().toISOString();
  let nextClaims: Claim[];

  switch (change.kind) {
    case "add-claim": {
      if (project.claims.some((c) => c.id === change.claimId)) {
        throw new Error(`Cannot accept add-claim: claim "${change.claimId}" already exists`);
      }
      if (!change.proposedText || change.proposedText.trim().length === 0) {
        throw new Error(`Tracked change "${change.id}" is missing proposedText`);
      }
      const newClaim: Claim = {
        id: change.claimId,
        text: change.proposedText,
        evidence: change.proposedEvidence ? change.proposedEvidence.map((e) => ({ ...e })) : [],
        ...(change.proposedCompetingGroupId !== undefined ? { competingGroupId: change.proposedCompetingGroupId } : {}),
        authoredBy: { ...change.authoredBy },
        createdAt: now,
        updatedAt: now,
      };
      validateClaim(newClaim);
      nextClaims = [...project.claims, newClaim];
      break;
    }

    case "reword-claim": {
      if (!change.proposedText || change.proposedText.trim().length === 0) {
        throw new Error(`Tracked change "${change.id}" is missing proposedText`);
      }
      const targetIdx = project.claims.findIndex((c) => c.id === change.claimId);
      if (targetIdx === -1) {
        throw new Error(`Cannot accept reword-claim: claim "${change.claimId}" does not exist`);
      }
      nextClaims = project.claims.map((claim, idx) =>
        idx === targetIdx
          ? {
              ...claim,
              text: change.proposedText!,
              ...(change.proposedCompetingGroupId !== undefined
                ? { competingGroupId: change.proposedCompetingGroupId }
                : {}),
              updatedAt: now,
            }
          : claim,
      );
      break;
    }

    case "retire-claim": {
      if (!project.claims.some((c) => c.id === change.claimId)) {
        throw new Error(`Cannot accept retire-claim: claim "${change.claimId}" does not exist`);
      }
      nextClaims = project.claims.filter((c) => c.id !== change.claimId);
      break;
    }

    case "remove-evidence": {
      const targetCheckId = change.targetCheckId;
      if (!targetCheckId) {
        throw new Error(`Tracked change "${change.id}" is missing targetCheckId`);
      }
      const targetClaim = project.claims.find((c) => c.id === change.claimId);
      if (!targetClaim) {
        throw new Error(`Cannot accept remove-evidence: claim "${change.claimId}" does not exist`);
      }
      if (!targetClaim.evidence.some((e) => e.checkId === targetCheckId)) {
        throw new Error(`Cannot accept remove-evidence: check "${targetCheckId}" is not linked to claim "${change.claimId}"`);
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
        throw new Error(`Tracked change "${change.id}" is missing valid targetCheckId or proposedRole`);
      }
      const targetClaim = project.claims.find((c) => c.id === change.claimId);
      if (!targetClaim) {
        throw new Error(`Cannot accept reclassify-evidence: claim "${change.claimId}" does not exist`);
      }
      if (!targetClaim.evidence.some((e) => e.checkId === targetCheckId)) {
        throw new Error(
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
      return { ...item, status: "accepted" as const, resolvedAt: now };
    }
    if (change.kind === "retire-claim" && item.status === "pending" && item.claimId === change.claimId) {
      return { ...item, status: "rejected" as const, resolvedAt: now };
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

export function rejectChange(
  project: DraftProject,
  changeId: string,
  actor: ActorKind,
  nowIso?: string,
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
  const nextTrackedChanges = project.trackedChanges.map((item, idx) =>
    idx === changeIndex ? { ...item, status: "rejected" as const, resolvedAt: now } : item,
  );

  return {
    ...project,
    trackedChanges: nextTrackedChanges,
    updatedAt: now,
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
      statusTransitions.push({
        claimId: id,
        afterStatus: afterClaim.primaryStatus,
        afterK: afterClaim.predicates.K,
        summary: `Claim "${id}" added (${afterClaim.primaryStatus}, K=${afterClaim.predicates.K})`,
      });
    } else if (
      beforeClaim.primaryStatus !== afterClaim.primaryStatus ||
      beforeClaim.predicates.K !== afterClaim.predicates.K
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

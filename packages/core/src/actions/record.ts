import { canonicalJson, sha256Hex } from "../canonical";
import type {
  ActionOutcome, ActionRecord, ActionState, AuditEvent, SettledState, UpstreamOutcome, UpstreamReply, Verification,
} from "./types";

const digest = (kind: string, value: unknown) => sha256Hex(canonicalJson({ kind, value }));

export function requestDigest(definition: unknown, scope: ActionRecord["scope"], args: unknown): Promise<string> {
  return digest("vayro.action.request/1", { definition, scope, arguments: args });
}

/** Leaves out the revision, so that a new release does not hide an unresolved write. */
export function duplicateDigest(scope: ActionRecord["scope"], toolId: string, args: unknown): Promise<string> {
  const { workspaceId, projectId, identity } = scope;
  return digest("vayro.action.duplicate/1", { workspaceId, projectId, userId: identity.userId, toolId, arguments: args });
}

/** Covers every field that is fixed when the action is proposed. */
export function approvalDigest(record: Omit<ActionRecord, "approvalDigest">): Promise<string> {
  const { schema, id, idempotencyKey, scope, action, hiddenCharacters, unresolvedIds, createdAt, expiresAt } = record;
  return digest("vayro.action.approval/1", {
    schema, id, idempotencyKey, scope, action, arguments: record.arguments, hiddenCharacters, unresolvedIds,
    createdAt, expiresAt, requestDigest: record.requestDigest, duplicateDigest: record.duplicateDigest,
  });
}

/** Picks each field by name, so a field added to the record cannot leak into the log. */
export function auditEvent(type: AuditEvent["type"], record: ActionRecord, at: number): AuditEvent {
  const { attempt } = record;
  return {
    schema: "vayro.action-audit/1",
    type,
    at,
    actionId: record.id,
    workspaceId: record.scope.workspaceId,
    projectId: record.scope.projectId,
    revision: record.scope.revision,
    toolId: record.action.toolId,
    effect: record.action.effect,
    state: record.state,
    upstream: attempt?.upstream ?? null,
    httpStatus: attempt?.status ?? null,
    verification: record.verification.result,
    durationMs: attempt && attempt.endedAt !== null ? Math.max(0, attempt.endedAt - attempt.startedAt) : null,
  };
}

/** Only a clear refusal counts as failed. Anything ambiguous is unknown. */
export function classifyReply(reply: UpstreamReply): { upstream: UpstreamOutcome; status: number | null } {
  if (reply.sent === false) return { upstream: "not_sent", status: null };
  const status = Number.isInteger(reply.status) ? reply.status : null;
  if (status !== null && status >= 200 && status < 300) return { upstream: "accepted", status };
  // 408: the upstream gave up waiting, perhaps part-way through.
  if (status !== null && status >= 400 && status < 500 && status !== 408) return { upstream: "rejected", status };
  // A 5xx may come after the change was saved, and a redirect often does.
  return { upstream: "unknown", status };
}

/**
 * A matching read never upgrades an unknown write: the record could have looked
 * that way already, or someone else could have changed it.
 */
export function settledState(upstream: UpstreamOutcome, verification: Verification): SettledState {
  if (upstream === "not_sent" || upstream === "rejected") return "failed";
  if (upstream === "unknown" || verification === "mismatched") return "uncertain";
  return verification === "matched" ? "verified" : "accepted";
}

export const isSettled = (state: ActionState): state is SettledState =>
  state === "accepted" || state === "verified" || state === "uncertain" || state === "failed";

function describe(
  state: SettledState, upstream: UpstreamOutcome | null, { result: verification, later }: ActionRecord["verification"],
): string {
  switch (state) {
    case "verified":
      return later?.result === "mismatched"
        ? "The upstream accepted the change, and a read showed the expected result. The latest read no longer shows it, so it may have been changed since."
        : "The upstream accepted the change, and a later read showed the expected result.";
    case "accepted":
      return verification === "unavailable"
        ? "The upstream accepted the change, but the result could not be checked."
        : "The upstream accepted the change. The result has not been checked.";
    case "failed":
      return upstream === "rejected" ? "The upstream refused the change." : "The change was not sent.";
    case "uncertain":
      if (upstream === "accepted") {
        return "The upstream accepted the change, but a later read did not show it. Check the upstream before trying again.";
      }
      return verification === "matched"
        ? "It is not known whether this change was applied. The upstream currently shows the expected values, which may have another cause."
        : "It is not known whether this change was applied. Check the upstream before trying again.";
  }
}

export function outcomeOf(
  record: ActionRecord, state: SettledState, extra: { replayed: boolean; recorded: boolean; result?: unknown },
): ActionOutcome {
  return {
    ok: state === "accepted" || state === "verified",
    kind: "outcome",
    actionId: record.id,
    state,
    verification: record.verification.result,
    status: record.attempt?.status ?? null,
    message: describe(state, record.attempt?.upstream ?? null, record.verification),
    ...extra,
  };
}

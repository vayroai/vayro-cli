import type { Tool } from "../types";
import { validateConfig } from "../validate";
import { argumentsText, checkArguments } from "./arguments";
import { compareReadBack, planReadBack, readBackProblems } from "./readBack";
import {
  approvalDigest, auditEvent, classifyReply, duplicateDigest, isSettled, outcomeOf, requestDigest, settledState,
} from "./record";
import {
  ACTION_LIMITS, type ActionDeps, type ActionOutcome, type ActionRecord, type ActionSummary, type AuditEvent,
  type Definition, type Problem, type ReadBack, type ReadBackPlan, type RecordKey, type Refusal, type RefusalCode,
  type Scope, type SendUpstream, type UpstreamReply, type Verification,
} from "./types";

const KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const MESSAGES: Record<RefusalCode, string> = {
  invalid_request: "The request is not valid.",
  unknown_tool: "This tool is disabled or does not exist.",
  not_a_write: "This tool only reads, so it needs no approval.",
  invalid_arguments: "The arguments do not match what this tool declares.",
  invalid_read_back: "The read-back check is not valid for this tool.",
  idempotency_conflict: "This idempotency key was already used for a different request.",
  not_found: "This action does not exist.",
  not_allowed: "Only the person this action runs as can do this.",
  approval_required: "A person must approve this action first.",
  approval_denied: "This action was denied.",
  approval_expired: "This approval has expired. Request a new one.",
  approval_mismatch: "This request is not the one that was approved.",
  already_decided: "This action was already decided.",
  in_progress: "This action has already started. Check its status instead of sending it again.",
  not_checkable: "This action cannot be checked.",
  conflict: "This action changed at the same time. Load it again.",
  store_unavailable: "The action could not be recorded, so nothing was sent.",
};
const refuse = (code: RefusalCode, problems?: Problem[]): Refusal =>
  ({ ok: false, kind: "refused", code, message: MESSAGES[code], ...(problems ? { problems } : {}) });

class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.code);
  }
}
const stop = (code: RefusalCode, problems?: Problem[]): never => { throw new Refused(refuse(code, problems)); };
async function guarded<T>(work: () => Promise<T>): Promise<T | Refusal> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    throw error;
  }
}
/** Runs a synchronous check now and holds back its refusal, for callers that may not need it. */
function attempt<T>(work: () => T): { value: T } | { refused: Refused } {
  try {
    return { value: work() };
  } catch (error) {
    if (error instanceof Refused) return { refused: error };
    throw error;
  }
}
/** Store errors may quote a row, so they are never passed on. */
async function stored<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch {
    return stop("store_unavailable");
  }
}

type Bound = {
  scope: Scope; write: Tool; read: Tool | null; readBack: ReadBack | null; summary: ActionSummary; definition: unknown;
};

function readScope(input: Scope): Scope {
  const { workspaceId, projectId, revision, identity } = input ?? {};
  const text = (value: unknown) => typeof value === "string" && value !== "" && value.length <= 256;
  if (!text(workspaceId) || !text(projectId) || !Number.isSafeInteger(revision) || revision < 0 ||
      !text(identity?.userId) || !(identity.connectionId === null || text(identity.connectionId))) stop("invalid_request");
  return { workspaceId, projectId, revision, identity: { userId: identity.userId, connectionId: identity.connectionId } };
}

/** Works on copies, so nothing can change across the awaits that follow. */
function bind(source: Definition, scopeInput: Scope): Bound {
  const scope = readScope(scopeInput);
  const checked = validateConfig(source.config);
  if (!checked.ok) return stop("invalid_request", checked.errors);
  const { config } = checked;
  const write = config.tools.find((tool) => tool.id === source.toolId);
  if (!write || !write.enabled) return stop("unknown_tool");
  if (write.effect === "read") return stop("not_a_write");
  let readBack: ReadBack | null = null;
  let read: Tool | null = null;
  if (source.readBack !== undefined) {
    const problems = readBackProblems(config, write, source.readBack);
    if (problems.length) stop("invalid_read_back", problems);
    readBack = structuredClone(source.readBack);
    read = config.tools.find((tool) => tool.id === readBack!.toolId)!;
  }
  return {
    scope, write, read, readBack,
    summary: {
      toolId: write.id, name: write.name, title: write.title, description: write.description, effect: write.effect,
      method: write.method, path: write.path, baseUrl: config.upstream.baseUrl, readBackToolId: read?.id ?? null,
    },
    // Destination and auth too, in case a definition changes without a new revision.
    definition: { upstream: config.upstream, write, read, readBack },
  };
}

const clock = (deps: ActionDeps) => (deps.now ?? Date.now)();
const keyOf = (record: ActionRecord): RecordKey =>
  ({ workspaceId: record.scope.workspaceId, projectId: record.scope.projectId, id: record.id });

/** A stored record whose fixed fields no longer match its digest is not trusted. */
async function load(deps: ActionDeps, key: RecordKey): Promise<ActionRecord> {
  const record = await stored(deps.store.get({ workspaceId: key.workspaceId, projectId: key.projectId, id: key.id }));
  if (!record || record.id !== key.id || record.scope.workspaceId !== key.workspaceId ||
      record.scope.projectId !== key.projectId) return stop("not_found");
  if (await approvalDigest(record) !== record.approvalDigest) stop("approval_mismatch");
  return record;
}

/** Returns the new record, or null if someone else changed it first. */
async function advance(
  deps: ActionDeps, record: ActionRecord, change: Partial<ActionRecord>, type: AuditEvent["type"], at: number,
): Promise<ActionRecord | null> {
  const next: ActionRecord = { ...record, ...change, version: record.version + 1 };
  return await stored(deps.store.replace(next, record.version, auditEvent(type, next, at))) ? next : null;
}

export type ProposeInput = {
  definition: Definition;
  scope: Scope;
  arguments: unknown;
  /** Chosen per intended write. A client that repeats a call must repeat the key. */
  idempotencyKey: string;
  ttlMs?: number;
};

/**
 * Checks a write and stores it for a person to approve. Sends nothing upstream.
 * Repeating a key returns the first record, whatever its state. After a new
 * release that holds only for a settled one, which can no longer be sent.
 */
export function proposeAction(
  deps: ActionDeps, input: ProposeInput,
): Promise<{ ok: true; created: boolean; record: ActionRecord } | Refusal> {
  return guarded(async () => {
    const { idempotencyKey, ttlMs = ACTION_LIMITS.defaultTtlMs } = input;
    if (typeof idempotencyKey !== "string" || !KEY.test(idempotencyKey) || !Number.isSafeInteger(ttlMs) ||
        ttlMs < ACTION_LIMITS.minTtlMs || ttlMs > ACTION_LIMITS.maxTtlMs) stop("invalid_request");
    const bound = bind(input.definition, input.scope);
    const args = checkArguments(bound.write, input.arguments);
    if (!args.ok) return stop("invalid_arguments", args.problems);

    const { scope } = bound;
    const duplicates = await duplicateDigest(scope, bound.write.id, args.value);
    const unresolvedIds = await stored(deps.store.findUnresolved({
      workspaceId: scope.workspaceId, projectId: scope.projectId, duplicateDigest: duplicates,
    }));
    const createdAt = clock(deps);
    const draft: Omit<ActionRecord, "approvalDigest"> = {
      schema: "vayro.action/1",
      id: (deps.newId ?? (() => crypto.randomUUID()))(),
      version: 1,
      idempotencyKey,
      scope,
      action: bound.summary,
      arguments: args.value,
      hiddenCharacters: args.hiddenCharacters,
      unresolvedIds: [...unresolvedIds].sort(),
      createdAt,
      expiresAt: createdAt + ttlMs,
      requestDigest: await requestDigest(bound.definition, scope, args.value),
      duplicateDigest: duplicates,
      state: "pending",
      decision: null,
      attempt: null,
      verification: { result: bound.readBack ? "not_run" : "not_configured", at: null, plan: null },
    };
    const record: ActionRecord = { ...draft, approvalDigest: await approvalDigest(draft) };
    const saved = await stored(deps.store.insert(record, auditEvent("proposed", record, createdAt)));
    if (saved.inserted) return { ok: true as const, created: true, record };
    const existing = await load(deps, keyOf(saved.record));
    // The duplicate digest leaves out the account, and a write to another account is another request.
    const sameRequest = existing.requestDigest === record.requestDigest || (isSettled(existing.state) &&
      existing.duplicateDigest === record.duplicateDigest &&
      existing.scope.identity.connectionId === scope.identity.connectionId);
    if (!sameRequest || existing.scope.identity.userId !== scope.identity.userId ||
        existing.idempotencyKey !== idempotencyKey) stop("idempotency_conflict");
    return { ok: true as const, created: false, record: existing };
  });
}

export type DecideInput = RecordKey & {
  /**
   * The signed-in person, from an interactive browser session. An MCP token, a
   * management grant or a client's own confirmation prompt does not qualify.
   */
  approverId: string;
  /** `approvalDigest` of the record that was shown to them. */
  approvalDigest: string;
  approve: boolean;
};

/** Records one final decision by the person the write runs as. */
export function decideAction(
  deps: ActionDeps, input: DecideInput,
): Promise<{ ok: true; record: ActionRecord } | Refusal> {
  return guarded(async () => {
    const { approverId, approve } = input;
    const shown = input.approvalDigest;
    if (typeof approve !== "boolean") stop("invalid_request");
    const record = await load(deps, input);
    if (record.scope.identity.userId !== approverId) stop("not_allowed");
    if (record.approvalDigest !== shown) stop("approval_mismatch");
    if (record.state !== "pending") stop("already_decided");
    const at = clock(deps);
    if (at >= record.expiresAt) stop("approval_expired");
    const next = await advance(deps, record, {
      state: approve ? "approved" : "denied", decision: { approved: approve, approverId, at },
    }, approve ? "approved" : "denied", at);
    return next ? { ok: true as const, record: next } : stop("conflict");
  });
}

async function runReadBack(
  record: ActionRecord, bound: Bound, plan: ReadBackPlan | null, send: SendUpstream,
): Promise<Verification> {
  if (!plan || !bound.read) return "unavailable";
  try {
    return compareReadBack(plan, await send({
      purpose: "read_back", actionId: record.id, toolId: bound.read.id, toolName: bound.read.name,
      scope: structuredClone(bound.scope), arguments: structuredClone(plan.arguments),
    }));
  } catch {
    return "unavailable";
  }
}

export type RunInput = {
  id: string;
  /** The definition and scope that are live now. Any difference from the approved ones stops the write. */
  definition: Definition;
  scope: Scope;
  /** What the client asks to send now. It must equal what was approved. */
  arguments: unknown;
};

/**
 * Sends an approved write at most once, then looks for its effect. It never
 * retries. That is not exactly-once execution: when the reply is lost the write
 * may or may not have happened, and the outcome stays `uncertain`.
 *
 * A settled action is reported to the same person for the same tool and
 * arguments, even if the project or their upstream account has changed since.
 */
export function runAction(
  deps: ActionDeps, input: RunInput, send: SendUpstream,
): Promise<ActionOutcome | Refusal> {
  return guarded(async () => {
    // Everything is read from the input before the first await.
    const { id } = input;
    const { toolId } = input.definition;
    const scope = readScope(input.scope);
    const asked = argumentsText(input.arguments);
    const live = attempt(() => {
      const bound = bind(input.definition, scope);
      const args = checkArguments(bound.write, input.arguments);
      return args.ok ? { bound, args: args.value } : stop("invalid_arguments", args.problems);
    });
    const record = await load(deps, { workspaceId: scope.workspaceId, projectId: scope.projectId, id });
    if (record.scope.identity.userId !== scope.identity.userId) stop("not_found");
    // Before the live definition counts: a release must not hide what already happened.
    if (isSettled(record.state) && toolId === record.action.toolId && asked === argumentsText(record.arguments)) {
      return outcomeOf(record, record.state, { replayed: true, recorded: true });
    }
    if ("refused" in live) throw live.refused;
    const { bound, args } = live.value;
    if (await requestDigest(bound.definition, scope, args) !== record.requestDigest) stop("approval_mismatch");

    if (record.state === "executing") stop("in_progress");
    if (record.state === "denied") stop("approval_denied");
    const startedAt = clock(deps);
    if (startedAt >= record.expiresAt) stop("approval_expired");
    if (record.state !== "approved" || !record.decision?.approved ||
        record.decision.approverId !== scope.identity.userId) stop("approval_required");

    // Only one caller can win this step. If its result is unknown, nothing is sent.
    const claimed = await advance(deps, record, {
      state: "executing", attempt: { startedAt, endedAt: null, upstream: null, status: null },
    }, "started", startedAt);
    if (!claimed) return stop("in_progress");

    const reply = await sendOnce(deps, claimed, bound, send);
    const { upstream, status } = classifyReply(reply ?? { sent: true, status: NaN });
    const endedAt = clock(deps);
    const body = reply?.sent ? reply.body : undefined;

    // Stored before the read-back, so a crash there cannot lose a known result.
    let verification: Verification = bound.readBack ? "not_run" : "not_configured";
    const plan = bound.readBack && (upstream === "accepted" || upstream === "unknown")
      ? planReadBack(bound.readBack, bound.read!, claimed.arguments, body) : null;
    let state = settledState(upstream, verification);
    let current: ActionRecord = {
      ...claimed, state, attempt: { startedAt, endedAt, upstream, status }, verification: { result: verification, at: null, plan },
    };
    let recorded = await save(deps, claimed, current, "settled", endedAt);
    if (recorded) current = { ...current, version: claimed.version + 1 };

    if (bound.readBack && state !== "failed") {
      verification = await runReadBack(claimed, bound, plan, send);
      state = settledState(upstream, verification);
      const at = clock(deps);
      const checked: ActionRecord = { ...current, state, verification: { result: verification, at, plan } };
      if (recorded) recorded = await save(deps, current, checked, "checked", at);
      current = checked;
    }
    return outcomeOf(current, state, { replayed: false, recorded, ...(body === undefined ? {} : { result: body }) });
  });
}

/** Null means the request may have been sent and its result is not known. */
async function sendOnce(
  deps: ActionDeps, record: ActionRecord, bound: Bound, send: SendUpstream,
): Promise<UpstreamReply | null> {
  // Checked after the claim, so two copies of one write cannot both miss each other.
  try {
    const others = await deps.store.findUnresolved({
      workspaceId: bound.scope.workspaceId, projectId: bound.scope.projectId, duplicateDigest: record.duplicateDigest,
    });
    if (others.some((id) => id !== record.id && !record.unresolvedIds.includes(id))) return { sent: false };
  } catch {
    return { sent: false };
  }
  if (clock(deps) >= record.expiresAt) return { sent: false };
  try {
    return await send({
      purpose: "write", actionId: record.id, toolId: bound.write.id, toolName: bound.write.name,
      scope: structuredClone(bound.scope), arguments: structuredClone(record.arguments),
    });
  } catch {
    return null;
  }
}

/** After a write has been sent, a storage problem must not hide what happened. */
async function save(
  deps: ActionDeps, from: ActionRecord, to: ActionRecord, type: AuditEvent["type"], at: number,
): Promise<boolean> {
  try {
    return await advance(deps, from, to, type, at) !== null;
  } catch {
    return false;
  }
}

export type CheckInput = { id: string; definition: Definition; scope: Scope };

/**
 * Repeats the read-back of a settled write, for example when the upstream was
 * slow to show it. Sends no write, and an unknown write stays `uncertain`.
 *
 * If the definition, revision or upstream account changed since the approval,
 * nothing is read and the stored outcome is returned as it is.
 */
export function checkAction(
  deps: ActionDeps, input: CheckInput, send: SendUpstream,
): Promise<ActionOutcome | Refusal> {
  return guarded(async () => {
    const { id } = input;
    const { toolId } = input.definition;
    const scope = readScope(input.scope);
    const live = attempt(() => bind(input.definition, scope));
    const record = await load(deps, { workspaceId: scope.workspaceId, projectId: scope.projectId, id });
    if (record.scope.identity.userId !== scope.identity.userId) stop("not_found");
    if (toolId !== record.action.toolId) stop("approval_mismatch");
    const settled = isSettled(record.state) ? record.state : null;
    if ("refused" in live) {
      if (!settled) throw live.refused;
      return outcomeOf(record, settled, { replayed: true, recorded: true });
    }
    const bound = live.value;
    if (await requestDigest(bound.definition, scope, record.arguments) !== record.requestDigest) {
      return settled ? outcomeOf(record, settled, { replayed: true, recorded: true }) : stop("approval_mismatch");
    }
    const { plan } = record.verification;
    const upstream = record.attempt?.upstream;
    if (!settled || !upstream || !plan) return stop("not_checkable");
    const result = await runReadBack(record, bound, plan, send);
    const at = clock(deps);
    // No answer is not evidence against an earlier one.
    const kept = result === "unavailable" && ["matched", "mismatched"].includes(record.verification.result);
    let verification: ActionRecord["verification"] = kept ? record.verification : { result, at, plan };
    // The effect was seen once. A later difference is news about the upstream, not about this write.
    if (settled === "verified" && (result === "matched" || result === "mismatched")) {
      verification = { ...record.verification, later: { result, at } };
    }
    const state = settledState(upstream, verification.result);
    const next = await advance(deps, record, { state, verification }, "checked", at);
    return next ? outcomeOf(next, state, { replayed: true, recorded: true }) : stop("conflict");
  });
}

/**
 * Marks a write that never reported back, because its process stopped, as
 * `uncertain`. Pass a wait well above the longest upstream timeout. If the
 * process was only slow, its later result is returned with `recorded: false`.
 */
export function recoverAction(
  deps: ActionDeps, key: RecordKey, staleAfterMs: number,
): Promise<ActionOutcome | Refusal> {
  return guarded(async () => {
    if (!Number.isSafeInteger(staleAfterMs) || staleAfterMs <= 0) stop("invalid_request");
    const record = await load(deps, key);
    if (isSettled(record.state)) return outcomeOf(record, record.state, { replayed: true, recorded: true });
    const at = clock(deps);
    if (record.state !== "executing" || !record.attempt) return stop("approval_required");
    if (at - record.attempt.startedAt < staleAfterMs) return stop("in_progress");
    const next = await advance(deps, record, {
      state: "uncertain", attempt: { ...record.attempt, endedAt: at, upstream: "unknown" },
    }, "recovered", at);
    return next ? outcomeOf(next, "uncertain", { replayed: true, recorded: true }) : stop("conflict");
  });
}

/** True if the record is what `approvalDigest` was computed from. Use before showing it to a person. */
export async function isIntact(record: ActionRecord): Promise<boolean> {
  return record.approvalDigest === await approvalDigest(record);
}

/** `expired` is never stored. It is a pending or approved action whose time has passed. */
export function displayState(record: ActionRecord, now: number): ActionRecord["state"] | "expired" {
  return (record.state === "pending" || record.state === "approved") && now >= record.expiresAt ? "expired" : record.state;
}


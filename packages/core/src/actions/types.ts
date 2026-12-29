import type { Config, Effect } from "../types";

export const ACTION_LIMITS = {
  defaultTtlMs: 10 * 60_000,
  minTtlMs: 30_000,
  maxTtlMs: 30 * 60_000,
  argumentCharacters: 200_000,
  argumentNodes: 10_000,
  argumentDepth: 32,
  problems: 20,
  expectedFields: 20,
} as const;

/** The tenant, project and published revision. Take all three from the server, never from a tool call. */
export type Target = { workspaceId: string; projectId: string; revision: number };

/**
 * Who the write runs as. `connectionId` is an opaque reference to the upstream
 * account in use (null if there is none). It must change when that account
 * changes, and must never be a token.
 */
export type Identity = { userId: string; connectionId: string | null };

export type Scope = Target & { identity: Identity };

/** Path segments into JSON. Numbers are array positions. */
export type JsonPath = readonly (string | number)[];
export type ValueSource =
  | { from: "argument"; path: JsonPath }
  /** The body of the write's own response, such as a created record's id. */
  | { from: "result"; path: JsonPath }
  | { from: "constant"; value: string | number | boolean | null };

/**
 * An owner-reviewed way to look for the effect of a write, using an enabled
 * GET tool of the same config. It is part of what the human approves.
 */
export type ReadBack = {
  toolId: string;
  /** Flat path and query arguments of the read tool. */
  arguments: Readonly<Record<string, ValueSource>>;
  expect:
    | { kind: "absent" }
    | { kind: "fields"; fields: readonly { path: JsonPath; equals: ValueSource }[] };
};

/** The published definition. The caller of a tool must not be able to influence it. */
export type Definition = { config: Config; toolId: string; readBack?: ReadBack };

/**
 * - `accepted`: the upstream reported success. Nothing has confirmed the effect.
 * - `verified`: accepted, and a later read showed the expected state.
 * - `uncertain`: the write may or may not have taken effect.
 * - `failed`: the upstream refused the write, or it was never sent.
 */
export type ActionState =
  | "pending" | "approved" | "denied" | "executing"
  | "accepted" | "verified" | "uncertain" | "failed";
export type SettledState = Extract<ActionState, "accepted" | "verified" | "uncertain" | "failed">;

/** What is known about the write itself, whatever a later read showed. */
export type UpstreamOutcome = "not_sent" | "accepted" | "rejected" | "unknown";
export type Verification = "not_configured" | "not_run" | "matched" | "mismatched" | "unavailable";

/** Resolved once, straight after the write, so that a later check looks for the same thing. */
export type ReadBackPlan = {
  toolId: string;
  arguments: Record<string, unknown>;
  expect: { kind: "absent" } | { kind: "fields"; fields: { path: (string | number)[]; equals: unknown }[] };
};

/** What the approver must be shown, together with the exact arguments. */
export type ActionSummary = {
  toolId: string;
  name: string;
  title: string;
  description: string;
  effect: Exclude<Effect, "read">;
  method: string;
  path: string;
  baseUrl: string;
  readBackToolId: string | null;
};

/**
 * Plain JSON. It holds the raw arguments, so treat it as customer data:
 * encrypt it at rest, restrict it to its workspace and keep it out of logs.
 */
export type ActionRecord = {
  schema: "vayro.action/1";
  id: string;
  version: number;
  idempotencyKey: string;
  scope: Scope;
  action: ActionSummary;
  arguments: Record<string, unknown>;
  /** Locations of invisible or text-direction characters. Point them out to the approver. */
  hiddenCharacters: string[];
  /** Same write by the same user, still running or uncertain when this was proposed. Warn the approver. */
  unresolvedIds: string[];
  createdAt: number;
  expiresAt: number;
  /** Definition, scope and arguments. */
  requestDigest: string;
  /** Tool, user and arguments, ignoring the revision. Finds possible duplicates. */
  duplicateDigest: string;
  /** Everything the approver saw, including the expiry. */
  approvalDigest: string;
  state: ActionState;
  decision: { approved: boolean; approverId: string; at: number } | null;
  attempt: {
    startedAt: number;
    endedAt: number | null;
    upstream: UpstreamOutcome | null;
    status: number | null;
  } | null;
  verification: {
    result: Verification;
    at: number | null;
    plan: ReadBackPlan | null;
    /** The latest read after the write was verified. Absent if there was none. It never changes the state. */
    later?: { result: "matched" | "mismatched"; at: number };
  };
};

/** Safe for the activity log. Holds no arguments, digests, results, users or upstream messages. */
export type AuditEvent = {
  schema: "vayro.action-audit/1";
  type: "proposed" | "approved" | "denied" | "started" | "settled" | "checked" | "recovered";
  at: number;
  /** Look up the user, approver and arguments through the access-controlled record. */
  actionId: string;
  workspaceId: string;
  projectId: string;
  revision: number;
  toolId: string;
  effect: ActionSummary["effect"];
  state: ActionState;
  upstream: UpstreamOutcome | null;
  httpStatus: number | null;
  verification: Verification;
  durationMs: number | null;
};

export type RecordKey = { workspaceId: string; projectId: string; id: string };

/**
 * Durable, linearizable storage, such as one PostgreSQL table read from the
 * primary. A cache or an eventually consistent store (Workers KV) is not
 * enough: two requests could then both claim one approval.
 *
 * Writes commit before the promise resolves, and commit the audit event in the
 * same transaction. A rejected promise means the result is unknown.
 */
export interface ActionStore {
  /**
   * Inserts under a unique constraint on (workspaceId, projectId, userId,
   * idempotencyKey). On conflict it changes nothing, writes no event and
   * returns the existing record. Keep keys for as long as a client may retry.
   */
  insert(record: ActionRecord, event: AuditEvent): Promise<{ inserted: boolean; record: ActionRecord }>;
  /** Filters on all three fields. Another tenant's id is simply not found. */
  get(key: RecordKey): Promise<ActionRecord | null>;
  /** One atomic UPDATE ... WHERE version = expectedVersion. False if no row matched. */
  replace(record: ActionRecord, expectedVersion: number, event: AuditEvent): Promise<boolean>;
  /** Ids in state `executing` or `uncertain` with this digest, in this project. */
  findUnresolved(key: Omit<RecordKey, "id"> & { duplicateDigest: string }): Promise<string[]>;
}

export type UpstreamCall = {
  readonly purpose: "write" | "read_back";
  readonly actionId: string;
  readonly toolId: string;
  readonly toolName: string;
  readonly scope: Scope;
  /** Send exactly these. */
  readonly arguments: Record<string, unknown>;
};
export type UpstreamReply = { sent: false } | { sent: true; status: number; body?: unknown };
/**
 * Sends one request as `scope.identity`, with a timeout, without retrying and
 * without following redirects. Return `{ sent: false }` only when no byte can
 * have reached the upstream. Throw for anything else that went wrong.
 */
export type SendUpstream = (call: UpstreamCall) => Promise<UpstreamReply>;

export type ActionDeps = { store: ActionStore; now?: () => number; newId?: () => string };

export type Problem = { path: string; message: string };
export type RefusalCode =
  | "invalid_request" | "unknown_tool" | "not_a_write" | "invalid_arguments" | "invalid_read_back"
  | "idempotency_conflict" | "not_found" | "not_allowed" | "approval_required" | "approval_denied"
  | "approval_expired" | "approval_mismatch" | "already_decided" | "in_progress" | "not_checkable"
  | "conflict" | "store_unavailable";
/** Nothing was sent. Messages are fixed text and never repeat a value. */
export type Refusal = { ok: false; kind: "refused"; code: RefusalCode; message: string; problems?: Problem[] };

/** `ok` is true only for `accepted` and `verified`. Return anything else to the client as an error. */
export type ActionOutcome = {
  ok: boolean;
  kind: "outcome";
  actionId: string;
  state: SettledState;
  verification: Verification;
  status: number | null;
  message: string;
  /** True if this reports an earlier attempt. No request was sent this time. */
  replayed: boolean;
  /** False if the outcome could not be stored. The record may still say `executing`. */
  recorded: boolean;
  /** The upstream body, on the first report only. It is never stored. */
  result?: unknown;
};

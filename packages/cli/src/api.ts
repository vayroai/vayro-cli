import type { ToolDiff } from "../../core/src/types";
import type { Check, Deployment, DeviceRequest, DeviceResponse, PublishRequest, TokenResponse } from "../../core/src/protocol";
import { approvalUrl, isId, isManagementToken, isObject, isRevision, parseSafeUrl } from "./safe";
import { CliError, EXIT, type Io } from "./types";

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

const badResponse = (what: string) => new CliError("unexpected_response", `The server returned an invalid ${what}.`);

const EXIT_BY_CODE: Record<string, number> = {
  approval_required: EXIT.approval, secret_required: EXIT.approval, authorization_pending: EXIT.approval, slow_down: EXIT.approval,
  access_denied: EXIT.denied, expired_token: EXIT.denied,
  revision_conflict: EXIT.conflict, unauthorized: EXIT.grant, invalid_config: EXIT.invalid, no_tools_enabled: EXIT.invalid,
};

/** True when the server gave a final answer, so nothing can still be in flight. */
export const isDefinite = (error: unknown): boolean =>
  error instanceof CliError && error.status !== undefined && error.status >= 400 && error.status < 500 &&
  error.status !== 408 && error.status !== 429;

export type ActivityEvent = {
  id: string; type: string; createdAt: string;
  /** cli: an access grant. browser: an owner who was signed in. */
  actor?: "cli" | "browser";
  version?: number; revision?: number; diff?: ToolDiff; checks?: Check[];
  tool?: string; statusCode?: number; latencyMs?: number; client?: string;
};

/** A client for one origin. Every request, with or without a token, goes there and nowhere else. */
export class Api {
  constructor(readonly origin: string, private readonly io: Pick<Io, "fetch" | "signal" | "version">) {}

  async authorize(body: DeviceRequest): Promise<DeviceResponse> {
    const value = await this.request("POST", "device/authorizations", { body });
    if (!isObject(value) || typeof value.deviceCode !== "string" || value.deviceCode.length < 8 ||
        typeof value.userCode !== "string" || !/^[A-Za-z0-9-]{4,20}$/.test(value.userCode) ||
        typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) throw badResponse("approval request");
    const interval = typeof value.interval === "number" && value.interval > 0 ? Math.min(value.interval, 60) : 5;
    return {
      deviceCode: value.deviceCode, userCode: value.userCode, expiresAt: new Date(value.expiresAt).toISOString(), interval,
      verificationUriComplete: approvalUrl(value.verificationUriComplete, this.origin, value.deviceCode),
    };
  }

  /** Not cancellable: the token is returned once, so an abandoned response would lose it. */
  async token(deviceCode: string): Promise<TokenResponse> {
    const value = await this.request("POST", "device/token", { body: { deviceCode }, uncancellable: true });
    if (!isObject(value) || !isManagementToken(value.token) || !isId(value.grantId) ||
        typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) throw badResponse("grant");
    return { token: value.token, grantId: value.grantId, expiresAt: value.expiresAt, deployment: parseDeployment(value.deployment) };
  }

  async publish(projectId: string, token: string, body: PublishRequest): Promise<Deployment> {
    return parseDeployment(await this.request("POST", `projects/${projectId}/deployments`, { token, body }), projectId);
  }

  async latest(projectId: string, token: string): Promise<Deployment> {
    return parseDeployment(await this.request("GET", `projects/${projectId}/deployments/latest`, { token }), projectId);
  }

  async releases(projectId: string, token: string): Promise<Deployment[]> {
    const value = await this.request("GET", `projects/${projectId}/deployments`, { token });
    if (!isObject(value) || !Array.isArray(value.deployments)) throw badResponse("release list");
    return value.deployments.map((item: unknown) => parseDeployment(item, projectId));
  }

  async activity(projectId: string, token: string): Promise<ActivityEvent[]> {
    const value = await this.request("GET", `projects/${projectId}/activity`, { token });
    if (!isObject(value) || !Array.isArray(value.events)) throw badResponse("activity list");
    return value.events.map(parseEvent);
  }

  async rollback(projectId: string, token: string, body: { version: number; expectedRevision: number; idempotencyKey: string }): Promise<Deployment> {
    return parseDeployment(await this.request("POST", `projects/${projectId}/rollback`, { token, body }), projectId);
  }

  async checks(projectId: string, token: string, body: { tool?: string; arguments?: Record<string, unknown> }): Promise<Check[]> {
    const value = await this.request("POST", `projects/${projectId}/checks`, { token, body });
    if (!isObject(value) || !Array.isArray(value.checks)) throw badResponse("check result");
    return value.checks.map(parseCheck);
  }

  async revoke(grantId: string, token: string): Promise<void> {
    const value = await this.request("DELETE", `grants/${encodeURIComponent(grantId)}`, { token });
    if (!isObject(value) || value.ok !== true) throw badResponse("revocation result");
  }

  private async request(
    method: string, path: string, options: { token?: string; body?: unknown; uncancellable?: boolean },
  ): Promise<unknown> {
    const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
    if (this.io.signal && !options.uncancellable) signals.push(this.io.signal);
    let response: Response;
    let text: string;
    try {
      response = await this.io.fetch(`${this.origin}/api/v1/${path}`, {
        method,
        // A redirect could carry the request, and its credential, to another host.
        redirect: "manual",
        signal: AbortSignal.any(signals),
        headers: {
          accept: "application/json",
          "user-agent": `vayro-cli/${this.io.version}`,
          ...(options.body === undefined ? {} : { "content-type": "application/json" }),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
      text = await readBounded(response);
    } catch (error) {
      if (error instanceof CliError) throw error;
      if (this.io.signal?.aborted && !options.uncancellable) throw new CliError("cancelled", "Stopped before Vayro answered, so the request may or may not have gone through.");
      throw new CliError("network_error", `Could not reach ${this.origin}. Running the same command again is safe.`);
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    if (response.ok && value !== undefined) return value;
    const failure = isObject(value) && isObject(value.error) ? value.error : {};
    const known = typeof failure.code === "string" && /^[a-z0-9_]{1,64}$/.test(failure.code);
    const code = known ? failure.code as string : "unexpected_response";
    const message = typeof failure.message === "string" ? failure.message.slice(0, 1000)
      : `${this.origin} answered with HTTP ${response.status}.`;
    // Only Vayro's own answer means the grant is dead. A bare 401 can come from a proxy on the way.
    const exit = known && response.status === 401 ? EXIT.grant : EXIT_BY_CODE[code] ?? EXIT.failed;
    throw new CliError(code, message, exit, {}, response.status);
  }
}

async function readBounded(response: Response): Promise<string> {
  if (!response.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new CliError("unexpected_response", "The server response was too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseDeployment(value: unknown, projectId?: string): Deployment {
  if (!isObject(value) || !isId(value.projectId) || !isId(value.workspaceId) || !isRevision(value.revision) ||
      !isRevision(value.version) || !parseSafeUrl(value.endpoint)) throw badResponse("deployment");
  if (projectId && value.projectId !== projectId) throw new CliError("wrong_project", "The server answered for a different project.");
  if (value.diff !== undefined && !isDiff(value.diff)) throw badResponse("tool diff");
  for (const change of [value.published, value.restored]) {
    if (change !== undefined && !isReleaseChange(change)) throw badResponse("release history");
  }
  return value as Deployment;
}

const isReleaseChange = (change: unknown): boolean =>
  isObject(change) && typeof change.at === "string" && !Number.isNaN(Date.parse(change.at)) &&
  (change.actor === "cli" || change.actor === "browser") && (change.diff === undefined || isDiff(change.diff));

const isIds = (list: unknown): list is string[] => Array.isArray(list) && list.every((id) => typeof id === "string");
const isDiff = (diff: unknown): diff is ToolDiff =>
  isObject(diff) && isIds(diff.added) && isIds(diff.removed) && isIds(diff.changed) && typeof diff.requiresApproval === "boolean";

function parseCheck(check: unknown): Check {
  if (!isObject(check) || !["discovery", "upstreamRead", "client"].includes(check.name as string) ||
      !["passed", "failed", "not_run"].includes(check.status as string)) throw badResponse("check result");
  return {
    name: check.name as Check["name"], status: check.status as Check["status"],
    ...(typeof check.message === "string" ? { message: check.message } : {}),
  };
}

/** Copies the known fields and nothing else. A type this version does not know is still listed. */
function parseEvent(value: unknown): ActivityEvent {
  if (!isObject(value) || typeof value.id !== "string" || typeof value.type !== "string" ||
      typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt))) throw badResponse("activity event");
  const { actor, version, revision, diff, checks, tool, statusCode, latencyMs, client } = value;
  const numbers = Object.fromEntries(Object.entries({ version, revision, statusCode, latencyMs }).filter(([, item]) => isRevision(item)));
  const texts = Object.fromEntries(Object.entries({ tool, client }).filter(([, item]) => typeof item === "string"));
  return {
    id: value.id, type: value.type, createdAt: new Date(value.createdAt).toISOString(),
    ...(actor === "cli" || actor === "browser" ? { actor } : {}), ...numbers, ...texts,
    ...(isDiff(diff) ? { diff } : {}), ...(Array.isArray(checks) ? { checks: checks.map(parseCheck) } : {}),
  };
}

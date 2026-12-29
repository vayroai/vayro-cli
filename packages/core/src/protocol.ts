import type { Config, ToolDiff } from "./types";
export type Check = {
  name: "discovery" | "upstreamRead" | "client";
  status: "passed" | "failed" | "not_run";
  message?: string;
};
/** How a version went live. `actor` says whether a CLI grant or a signed-in owner did it, never who. */
export type ReleaseChange = { at: string; actor: "cli" | "browser"; diff?: ToolDiff };
export type Deployment = {
  projectId: string; workspaceId: string; revision: number; version: number;
  endpoint: string; diff?: ToolDiff;
  /** Only in the release list: when this version was first published and last restored by rollback. */
  published?: ReleaseChange; restored?: ReleaseChange;
};
export type PublishRequest = {
  config: Config; expectedRevision: number; idempotencyKey: string; dryRun?: boolean;
};
export type DeviceRequest = {
  config: Config; idempotencyKey: string; projectId?: string; expectedRevision?: number;
};
export type DeviceResponse = {
  deviceCode: string; userCode: string; verificationUriComplete: string;
  expiresAt: string; interval: number;
};
export type TokenResponse = {
  token: string; grantId: string; expiresAt: string; deployment: Deployment;
};
export type ApiFailure = { error: { code: string; message: string } };
export type CliResult = {
  data?: Record<string, unknown>;
  schema: "vayro.cli/1"; command: string; ok: boolean; state: string;
  projectId: string | null; revision: number | null; endpoint: string | null;
  checks: Check[]; warnings: string[]; error: ApiFailure["error"] | null;
  next: { action: string; url?: string; expiresAt?: string; resume?: string } | null;
};

import { CliError, EXIT } from "./types";

export const PRODUCTION_ORIGIN = "https://app.vayro.ai";

const isLoopback = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";

/** HTTPS, or plain HTTP to this machine for local development. Never credentials. */
export function parseSafeUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname))) return url;
  return null;
}

/**
 * The only two sources of the API origin are the built-in default and the caller's environment.
 * Project files may name an origin, but that value is only ever compared with this one.
 */
export function apiOrigin(env: Record<string, string | undefined>): string {
  const value = env.VAYRO_API_ORIGIN;
  if (!value) return PRODUCTION_ORIGIN;
  const url = parseSafeUrl(value);
  if (!url || url.pathname !== "/" || url.search || url.hash) {
    throw new CliError("invalid_api_origin", "VAYRO_API_ORIGIN must be a bare HTTPS origin.", EXIT.invalid);
  }
  return url.origin;
}

/** The approval link must be the activation page on the API origin and must not carry the device code. */
export function approvalUrl(value: unknown, origin: string, deviceCode: string): string {
  const url = parseSafeUrl(value);
  if (!url || url.origin !== origin || url.pathname !== "/activate" || url.href.includes(encodeURIComponent(deviceCode))) {
    throw new CliError("unsafe_approval_url", "The server returned an approval link the CLI does not trust. Nothing was opened.");
  }
  return url.href;
}

// Control characters and bidirectional overrides can rewrite what a terminal shows.
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g;
const VAYRO_SECRET = /\b(vmg|atk|vyr)_[A-Za-z0-9._~+/=-]+/g;

export class Redactor {
  private readonly secrets = new Set<string>();
  add(secret: string | undefined): void {
    if (secret && secret.length >= 6) this.secrets.add(secret);
  }
  text(value: string): string {
    let out = value;
    for (const secret of this.secrets) out = out.split(secret).join("[redacted]");
    return out.replace(VAYRO_SECRET, "[redacted]").replace(UNSAFE_TEXT, " ");
  }
  deep<T>(value: T): T {
    if (typeof value === "string") return this.text(value) as T;
    if (Array.isArray(value)) return value.map((item) => this.deep(item)) as T;
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.text(key), this.deep(item)])) as T;
    }
    return value;
  }
}

export const shellQuote = (value: string) => (/^[\w./@-][\w./@:=-]*$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** Safe as a single URL path segment. */
export const isId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
export const isManagementToken = (value: unknown): value is string =>
  typeof value === "string" && /^vmg_[A-Za-z0-9._~+/=-]{8,512}$/.test(value);

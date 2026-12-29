import type { Auth, Config, Effect, Issue, Parameter, Tool, Validation } from "../types";
import { validateConfig } from "../validate";

/**
 * Shared by the cURL and Postman importers. Both reduce their source to
 * `RequestInput`; this module turns those into a reviewed config.
 *
 * Example values are used only to infer a type and are never copied into the
 * config, a warning or an error. Nothing here performs I/O.
 */

const OPEN = "\uE000";
const CLOSE = "\uE001";
const MARKER = /\uE000([^\uE000\uE001]*)\uE001/g;
const WHOLE_MARKER = /^\uE000([^\uE000\uE001]*)\uE001$/;

/** An unresolved variable, carried through parsing without its value. */
export const marker = (name: string) => `${OPEN}${name}${CLOSE}`;
export const hasMarkerChars = (text: string) => /[\uE000\uE001]/.test(text);
const markerNames = (text: string) => Array.from(text.matchAll(MARKER), (m) => m[1]);

/** This request cannot be imported. Messages must never contain input values. */
export class Unsupported extends Error {
  constructor(message: string, readonly path?: string) {
    super(message);
  }
}

export type Context = {
  /** Literal credential values seen anywhere in the source. */
  secrets: Set<string>;
  /** Variables the source marks as credentials. */
  secretNames: Set<string>;
};
export const newContext = (): Context => ({ secrets: new Set(), secretNames: new Set() });

export type QueryInput = { name: string; value: string; description?: string; optional?: boolean };
/** `value` is the credential itself, without the scheme. */
export type CredentialInput = { header: string; scheme?: string; value: string };
export type RequestInput = {
  at: string;
  name?: string;
  description?: string;
  method: string;
  url: string;
  /** Replaces the query string in `url` when present. */
  query?: QueryInput[];
  pathDescriptions?: Map<string, string>;
  headers: { name: string; value: string }[];
  credentials: CredentialInput[];
  body?: string;
  warnings: string[];
};

type Credential = { header: string; scheme?: string; secretRef: string; key: string };
export type Draft = {
  at: string;
  origin: string;
  tool: Omit<Tool, "id" | "name"> & { suggestedName?: string };
  credential?: Credential;
  warnings: Issue[];
};

// ---------------------------------------------------------------- secrets

const SECRET_PATTERNS = [
  /\b[spr]k_(?:live|test)_\w+/g,
  /\bsk-[\w-]{16,}/g,
  /\bgh[pousr]_\w{16,}/g,
  /\bgithub_pat_\w+/g,
  /\bglpat-[\w-]{10,}/g,
  /\bxox[a-z]-[\w-]+/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{12,}/g,
  /\b(?:vmg|atk|vyr)_[\w-]{16,}/g,
  /\bAIza[\w-]{20,}/g,
  /\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/g,
  /\bbot\d{6,}:[\w-]{16,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/g,
];
const TEXT_PATTERNS = [
  /\b(?:bearer|basic)\s+(?=\S*\d)[\w.~+/=-]{8,}/gi,
  /\/\/[^\s/@]+@/g,
  /\b(?:[\w-]*(?:api[_-]?key|token|secret|password))["']?\s*(?:=\s*["']?[^\s"'&,]+|:\s*["']?(?=[^\s"'&,]*\d)[^\s"'&,]{6,})/gi,
];

export function looksSecret(value: string): boolean {
  return SECRET_PATTERNS.some((pattern) => value.search(pattern) !== -1);
}

/** Long mixed strings: record IDs at best, credentials at worst. */
function looksOpaque(value: string): boolean {
  return (
    looksSecret(value) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ||
    /^(?=.*\d)(?=.*[a-z])[a-z0-9]{16,}$/i.test(value) ||
    /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[\w-]{20,}$/.test(value) ||
    /^(?=.*\d)[a-z]{2,6}_[A-Za-z0-9]{6,}$/.test(value)
  );
}
/** A path segment that identifies one record rather than naming a resource. */
export function isRecordId(segment: string): boolean {
  return /^\d+$/.test(segment) || segment.includes("@") || looksOpaque(segment);
}

function words(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toLowerCase()
    .replace(/^_+|_+$/g, "");
}

export function isCredentialName(name: string): boolean {
  const text = words(name);
  if (/(^|_)(page|next|prev|previous|continuation|cursor|sync)_token$/.test(text)) return false;
  return (
    /(^|_)(password|passwd|passphrase)(_|$)/.test(text) ||
    /(^|_)(api_?key|(access|private|secret|app|subscription|auth|signing)_?key|secret|pwd|token|(access|refresh|auth|id|api|bearer)token|(client|app)secret|jwt|bearer|credentials?|signature|sig|auth|authorization|session|session_?id)$/.test(text)
  );
}

export function addSecret(context: Context, value: string) {
  if (value && !hasMarkerChars(value)) context.secrets.add(value);
}

function refersToSecret(context: Context, value: string): boolean {
  return markerNames(value).some((name) => context.secretNames.has(name) || isCredentialName(name));
}

function isCredentialPair(context: Context, name: string, value: string): boolean {
  return (
    isCredentialName(name) ||
    looksSecret(value) ||
    refersToSecret(context, value) ||
    (/^(key|app_?id)$/.test(words(name)) && looksOpaque(value))
  );
}

function redact(text: string, context: Context): string {
  let result = text;
  const known = [...context.secrets].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  for (const secret of known) result = result.split(secret).join("[redacted]");
  // Far longer than any limit we keep, and it bounds the pattern matching.
  result = result.slice(0, 5000);
  for (const pattern of [...TEXT_PATTERNS, ...SECRET_PATTERNS]) result = result.replace(pattern, "[redacted]");
  return result.replace(MARKER, "{$1}");
}

// ------------------------------------------------------------ credentials

const SCHEMES = ["Bearer", "Basic", "Token", "ApiKey", "Api-Key", "Key", "OAuth", "GenieKey"];
const SIGNED = /^(digest|hawk|ntlm|negotiate|signature|aws4-hmac-sha256|hmac)\b/i;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;

export function parseAuthorization(value: string): CredentialInput {
  if (SIGNED.test(value)) throw new Unsupported("Per-request signed authorization is not supported.");
  const match = /^([A-Za-z][A-Za-z-]*)\s+(\S[\s\S]*)$/.exec(value);
  const scheme = match && SCHEMES.find((known) => known.toLowerCase() === match[1].toLowerCase());
  return match && scheme
    ? { header: "Authorization", scheme, value: match[2] }
    : { header: "Authorization", value };
}

function toCredential(input: CredentialInput, context: Context): Credential {
  if (!HEADER_NAME.test(input.header) || looksSecret(input.header)) {
    throw new Unsupported("The credential header name is invalid.");
  }
  addSecret(context, input.value);
  const upper = (text: string) => words(text).toUpperCase();
  const variable = WHOLE_MARKER.exec(input.value)?.[1];
  let secretRef = `UPSTREAM_${upper(input.header)}`;
  if (variable && !looksSecret(variable) && /^[A-Z][A-Z0-9_]{0,63}$/.test(upper(variable))) {
    secretRef = upper(variable);
  }
  const scheme = input.scheme ? { scheme: input.scheme } : {};
  return {
    header: input.header,
    ...scheme,
    secretRef,
    key: JSON.stringify([input.header.toLowerCase(), input.scheme?.toLowerCase() ?? "", input.value]),
  };
}

function readHeaders(input: RequestInput, context: Context, warn: (m: string) => void) {
  const credentials = input.credentials.map((c) => toCredential(c, context));
  let contentType: string | undefined;
  for (const { name, value: raw } of input.headers) {
    const value = raw.trim();
    if (!HEADER_NAME.test(name) || looksSecret(name)) throw new Unsupported("A header name is invalid.");
    const lower = name.toLowerCase();
    if (lower === "content-type") {
      if (contentType !== undefined && contentType !== value.toLowerCase()) {
        throw new Unsupported("Conflicting Content-Type headers.");
      }
      contentType = value.toLowerCase();
    } else if (lower === "accept") {
      if (value && !/json|\*\/\*/i.test(value)) throw new Unsupported("Only JSON responses are supported.");
    } else if (lower === "cookie") {
      addSecret(context, value);
      for (const pair of value.split(";")) addSecret(context, pair.slice(pair.indexOf("=") + 1).trim());
      warn("Cookies were removed. An API that relies on a browser session will need another credential.");
    } else if (/^(proxy-authorization|host|x-http-method(-override)?|x-method-override|x-amz-security-token)$/.test(lower)) {
      throw new Unsupported(`The ${name} header changes how the request is routed or signed and is not supported.`);
    } else if (/(csrf|xsrf)/.test(lower)) {
      addSecret(context, value);
      warn(`The ${name} header was removed.`);
    } else if (lower === "authorization") {
      if (value) credentials.push(toCredential(parseAuthorization(value), context));
    } else if (isCredentialPair(context, name, value)) {
      if (value) credentials.push(toCredential({ header: name, value }, context));
    } else if (!/^(user-agent|content-length|connection|cache-control|postman-token|accept-(language|encoding))$/.test(lower)) {
      warn(`The ${name} header was removed because custom headers are not supported. Check that the API works without it.`);
    }
  }
  if (new Set(credentials.map((c) => c.key)).size > 1) {
    throw new Unsupported("The request uses more than one credential. Only one credential header is supported.");
  }
  const credential = credentials[0];
  if (credential) {
    warn(`The ${credential.header} credential was removed and bound to ${credential.secretRef}. Supply its value when you approve the deployment.`);
    if (credential.scheme === "Basic") {
      warn(`${credential.secretRef} must be the Base64 encoding of username:password.`);
    }
  }
  return { credential, contentType };
}

// -------------------------------------------------------------------- URL

function parseOrigin(authority: string, context: Context) {
  const at = authority.lastIndexOf("@");
  const host = authority.slice(at + 1);
  let credential: CredentialInput | undefined;
  if (at !== -1) {
    const userinfo = authority.slice(0, at);
    addSecret(context, userinfo);
    addSecret(context, userinfo.slice(userinfo.indexOf(":") + 1));
    credential = { header: "Authorization", scheme: "Basic", value: userinfo };
  }
  if (hasMarkerChars(host)) {
    throw new Unsupported("The API host contains a variable with no usable value. Set the full https URL and import again.");
  }
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)) throw new Unsupported("The API host is invalid.");
  let url: URL;
  try {
    url = new URL(`https://${host}`);
  } catch {
    throw new Unsupported("The API host is invalid.");
  }
  const name = url.hostname.replace(/\.$/, "");
  if (!name.includes(".") || /^[\d.]+$/.test(name) || /\.(localhost|local|internal)$/.test(name)) {
    throw new Unsupported("The API host must be a public hostname, not a local or IP address.");
  }
  return { origin: url.origin, credential };
}

const TEMPLATE_SEGMENT = /^(?:\{([\w-]+)\}|:([A-Za-z_][\w-]*)|<([\w-]+)>)$/;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    throw new Unsupported("The URL contains invalid percent-encoding.");
  }
}

function variableParam(name: string): string {
  const clean = /^[A-Z0-9_]+$/.test(name) ? name.toLowerCase() : name;
  return clean.replace(/[^\w-]+/g, "_").replace(/^_+|_+$/g, "") || "id";
}

function parsePath(rawPath: string, taken: Set<string>, input: RequestInput, context: Context, warn: (m: string) => void) {
  const parameters: Parameter[] = [];
  let path = rawPath || "/";
  if (/\/\//.test(path)) {
    path = path.replace(/\/{2,}/g, "/");
    warn("Repeated slashes in the path were collapsed.");
  }
  let previous = "";
  const used = new Set(taken);
  const segments = path.split("/").map((segment) => {
    if (!segment) return "";
    const decoded = decode(segment);
    if (decoded === "." || decoded === ".." || /[\\/]/.test(decoded) || /[\u0000-\u0020\u007f]/.test(decoded)) {
      throw new Unsupported("The path contains traversal, encoded separators or whitespace.");
    }
    const variable = WHOLE_MARKER.exec(segment)?.[1];
    const template = TEMPLATE_SEGMENT.exec(segment);
    const declared = variable ?? template?.[1] ?? template?.[2] ?? template?.[3];
    if (looksSecret(decoded) || refersToSecret(context, segment) || (declared && isCredentialName(declared))) {
      throw new Unsupported("The path contains a credential. Credentials in URLs are not supported.");
    }
    const inferred = declared === undefined && isRecordId(decoded);
    if (declared === undefined && !inferred) {
      if (hasMarkerChars(segment) || /[{}<>[\]*]/.test(decoded)) {
        throw new Unsupported("A path variable must fill a whole path segment.");
      }
      previous = decoded;
      return segment;
    }
    const singular = words(previous).replace(/ies$/, "y").replace(/([^s])s$/, "$1");
    const base = declared !== undefined ? variableParam(declared) : singular ? `${singular}_id` : "id";
    let name = base;
    if (used.has(name)) name = `path_${base}`;
    for (let n = 2; used.has(name); n++) name = `path_${base}_${n}`;
    if (RESERVED.has(name)) throw new Unsupported("A path variable uses a reserved name.");
    used.add(name);
    if (inferred) warn(`A record ID in the path became the argument "${name}". Its value was not kept.`);
    const description = declared === undefined ? undefined : input.pathDescriptions?.get(declared);
    parameters.push({
      name,
      in: "path",
      required: true,
      schema: { type: /^\d{1,15}$/.test(decoded) ? "integer" : "string" },
      ...(description ? { description: cleanText(description, 500, context) } : {}),
    });
    return `{${name}}`;
  });
  return { path: segments.join("/"), parameters };
}

function parseQuery(text: string): QueryInput[] {
  return text.split("&").filter(Boolean).map((part) => {
    const at = part.indexOf("=");
    const read = (piece: string) => decode(piece.replace(/\+/g, " "));
    return at === -1 ? { name: read(part), value: "" } : { name: read(part.slice(0, at)), value: read(part.slice(at + 1)) };
  });
}

function checkName(name: string, kind: string) {
  if (!/^[\w.$:@[\]-]{1,128}$/.test(name) || RESERVED.has(name) || looksOpaque(name)) {
    throw new Unsupported(`A ${kind} name is not supported.`);
  }
}

function queryParameters(query: QueryInput[], context: Context, warn: (m: string) => void): Parameter[] {
  const seen = new Set<string>();
  const parameters: Parameter[] = [];
  for (const { name, value, description, optional } of query) {
    if (isCredentialPair(context, name, value)) {
      addSecret(context, value);
      if (optional) {
        warn("A disabled query parameter that carries a credential was removed.");
        continue;
      }
      throw new Unsupported("The query string contains a credential. Use an API credential that is sent in a header.");
    }
    checkName(name, "query parameter");
    if (words(name) === "method" && name.startsWith("_")) {
      throw new Unsupported("Method override parameters are not supported.");
    }
    if (seen.has(name)) throw new Unsupported("Repeated query parameters are not supported.");
    seen.add(name);
    const type = /^(true|false)$/.test(value) ? "boolean" : /^-?(0|[1-9]\d{0,14})$/.test(value) ? "integer" : "string";
    parameters.push({
      name,
      in: "query",
      required: !optional,
      schema: { type },
      ...(description ? { description: cleanText(description, 500, context) } : {}),
    });
  }
  return parameters;
}

// ------------------------------------------------------------------- body

type Schema = Record<string, unknown>;

function inferSchema(value: unknown, context: Context, notes: Set<string>, depth = 0): Schema {
  if (depth > 10) throw new Unsupported("The JSON body is nested too deeply.");
  if (value === null) {
    notes.add("A null body value was typed as a string.");
    return { type: "string" };
  }
  if (typeof value === "string") {
    if (looksSecret(value) || refersToSecret(context, value)) {
      throw new Unsupported("The JSON body contains a credential. Send it in a header instead.");
    }
    return { type: "string" };
  }
  if (typeof value === "number") return { type: Number.isInteger(value) ? "integer" : "number" };
  if (typeof value === "boolean") return { type: "boolean" };
  if (Array.isArray(value)) {
    const items = value.map((item) => inferSchema(item, context, notes, depth + 1));
    if (!items.length) {
      notes.add("An empty array in the body was typed as an array of strings.");
      return { type: "array", items: { type: "string" } };
    }
    if (items.some((item) => JSON.stringify(item) !== JSON.stringify(items[0]))) {
      throw new Unsupported("The JSON body contains an array whose items have different shapes.");
    }
    return { type: "array", items: items[0] };
  }
  const properties: Schema = {};
  for (const [name, item] of Object.entries(value as object)) {
    checkBodyName(name, item, context);
    properties[name] = inferSchema(item, context, notes, depth + 1);
  }
  return { type: "object", properties };
}

function checkBodyName(name: string, value: unknown, context: Context) {
  checkName(name, "body field");
  if (isCredentialPair(context, name, typeof value === "string" ? value : "")) {
    if (typeof value === "string") addSecret(context, value);
    throw new Unsupported("The JSON body contains a credential field. Send credentials in a header instead.");
  }
}

function bodyParameters(text: string, contentType: string | undefined, context: Context, warn: (m: string) => void): Parameter[] {
  if (contentType !== undefined && !/^application\/(json|[\w.-]+\+json)\s*(;|$)/.test(contentType)) {
    throw new Unsupported("Only JSON request bodies are supported.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Unsupported(
      hasMarkerChars(text)
        ? "The body is not valid JSON once its variables are resolved. Quote each variable or give it an example value."
        : "Only JSON request bodies are supported.",
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Unsupported("The JSON body must be an object.");
  }
  if (contentType === undefined) warn("No Content-Type was set. The body will be sent as JSON.");
  const notes = new Set<string>();
  const parameters = Object.entries(value).map(([name, item]): Parameter => {
    checkBodyName(name, item, context);
    return { name, in: "body", required: true, schema: inferSchema(item, context, notes) };
  });
  if (!parameters.length) warn("The empty JSON body was removed.");
  notes.forEach(warn);
  return parameters;
}

// ------------------------------------------------------------------ drafts

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const DESTRUCTIVE = /(^|_)(delete|remove|destroy|purge|erase|wipe|revoke)(_|$)/;
const MUTATING = /(^|_)(create|update|add|set|cancel|send|reset|logout|approve|reject|trigger|execute|disable|enable|publish|unsubscribe)(_|$)/;

function defaultEffect(method: Tool["method"], path: string, name = ""): Effect {
  const target = words(path.replace(/\{[^}]*\}/g, ""));
  const text = `${target}_${words(name).split("_")[0]}`;
  if (method === "DELETE" || DESTRUCTIVE.test(text)) return "destructive";
  return method === "GET" && !MUTATING.test(text) ? "read" : "write";
}

function cleanText(text: string, limit: number, context: Context): string {
  const clean = redact(text, context).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1).trimEnd()}…` : clean;
}

export function buildDraft(input: RequestInput, context: Context): Draft {
  const warnings: Issue[] = [];
  const warn = (message: string) => {
    if (!warnings.some((w) => w.message === message)) warnings.push({ path: input.at, message });
  };
  input.warnings.forEach(warn);

  const method = METHODS.find((known) => known === input.method.toUpperCase());
  if (!method) throw new Unsupported("Only GET, POST, PUT, PATCH and DELETE are supported.");

  const url = /^https:\/\/([^/?#]+)([^?#]*)(?:\?([^#]*))?(?:#.*)?$/i.exec(input.url);
  if (!url) {
    throw new Unsupported(
      hasMarkerChars(input.url.split("/")[0])
        ? "The API host is a variable with no usable value. Set the full https URL and import again."
        : "The URL must be absolute and start with https://.",
    );
  }
  const { origin, credential: urlCredential } = parseOrigin(url[1], context);
  const headerInput = urlCredential ? { ...input, credentials: [...input.credentials, urlCredential] } : input;
  const { credential, contentType } = readHeaders(headerInput, context, warn);

  const query = queryParameters(input.query ?? parseQuery(url[3] ?? ""), context, warn);
  if (input.body !== undefined && (method === "GET" || method === "DELETE")) {
    throw new Unsupported(`A ${method} request with a body is not supported.`);
  }
  const body = input.body === undefined ? [] : bodyParameters(input.body, contentType, context, warn);
  if (body.length && query.length) {
    throw new Unsupported("Query parameters and a JSON body in one request are not supported.");
  }
  // Path and query arguments share one namespace, and "body" is reserved.
  const taken = new Set([...query.map((p) => p.name), "body"]);
  const { path, parameters } = parsePath(url[2], taken, input, context, warn);
  if (query.length || body.length) {
    warn("Argument types and required flags were inferred from one example. Example values were not kept.");
  }

  const effect = defaultEffect(method, path, input.name);
  if (effect !== "read") {
    warn(
      method === "GET"
        ? "This GET request looks like it changes data, so it starts disabled."
        : `${method} tools start disabled. Review the effect before enabling.`,
    );
  }
  return {
    at: input.at,
    origin,
    credential,
    warnings,
    tool: {
      suggestedName: input.name,
      title: "",
      description: input.description ?? "",
      method,
      path,
      parameters: [...parameters, ...query, ...body],
      effect,
      enabled: effect === "read",
    },
  };
}

function slug(text: string): string {
  return words(text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")).slice(0, 64).replace(/_+$/, "");
}

/** The most used value wins; the earliest wins a tie. */
function mostCommon(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].reduce<[string, number] | undefined>((best, next) => (best && best[1] >= next[1] ? best : next), undefined)?.[0];
}

export function finish(drafts: Draft[], sourceName: string | undefined, warnings: Issue[], context: Context): Validation {
  const result = [...warnings];
  const origin = mostCommon(drafts.map((d) => d.origin));
  if (origin === undefined) return { ok: false, errors: [{ path: "", message: "No importable requests were found." }] };
  const sameOrigin = drafts.filter((d) => {
    if (d.origin === origin) return true;
    result.push({ path: d.at, message: `Skipped: it calls ${d.origin}, but this config targets ${origin}. Import each origin separately.` });
    return false;
  });

  // Only requests to the chosen origin may contribute its credential.
  const credentialKey = mostCommon(sameOrigin.flatMap((d) => (d.credential ? [d.credential.key] : [])));
  const credential = sameOrigin.find((d) => d.credential?.key === credentialKey)?.credential;
  const seen = new Set<string>();
  const names = new Set<string>();
  const ids = new Set<string>();
  const unique = (base: string, used: Set<string>) => {
    let value = base;
    for (let n = 2; used.has(value); n++) value = `${base.slice(0, 60)}_${n}`;
    used.add(value);
    return value;
  };
  const auth: Auth = credential
    ? {
        mode: "static",
        header: credential.header,
        ...(credential.scheme ? { scheme: credential.scheme } : {}),
        secretRef: credential.secretRef,
      }
    : { mode: "none" };
  const config: Config = {
    version: 1,
    name: cleanText(sourceName ?? "", 100, context) || new URL(origin).hostname.slice(0, 100),
    upstream: { baseUrl: origin, auth },
    tools: [],
  };
  const rejected: Issue[] = [];
  for (const draft of sameOrigin) {
    if (draft.credential && draft.credential.key !== credentialKey) {
      result.push({ path: draft.at, message: "Skipped: it uses a different credential from the other requests. Import it separately." });
      continue;
    }
    const { suggestedName, ...tool } = draft.tool;
    const operation = `${tool.method} ${tool.path.replace(/\{[^}]*\}/g, "{}")}`;
    if (seen.has(operation)) {
      result.push({ path: draft.at, message: "Skipped: another request already uses this method and path." });
      continue;
    }
    const parts = tool.path.split("/").filter(Boolean).map((s) => (s.startsWith("{") ? `by_${s.slice(1, -1)}` : s));
    const derived = slug([tool.method, ...(parts.length ? parts : ["root"])].join("_"));
    const label = cleanText(suggestedName ?? "", 100, context);
    const nameBase = slug(label) || derived;
    const description = cleanText(tool.description, 1000, context);
    const fallback = derived.replace(/_/g, " ");
    const candidate: Tool = {
      ...tool,
      id: derived.replace(/_/g, "."),
      name: nameBase,
      title: label || fallback[0].toUpperCase() + fallback.slice(1),
      description: description || `${tool.method} ${tool.path}`,
    };
    // Check each tool alone so one bad request does not sink a collection.
    const alone = validateConfig({ ...config, tools: [candidate] });
    if (!alone.ok) {
      rejected.push(...alone.errors.map((e) => ({ path: draft.at, message: `${e.path}: ${e.message}` })));
      result.push({ path: draft.at, message: `Skipped: ${alone.errors[0].message}` });
      continue;
    }
    seen.add(operation);
    result.push(...draft.warnings);
    if (credential && !draft.credential) {
      result.push({ path: draft.at, message: `This request had no credential, but ${credential.secretRef} will be sent with it.` });
    }
    if (description.endsWith("…")) result.push({ path: draft.at, message: "The description was shortened. Review it." });
    config.tools.push({ ...candidate, id: unique(candidate.id, ids), name: unique(nameBase, names) });
  }
  if (!config.tools.length) return { ok: false, errors: rejected };

  // Last line of defence: a known credential must not appear anywhere.
  const serialized = JSON.stringify(config);
  if ([...context.secrets].some((s) => s.length >= 8 && serialized.includes(JSON.stringify(s).slice(1, -1)))) {
    return { ok: false, errors: [{ path: "", message: "A credential value also appears in the URL or a name. Remove it and import again." }] };
  }
  const validated = validateConfig(config);
  return validated.ok ? { ...validated, warnings: [...result, ...validated.warnings] } : validated;
}

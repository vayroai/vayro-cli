import type { Issue, Validation } from "../types";
import {
  addSecret,
  buildDraft,
  finish,
  hasMarkerChars,
  isCredentialName,
  isRecordId,
  looksSecret,
  marker,
  newContext,
  Unsupported,
  type Context,
  type CredentialInput,
  type Draft,
  type QueryInput,
  type RequestInput,
} from "./request";

const MAX_REQUESTS = 500;
const MAX_DEPTH = 20;
const MAX_EXPANSION = 1_000_000;

type Json = Record<string, unknown>;
type Scope = {
  variables: Map<string, { value: string; secret: boolean }>;
  /** Characters that substitution may still produce, shared by the whole import. */
  budget: { left: number };
};
/** Stops the import, rather than skipping one request. */
class LimitExceeded extends Unsupported {}
type Inherited = { scope: Scope; auth: unknown };

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
const text = (value: unknown): string =>
  typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : "";
const describe = (value: unknown): string => (isObject(value) ? text(value.content) : text(value));

function extendScope(parent: Scope, variables: unknown, context: Context): Scope {
  const scope: Scope = { variables: new Map(parent.variables), budget: parent.budget };
  for (const variable of list(variables)) {
    const key = text(variable.key) || text(variable.id);
    if (!key || variable.disabled === true) continue;
    const value = text(variable.value);
    const secret = variable.type === "secret" || isCredentialName(key) || looksSecret(value);
    if (secret) {
      context.secretNames.add(key);
      if (!value.includes("{{")) addSecret(context, value);
    }
    scope.variables.set(key, { value, secret });
  }
  return scope;
}

/** Substitute collection variables. Secret, empty and unknown ones stay as markers. */
function expand(input: string, scope: Scope, seen: string[] = []): string {
  return input.replace(/\{\{([^{}]*)\}\}/g, (_, inner: string) => {
    const name = inner.trim();
    if (seen.includes(name) || seen.length > 10) throw new Unsupported("Collection variables refer to each other in a loop.");
    const variable = scope.variables.get(name);
    const value =
      variable && variable.value && !variable.secret ? expand(variable.value, scope, [...seen, name]) : marker(name);
    scope.budget.left -= value.length;
    if (scope.budget.left < 0) throw new LimitExceeded("The collection's variables expand to too much text.");
    return value;
  });
}

/** Like `expand`, but a segment holding a record ID keeps its variable name. */
function expandPath(path: string, scope: Scope): string {
  return path
    .split("/")
    .map((segment) => {
      const name = /^\{\{([^{}]*)\}\}$/.exec(segment)?.[1].trim();
      const value = expand(segment, scope);
      return name !== undefined && isRecordId(value) ? marker(name) : value;
    })
    .join("/");
}

function expandUrl(raw: string, scope: Scope): string {
  const [, prefix, path] = /^((?:[a-z]+:\/\/)?[^/]*)([\s\S]*)$/i.exec(raw)!;
  return expand(prefix, scope) + expandPath(path, scope);
}

function join(value: unknown, separator: string): string {
  if (!Array.isArray(value)) return text(value);
  return value.map((part) => (isObject(part) ? text(part.value) : text(part))).join(separator);
}

function readUrl(url: unknown, scope: Scope): Pick<RequestInput, "url" | "query" | "pathDescriptions"> {
  if (typeof url === "string") {
    const [target, query] = url.split("#")[0].split(/\?([\s\S]*)/);
    return { url: expandUrl(target, scope) + (query ? `?${expand(query, scope)}` : "") };
  }
  if (!isObject(url)) throw new Unsupported("The request has no URL.");

  const raw = text(url.raw).split("#")[0];
  const rawTarget = raw.split("?")[0];
  let target = rawTarget;
  if (url.host !== undefined) {
    const protocol = text(url.protocol).replace(/:?(\/\/)?$/, "");
    const path = join(url.path, "/").replace(/^\//, "");
    const port = text(url.port);
    target = `${protocol ? `${protocol}://` : ""}${join(url.host, ".")}${port ? `:${port}` : ""}${path ? `/${path}` : ""}`;
    const same = (value: string) => expandUrl(value, scope).replace(/\/$/, "");
    // Postman omits URL credentials from the parsed form, so ignore them here.
    if (rawTarget && same(target) !== same(rawTarget).replace(/^(https?:\/\/)[^/@]*@/i, "$1")) {
      throw new Unsupported("The raw URL and its parsed parts disagree.");
    }
    if (rawTarget) target = rawTarget;
  }
  if (!target) throw new Unsupported("The request has no URL.");

  const pathDescriptions = new Map<string, string>();
  for (const variable of list(url.variable)) {
    const description = describe(variable.description);
    if (description) pathDescriptions.set(text(variable.key) || text(variable.id), description);
  }
  if (!Array.isArray(url.query)) {
    const at = raw.indexOf("?");
    return { url: expandUrl(target, scope) + (at === -1 ? "" : `?${expand(raw.slice(at + 1), scope)}`), pathDescriptions };
  }
  const query = list(url.query)
    .filter((entry) => text(entry.key))
    .map((entry): QueryInput => ({
      name: expand(text(entry.key), scope),
      value: expand(text(entry.value), scope),
      description: describe(entry.description) || undefined,
      optional: entry.disabled === true,
    }));
  // Postman lists a parameter twice when an alternative value is switched off.
  const alternative = (q: QueryInput, index: number) =>
    q.optional && query.some((other, at) => other.name === q.name && (!other.optional || at < index));
  return { url: expandUrl(target, scope), query: query.filter((q, i) => !alternative(q, i)), pathDescriptions };
}

function authValues(auth: Json, type: string): Map<string, string> {
  const entries = auth[type];
  if (entries !== undefined && !Array.isArray(entries)) throw new Unsupported("The authorization settings are not in v2.1 format.");
  return new Map(list(entries).map((entry) => [text(entry.key), text(entry.value)]));
}

/** Record credential literals so they can be redacted from names and descriptions. */
function collectAuthSecrets(auth: unknown, context: Context) {
  if (!isObject(auth)) return;
  for (const [type, entries] of Object.entries(auth)) {
    for (const entry of list(entries)) {
      const key = text(entry.key);
      const value = text(entry.value);
      if (!value.includes("{{") && (isCredentialName(key) || (type === "apikey" && key === "value"))) addSecret(context, value);
    }
  }
}

function readAuth(auth: unknown, scope: Scope, warnings: string[]): CredentialInput[] {
  if (auth === undefined || auth === null) return [];
  if (!isObject(auth)) throw new Unsupported("The authorization settings are invalid.");
  const type = text(auth.type);
  if (type === "noauth") return [];
  const values = type ? authValues(auth, type) : new Map<string, string>();
  const get = (key: string) => expand(values.get(key) ?? "", scope);
  if (type === "bearer") {
    return [{ header: "Authorization", scheme: "Bearer", value: get("token") }];
  }
  if (type === "basic") {
    return [{ header: "Authorization", scheme: "Basic", value: `${get("username")}:${get("password")}` }];
  }
  if (type === "apikey") {
    if (get("in") === "query") throw new Unsupported("The API key is sent in the query string. Use a credential that is sent in a header.");
    const header = get("key");
    if (!header) throw new Unsupported("The API key has no header name.");
    if (header.toLowerCase() === "cookie") throw new Unsupported("Cookie credentials are not supported.");
    return [{ header, value: get("value") }];
  }
  if (type === "oauth2") {
    if (get("addTokenTo") === "queryParams") throw new Unsupported("The access token is sent in the query string. Use a credential that is sent in a header.");
    const prefix = values.has("headerPrefix") ? get("headerPrefix").trim() : "Bearer";
    if (prefix.toLowerCase() !== "bearer") throw new Unsupported("Only the Bearer prefix is supported for OAuth 2.0 tokens.");
    warnings.push("OAuth 2.0 settings were reduced to one Bearer credential. It is not refreshed and every user shares it.");
    return [{ header: "Authorization", scheme: "Bearer", value: get("accessToken") }];
  }
  throw new Unsupported("This authorization type is not supported. Use a bearer token, Basic authentication or an API key header.");
}

function readBody(body: unknown, method: string, scope: Scope, warnings: string[]): string | undefined {
  if (body === undefined || body === null) return undefined;
  if (!isObject(body)) throw new Unsupported("The request body is invalid.");
  const mode = text(body.mode);
  if (body.disabled === true || !mode || (Array.isArray(body[mode]) && !(body[mode] as unknown[]).length)) return undefined;
  if (mode === "raw" && !text(body.raw).trim()) return undefined;
  if (method.toUpperCase() === "GET") {
    warnings.push("The body on this GET request was removed.");
    return undefined;
  }
  if (mode !== "raw") throw new Unsupported("Only raw JSON bodies are supported.");
  const options = isObject(body.options) && isObject(body.options.raw) ? text(body.options.raw.language) : "";
  if (options && !/^(json|text)$/.test(options)) throw new Unsupported("Only raw JSON bodies are supported.");
  return expand(text(body.raw), scope);
}

function readRequest(item: Json, at: string, inherited: Inherited, context: Context): RequestInput {
  const request = typeof item.request === "string" ? { url: item.request } : item.request;
  if (!isObject(request)) throw new Unsupported("The request is invalid.");
  if (request.proxy || request.certificate) throw new Unsupported("Proxies and client certificates are not supported.");
  if (request.header !== undefined && request.header !== null && !Array.isArray(request.header)) {
    throw new Unsupported("Headers must be a list.");
  }
  const { scope } = inherited;
  const warnings: string[] = [];
  const method = text(request.method) || "GET";
  const headers: RequestInput["headers"] = [];
  for (const header of list(request.header)) {
    const name = text(header.key).trim();
    const value = expand(text(header.value), scope);
    if (header.disabled === true) {
      if (isCredentialName(name)) {
        addSecret(context, value);
        addSecret(context, value.replace(/^\S+\s+/, ""));
      }
    } else if (name) headers.push({ name, value });
  }
  const body = readBody(request.body, method, scope, warnings);
  if (body !== undefined && !headers.some((h) => h.name.toLowerCase() === "content-type")) {
    const raw = isObject(request.body) && isObject(request.body.options) ? request.body.options.raw : undefined;
    if (isObject(raw) && raw.language === "json") headers.push({ name: "Content-Type", value: "application/json" });
  }
  return {
    at,
    name: text(item.name) || undefined,
    description: describe(request.description) || describe(item.description) || undefined,
    method,
    ...readUrl(request.url, scope),
    headers,
    credentials: readAuth(request.auth === undefined ? inherited.auth : request.auth, scope, warnings),
    body,
    warnings,
  };
}

function containsMarkers(value: unknown): boolean {
  let nodes = 0;
  const visit = (node: unknown, depth: number): boolean => {
    if (++nodes > 500_000 || depth > 100) throw new Unsupported("The collection is too large or too deeply nested.");
    if (typeof node === "string") return hasMarkerChars(node);
    if (typeof node !== "object" || node === null) return false;
    return Object.values(node).some((child) => visit(child, depth + 1));
  };
  return visit(value, 0);
}

function importCollection(input: unknown): Validation {
  if (!isObject(input) || !isObject(input.info) || !Array.isArray(input.item)) {
    throw new Unsupported("Provide a parsed Postman Collection v2.1 export.");
  }
  if (!/^https:\/\/schema\.(?:get)?postman\.com\/json\/collection\/v2\.1\.\d+\//.test(text(input.info.schema))) {
    throw new Unsupported("Only Postman Collection v2.1 is supported. Export the collection again as v2.1.", "info.schema");
  }
  if (containsMarkers(input)) throw new Unsupported("The collection contains unsupported characters.");

  const context = newContext();
  const warnings: Issue[] = [];
  const skipped: Issue[] = [];
  const drafts: Draft[] = [];
  let requests = 0;

  const noteScripts = (node: Json, at: string) => {
    if (list(node.event).length) {
      warnings.push({ path: at ? `${at}.event` : "event", message: "Scripts were ignored and never run. Check for values they set, such as tokens or headers." });
    }
  };
  const visit = (items: unknown[], prefix: string, inherited: Inherited, depth: number) => {
    if (depth > MAX_DEPTH) throw new Unsupported("Folders are nested too deeply.");
    items.forEach((item, index) => {
      const at = `${prefix}item[${index}]`;
      if (!isObject(item) || (item.item !== undefined) === (item.request !== undefined)) {
        skipped.push({ path: at, message: "Skipped: this entry is neither a folder nor a request." });
        return;
      }
      noteScripts(item, at);
      const scope = extendScope(inherited.scope, item.variable, context);
      if (item.item !== undefined) {
        if (!Array.isArray(item.item)) throw new Unsupported("A folder is invalid.", at);
        collectAuthSecrets(item.auth, context);
        visit(item.item, `${at}.`, { scope, auth: item.auth === undefined ? inherited.auth : item.auth }, depth + 1);
        return;
      }
      if (++requests > MAX_REQUESTS) throw new Unsupported(`A collection can contain at most ${MAX_REQUESTS} requests.`);
      if (isObject(item.request)) collectAuthSecrets(item.request.auth, context);
      try {
        drafts.push(buildDraft(readRequest(item, at, { scope, auth: inherited.auth }, context), context));
      } catch (error) {
        if (!(error instanceof Unsupported) || error instanceof LimitExceeded) throw error;
        skipped.push({ path: at, message: `Skipped: ${error.message}` });
      }
    });
  };

  noteScripts(input, "");
  collectAuthSecrets(input.auth, context);
  visit(input.item, "", { scope: extendScope({ variables: new Map(), budget: { left: MAX_EXPANSION } }, input.variable, context), auth: input.auth }, 0);
  if (!drafts.length && skipped.length) return { ok: false, errors: skipped };
  return finish(drafts, text(input.info.name) || undefined, [...warnings, ...skipped], context);
}

/** Convert a parsed Postman v2.1 collection. Scripts are never run and nothing is fetched. */
export function importPostman(input: unknown): Validation {
  try {
    return importCollection(input);
  } catch (error) {
    if (error instanceof Unsupported) return { ok: false, errors: [{ path: error.path ?? "", message: error.message }] };
    throw error;
  }
}

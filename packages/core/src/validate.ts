import { graphqlOf, graphqlToolId, graphqlToolProblem } from "./graphql/tool";
import { ADAPTER_LIMITS } from "./graphql/types";
import { GRAPHQL_LIMITS } from "./importers/assisted/graphql";
import type { Auth, Effect, GraphqlTool, Issue, Parameter, Tool, Validation } from "./types";

/**
 * Strict, dependency-free validation of an untrusted config.
 *
 * Unknown fields are errors, never dropped. Omitted optional fields get safe
 * defaults. The returned config is a fresh copy that shares nothing with the
 * input. Messages never repeat a value, because it may be a pasted credential.
 *
 * Keep the structural rules in step with ../schema.json (validate.test.ts
 * checks both against fixtures/config-cases.json).
 */
export const LIMITS = {
  tools: 500,
  parameters: 100,
  configCharacters: 1_048_576,
  jsonDepth: 64,
  jsonNodes: 100_000,
  issues: 100,
} as const;

type Json = Record<string, unknown>;
type Method = Tool["method"];
type Report = (path: string, message: string) => void;

const METHODS: readonly string[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const EFFECTS: readonly string[] = ["read", "write", "destructive"];
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const TOOL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SECRET_REF = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const AUTH_SCHEME = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]{1,128}$/;
/** Property keys accepted by the strictest known MCP clients. */
const PORTABLE_ARGUMENT = /^[a-zA-Z0-9_.-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const CONTROL_EXCEPT_WHITESPACE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

// Superset of the Worker's FORBIDDEN_UPSTREAM_AUTH_HEADERS: it also sets
// content-type and user-agent itself, so a credential there would collide.
const RESERVED_HEADERS = new Set([
  "host", "content-length", "transfer-encoding", "connection", "keep-alive",
  "upgrade", "expect", "te", "trailer", "proxy-authenticate",
  "proxy-authorization", "content-type", "user-agent",
]);

const CREDENTIAL_PATTERNS = [
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{16,}/,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bAIza[A-Za-z0-9_-]{30,}/,
  /\b(?:vmg|atk|vyr)_[A-Za-z0-9_-]{16,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/,
  /\b(?:bearer|basic)\s+(?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{24,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /:\/\/[^\s/?#@:]*:[^\s/?#@]+@/,
];
const CREDENTIAL_NAME =
  /^(?:x[_-])?(?:api[_-]?key|(?:access|refresh|auth|id)[_-]?token|client[_-]?secret|password|passwd|secret|private[_-]?key|authorization)$/i;

const looksLikeCredential = (text: string) =>
  CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text));

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value: Json, key: string) => Object.prototype.hasOwnProperty.call(value, key);

function childPath(parent: string, key: string): string {
  if (looksLikeCredential(key)) return `${parent}["[redacted]"]`;
  if (/^[A-Za-z_$][\w$-]{0,63}$/.test(key)) return parent === "$" ? key : `${parent}.${key}`;
  return `${parent === "$" ? "" : parent}[${JSON.stringify(key.slice(0, 64))}]`;
}

/** Copies plain JSON, refusing cycles, exotic objects and oversized input. */
function snapshot(input: unknown, report: Report): { value: unknown } | null {
  let nodes = 0;
  let characters = 0;
  let failed = false;
  const fail = (path: string, message: string) => {
    if (!failed) report(path, message);
    failed = true;
    return undefined;
  };
  const text = (path: string, value: string) => {
    characters += value.length;
    if (looksLikeCredential(value)) {
      report(path, "Looks like it contains a credential. Use upstream.auth.secretRef instead.");
    }
  };
  const copy = (value: unknown, path: string, depth: number): unknown => {
    if (failed) return undefined;
    if (depth > LIMITS.jsonDepth) return fail(path, "Is nested too deeply or refers to itself.");
    if (++nodes > LIMITS.jsonNodes || characters > LIMITS.configCharacters) {
      return fail("$", "Config is too large.");
    }
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") {
      text(path, value);
      return value;
    }
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : fail(path, "Must be a finite number.");
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length && !failed; i++) {
        out.push(copy(value[i], `${path}[${i}]`, depth + 1));
      }
      return out;
    }
    if (typeof value === "object") {
      const proto = Object.getPrototypeOf(value);
      if (proto !== null && Object.getPrototypeOf(proto) !== null) {
        return fail(path, "Must be plain JSON.");
      }
      const out: Json = {};
      for (const key of Object.keys(value)) {
        const at = childPath(path, key);
        if (key === "__proto__") return fail(at, "This key is not allowed.");
        const child = (value as Json)[key];
        // JSON has no undefined; an undefined property is an absent one.
        if (child === undefined) continue;
        text(at, key);
        out[key] = copy(child, at, depth + 1);
      }
      return out;
    }
    return fail(path, "Must be plain JSON.");
  };
  const value = copy(input, "$", 0);
  if (!failed && characters > LIMITS.configCharacters) fail("$", "Config is too large.");
  return failed ? null : { value };
}

function readString(
  value: unknown, path: string, max: number, report: Report, multiline = false,
): string {
  if (typeof value !== "string" || value.trim() === "") {
    report(path, "Must be a non-empty string.");
    return "";
  }
  if (value.length > max) report(path, `Must be at most ${max} characters.`);
  if ((multiline ? CONTROL_EXCEPT_WHITESPACE : CONTROL).test(value)) {
    report(path, "Contains control or text-direction characters.");
  }
  return value;
}

function readObject(
  value: unknown, path: string, allowed: readonly string[], report: Report,
): Json | null {
  if (!isObject(value)) {
    report(path, value === undefined ? "Is required." : "Must be an object.");
    return null;
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) report(childPath(path, key), "Unknown field.");
  }
  return value;
}

/** Returns why a URL is not a safe public destination, or null if it is. */
export function publicUrlProblem(value: unknown): string | null {
  if (typeof value !== "string") return "Must be an https:// URL.";
  if (value.length > 2048) return "Must be at most 2048 characters.";
  // Checked on the raw text: the Worker concatenates it with the tool path,
  // so an empty "?" or "#" that URL parsing hides would swallow the path.
  if (!/^https:\/\/[^/]/i.test(value)) return "Must be an https:// URL.";
  if (/[^\x21-\x7e]|[\\?#{}]/.test(value)) {
    return "Must not contain a query, fragment, variable, space or backslash.";
  }
  if (value.slice(8).split("/", 1)[0].includes("@")) return "Must not contain credentials.";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Must be an https:// URL.";
  }
  // Raw text again: URL parsing would already have resolved any dot segments.
  const slash = value.indexOf("/", 8);
  const problem = slash < 0 ? null : pathProblem(value.slice(slash).replace(/\/+$/, "") || "/");
  if (problem) return problem;
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  // URL parsing has already normalised decimal, octal and hex IPv4 forms.
  if (host.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return "Must use a public domain name, not an IP address.";
  }
  if (!host.includes(".") || /\.(?:local|localhost|localdomain|internal|intranet|lan|home\.arpa)$/.test(host)) {
    return "Must use a public domain name.";
  }
  return null;
}

function pathProblem(path: string): string | null {
  if (!path.startsWith("/")) return "Must start with /.";
  if (path.length > 2048) return "Must be at most 2048 characters.";
  if (/%(?![0-9A-Fa-f]{2})/.test(path)) return "Contains an invalid percent escape.";
  if (/%(?:2f|5c|00)/i.test(path)) return "Must not contain an encoded slash, backslash or null.";
  if (/\/\//.test(path)) return "Must not contain empty segments.";
  if (path.split("/").some((part) => /^(?:\.|%2e){1,2}$/i.test(part))) {
    return "Must not contain . or .. segments.";
  }
  const literal = path.replace(/\{[^{}/\s\\?#]+\}/g, "");
  if (!/^[A-Za-z0-9\-._~!$&'()*+,;=:@%/]*$/.test(literal)) {
    return "Contains characters that must be encoded, a query, or an unbalanced placeholder.";
  }
  return null;
}

/** Returns why the Worker cannot send a credential in this header, or null. */
export function authHeaderProblem(value: unknown): string | null {
  if (typeof value !== "string" || !HEADER_NAME.test(value)) return "Must be a valid HTTP header name.";
  const name = value.toLowerCase();
  if (RESERVED_HEADERS.has(name) || name.startsWith("cf-")) return "This header is reserved.";
  return null;
}

function readAuth(value: unknown, path: string, report: Report): Auth {
  const none: Auth = { mode: "none" };
  if (!isObject(value)) {
    report(path, "Is required. Use {\"mode\":\"none\"} for an API without authentication.");
    return none;
  }
  if (value.mode === "none") {
    readObject(value, path, ["mode"], report);
    return none;
  }
  if (value.mode === "static" || value.mode === "userKey") {
    const shared = value.mode === "static";
    readObject(value, path, ["mode", "header", "scheme", ...(shared ? ["secretRef"] : [])], report);
    const problem = authHeaderProblem(value.header);
    if (problem) report(`${path}.header`, problem);
    if (value.scheme !== undefined &&
        (typeof value.scheme !== "string" || !AUTH_SCHEME.test(value.scheme))) {
      report(`${path}.scheme`, "Must be a scheme name such as Bearer, without the credential.");
    }
    const sent = {
      header: value.header as string,
      ...(value.scheme === undefined ? {} : { scheme: value.scheme as string }),
    };
    if (!shared) return { mode: "userKey", ...sent };
    if (typeof value.secretRef !== "string" || !SECRET_REF.test(value.secretRef)) {
      report(`${path}.secretRef`, "Must be a short reference name, not the secret itself.");
    }
    return { mode: "static", ...sent, secretRef: value.secretRef as string };
  }
  if (value.mode === "passthrough") {
    readObject(value, path, ["mode", "issuer"], report);
    const issuer = publicUrlProblem(value.issuer);
    if (issuer) report(`${path}.issuer`, issuer);
    return { mode: "passthrough", issuer: value.issuer as string };
  }
  report(`${path}.mode`, value.mode === "hybrid"
    ? "Hybrid authentication is configured in the dashboard, not in this file."
    : "Must be none, static, userKey or passthrough.");
  return none;
}

const TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"];
type KeywordCheck = (value: unknown) => string | null;
const isText: KeywordCheck = (v) => typeof v === "string" ? null : "Must be a string.";
const isFlag: KeywordCheck = (v) => typeof v === "boolean" ? null : "Must be true or false.";
const isNumber: KeywordCheck = (v) => typeof v === "number" ? null : "Must be a number.";
const isCount: KeywordCheck = (v) =>
  Number.isInteger(v) && (v as number) >= 0 ? null : "Must be a non-negative integer.";
const isNames: KeywordCheck = (v) =>
  Array.isArray(v) && v.every((x) => typeof x === "string") && new Set(v).size === v.length
    ? null : "Must be a list of unique strings.";
const isPattern: KeywordCheck = (v) => {
  if (typeof v !== "string") return "Must be a string.";
  try {
    new RegExp(v);
    return null;
  } catch {
    return "Must be a valid regular expression.";
  }
};
const KEYWORDS = new Map<string, KeywordCheck>([
  ["type", (v) => {
    const list = Array.isArray(v) ? v : [v];
    return list.length > 0 && list.every((x) => TYPES.includes(x as string)) &&
      new Set(list).size === list.length ? null : "Must be a JSON Schema type.";
  }],
  ["enum", (v) => Array.isArray(v) && v.length > 0 ? null : "Must be a non-empty list."],
  ["const", () => null], ["default", () => null],
  ["examples", (v) => Array.isArray(v) ? null : "Must be a list."],
  ["title", isText], ["description", isText], ["format", isText],
  ["contentEncoding", isText], ["contentMediaType", isText],
  ["deprecated", isFlag], ["readOnly", isFlag], ["writeOnly", isFlag], ["uniqueItems", isFlag],
  ["minimum", isNumber], ["maximum", isNumber],
  ["exclusiveMinimum", isNumber], ["exclusiveMaximum", isNumber],
  ["multipleOf", (v) => typeof v === "number" && v > 0 ? null : "Must be a positive number."],
  ["minLength", isCount], ["maxLength", isCount], ["minItems", isCount],
  ["maxItems", isCount], ["minProperties", isCount], ["maxProperties", isCount],
  ["pattern", isPattern],
  ["required", isNames],
]);
export const SCHEMA_MAPS = ["properties", "patternProperties", "dependentSchemas"];
export const SCHEMA_LISTS = ["allOf", "anyOf", "oneOf", "prefixItems"];
export const SCHEMA_CHILDREN = [
  "items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames",
];

function checkNoStoredCredential(name: string, schema: unknown, path: string, report: Report) {
  if (!CREDENTIAL_NAME.test(name) || !isObject(schema)) return;
  for (const key of ["default", "const", "enum", "examples"]) {
    const value = schema[key];
    if ((Array.isArray(value) ? value : [value]).some((x) => typeof x === "string" && x !== "")) {
      report(`${path}.${key}`, "A credential field must not carry a value.");
    }
  }
}

/** Schemas are self-contained: the Worker replaces anything it cannot resolve with {type:object}. */
function checkSchema(schema: unknown, path: string, report: Report, top = false): void {
  if (typeof schema === "boolean" && !top) return;
  if (!isObject(schema)) {
    report(path, schema === undefined ? "Is required." : "Must be a JSON Schema object.");
    return;
  }
  for (const [key, value] of Object.entries(schema)) {
    const at = childPath(path, key);
    const check = KEYWORDS.get(key);
    if (check) {
      const problem = check(value);
      if (problem) report(at, problem);
    } else if (SCHEMA_CHILDREN.includes(key)) {
      checkSchema(value, at, report);
    } else if (SCHEMA_LISTS.includes(key)) {
      if (!Array.isArray(value) || value.length === 0) report(at, "Must be a non-empty list of schemas.");
      else value.forEach((child, i) => checkSchema(child, `${at}[${i}]`, report));
    } else if (SCHEMA_MAPS.includes(key)) {
      if (!isObject(value)) report(at, "Must be an object of schemas.");
      else {
        for (const [name, child] of Object.entries(value)) {
          const childAt = childPath(at, name);
          const problem = key === "patternProperties" ? isPattern(name) : null;
          if (problem) report(childAt, problem);
          checkSchema(child, childAt, report);
          if (key === "properties") checkNoStoredCredential(name, child, childAt, report);
        }
      }
    } else {
      report(at, key === "$ref" || key === "$dynamicRef"
        ? "References are not supported. Inline the schema."
        : "Unsupported JSON Schema keyword.");
    }
  }
}

/**
 * The Worker writes path and query values with String(value), so arrays and
 * objects would be mangled. Accept only schemas that prove a scalar.
 */
export function isScalarSchema(schema: unknown, allowNull: boolean): boolean {
  if (!isObject(schema)) return false;
  const scalarType = (type: unknown) =>
    type === "string" || type === "number" || type === "integer" || type === "boolean" ||
    (allowNull && type === "null");
  const scalarValue = (value: unknown) =>
    value === null ? allowNull : typeof value !== "object";
  if (own(schema, "type")) {
    return Array.isArray(schema.type) ? schema.type.length > 0 && schema.type.every(scalarType)
      : scalarType(schema.type);
  }
  if (Array.isArray(schema.enum)) return schema.enum.every(scalarValue);
  if (own(schema, "const")) return scalarValue(schema.const);
  for (const key of ["anyOf", "oneOf"]) {
    const list = schema[key];
    if (Array.isArray(list) && list.length > 0 && list.every((s) => isScalarSchema(s, allowNull))) return true;
  }
  return Array.isArray(schema.allOf) && schema.allOf.some((s) => isScalarSchema(s, allowNull));
}

function readParameters(
  value: unknown, path: string, method: Method | null, report: Report, warn: Report,
): Parameter[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    report(path, "Must be a list.");
    return [];
  }
  if (value.length > LIMITS.parameters) {
    report(path, `Must have at most ${LIMITS.parameters} parameters.`);
    return [];
  }
  const seen = new Set<string>();
  const out: Parameter[] = [];
  value.forEach((raw, i) => {
    const at = `${path}[${i}]`;
    const item = readObject(raw, at, ["name", "in", "required", "schema", "description"], report);
    if (!item) return;
    const name = readString(item.name, `${at}.name`, 128, report);
    const location = item.in;
    if (location !== "path" && location !== "query" && location !== "body") {
      report(`${at}.in`, "Must be path, query or body.");
      return;
    }
    if (item.required !== undefined && typeof item.required !== "boolean") {
      report(`${at}.required`, "Must be true or false.");
    }
    if (location === "path" && item.required === false) {
      report(`${at}.required`, "A path parameter must be required.");
    }
    checkSchema(item.schema, `${at}.schema`, report, true);
    checkNoStoredCredential(name, item.schema, `${at}.schema`, report);
    if (location !== "body") {
      // Path and query arguments are flat; a request body sits under "body".
      if (name === "body") report(`${at}.name`, "The name body is reserved for the request body.");
      if (isObject(item.schema) && !isScalarSchema(item.schema, location === "query")) {
        report(`${at}.schema`, "A path or query parameter must be a string, number, integer or boolean.");
      }
    } else if (method === "GET" || method === "DELETE") {
      report(`${at}.in`, `The runtime does not send a body with ${method}.`);
    }
    const key = `${location === "body" ? "body" : "url"}:${name}`;
    if (seen.has(key)) report(`${at}.name`, "Duplicate parameter name.");
    seen.add(key);
    if (name && !PORTABLE_ARGUMENT.test(name)) {
      warn(`${at}.name`, "Some MCP clients reject argument names outside A-Z, a-z, 0-9, _, . and -.");
    }
    if (CREDENTIAL_NAME.test(name)) {
      warn(`${at}.name`, "This asks the assistant for a credential. Prefer upstream.auth.");
    }
    out.push({
      name,
      in: location,
      required: item.required === undefined ? location === "path" : item.required === true,
      schema: item.schema as Json,
      ...(item.description === undefined ? {}
        : { description: readString(item.description, `${at}.description`, 8192, report, true) }),
    });
  });
  const hasBody = out.some((p) => p.in === "body");
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    if (out.some((p) => p.in === "query")) {
      if (hasBody) report(path, "The runtime cannot send query and body parameters in one request.");
      else warn(path, `The runtime also repeats ${method} query parameters in the JSON body.`);
    }
  }
  return out;
}

function defaultEffect(method: Method | null): Effect {
  return method === "GET" ? "read" : method === "DELETE" ? "destructive" : "write";
}

/**
 * A reviewed query. Everything about the request is fixed except the variables, so
 * the HTTP fields may only say POST, no parameters and read. `baseUrl` is null when
 * it was already refused.
 */
function readGraphqlTool(
  item: Json, path: string, baseUrl: string | null, report: Report, warn: Report,
): GraphqlTool | null {
  let sound = true;
  const refuse: Report = (at, message) => { sound = false; report(at, message); };
  if (item.method !== "POST") refuse(`${path}.method`, "A GraphQL query is sent with POST.");
  if (item.effect !== undefined && item.effect !== "read") {
    refuse(`${path}.effect`, "A GraphQL tool only reads. Mutations are not supported.");
  }
  if (item.parameters !== undefined && !(Array.isArray(item.parameters) && item.parameters.length === 0)) {
    refuse(`${path}.parameters`, "A GraphQL tool takes its inputs from graphql.variables.");
  }
  if (item.enabled !== undefined && typeof item.enabled !== "boolean") {
    refuse(`${path}.enabled`, "Must be true or false.");
  }
  const problem = typeof item.path === "string" ? pathProblem(item.path) : "Must be a string.";
  if (problem) refuse(`${path}.path`, problem);
  const title = readString(item.title, `${path}.title`, 200, refuse);
  const description = readString(item.description, `${path}.description`, 8192, refuse, true);

  const at = `${path}.graphql`;
  const block = readObject(item.graphql, at, ["operationName", "query", "variables", "digest"], refuse);
  if (!block) return null;
  const operationName = readString(block.operationName, `${at}.operationName`, 64, refuse);
  const query = readString(block.query, `${at}.query`, GRAPHQL_LIMITS.documentCharacters * 2, refuse, true);
  if (typeof block.digest !== "string" || !/^[0-9a-f]{64}$/.test(block.digest)) {
    refuse(`${at}.digest`, "Must be the digest written when the query was reviewed.");
  }
  if (!isObject(block.variables)) refuse(`${at}.variables`, "Must be the reviewed input schema.");
  else if (isObject(block.variables.properties)) {
    for (const name of Object.keys(block.variables.properties)) {
      if (CREDENTIAL_NAME.test(name)) {
        warn(childPath(`${at}.variables.properties`, name), "This asks the assistant for a credential. Prefer upstream.auth.");
      }
    }
  }
  if (operationName && item.id !== graphqlToolId(operationName)) {
    refuse(`${path}.id`, "Must be graphql. followed by the operation name.");
  }
  if (item.enabled === undefined) warn(`${path}.enabled`, "Off by default until the owner turns it on.");

  const tool: GraphqlTool = {
    id: item.id as string, name: item.name as string, title, description,
    method: "POST", path: item.path as string, parameters: [], effect: "read", enabled: item.enabled === true,
    graphql: { operationName, query, variables: block.variables as Json, digest: block.digest as string },
  };
  if (sound && baseUrl !== null) {
    const wrong = graphqlToolProblem(baseUrl, tool);
    if (wrong) report(`${path}.${wrong.path}`, wrong.message);
  }
  return tool;
}

function readTool(
  raw: unknown, path: string, baseUrl: string | null, report: Report, warn: Report,
): Tool | GraphqlTool | null {
  const item = readObject(raw, path, [
    "id", "name", "title", "description", "method", "path", "parameters", "effect", "enabled", "graphql",
  ], report);
  if (!item) return null;
  if (typeof item.id !== "string" || !TOOL_ID.test(item.id)) {
    report(`${path}.id`, "Must be 1 to 128 letters, digits, ., _, : or -, starting with a letter or digit.");
  }
  if (typeof item.name !== "string" || !TOOL_NAME.test(item.name)) {
    report(`${path}.name`, "Must be 1 to 64 letters, digits, _ or -.");
  } else if (item.name in Object.prototype) {
    // The Worker's plain-object tool index treats these as already taken.
    report(`${path}.name`, "This name is reserved.");
  }
  if (own(item, "graphql")) return readGraphqlTool(item, path, baseUrl, report, warn);

  const method = METHODS.includes(item.method as string) ? item.method as Method : null;
  if (!method) report(`${path}.method`, "Must be GET, POST, PUT, PATCH or DELETE.");

  const parameters = readParameters(item.parameters, `${path}.parameters`, method, report, warn);
  const problem = typeof item.path === "string" ? pathProblem(item.path) : "Must be a string.";
  if (problem) report(`${path}.path`, problem);
  else {
    const placeholders = [...(item.path as string).matchAll(/\{([^{}/]+)\}/g)].map((m) => m[1]);
    if (new Set(placeholders).size !== placeholders.length) {
      report(`${path}.path`, "Uses the same placeholder twice.");
    }
    const declared = parameters.filter((p) => p.in === "path").map((p) => p.name);
    if (placeholders.some((name) => !declared.includes(name))) {
      report(`${path}.path`, "Every placeholder needs a matching path parameter.");
    }
    if (declared.some((name) => !placeholders.includes(name))) {
      report(`${path}.parameters`, "Every path parameter needs a matching placeholder in path.");
    }
  }

  let effect = defaultEffect(method);
  if (item.effect !== undefined) {
    if (!EFFECTS.includes(item.effect as string)) {
      report(`${path}.effect`, "Must be read, write or destructive.");
    } else {
      effect = item.effect as Effect;
      if (method === "DELETE" && effect !== "destructive") {
        report(`${path}.effect`, "DELETE must be destructive.");
      } else if (effect === "read" && (method === "PUT" || method === "PATCH")) {
        report(`${path}.effect`, `${method} cannot be read.`);
      } else if (effect === "read" && method === "POST") {
        warn(`${path}.effect`, "POST is declared as read. Confirm it changes nothing.");
      }
    }
  }
  if (item.enabled !== undefined && typeof item.enabled !== "boolean") {
    report(`${path}.enabled`, "Must be true or false.");
  }
  const enabled = item.enabled === undefined ? method === "GET" && effect === "read" : item.enabled === true;
  if (item.enabled === undefined && !enabled) {
    warn(`${path}.enabled`, "Off by default because this tool is not a plain read.");
  }
  return {
    id: item.id as string,
    name: item.name as string,
    title: readString(item.title, `${path}.title`, 200, report),
    description: readString(item.description, `${path}.description`, 8192, report, true),
    method: method as Method,
    path: item.path as string,
    parameters,
    effect,
    enabled,
  };
}

export function validateConfig(input: unknown): Validation {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const report: Report = (path, message) => {
    if (errors.length < LIMITS.issues) errors.push({ path, message });
  };
  const warn: Report = (path, message) => { warnings.push({ path, message }); };

  const copy = snapshot(input, report);
  if (!copy) return { ok: false, errors };
  const root = readObject(copy.value, "$", ["version", "name", "upstream", "tools"], report);
  if (!root) return { ok: false, errors };

  if (root.version !== 1) report("version", "Must be 1.");
  const name = readString(root.name, "name", 100, report);
  const upstream = readObject(root.upstream, "upstream", ["baseUrl", "auth"], report);
  let auth: Auth = { mode: "none" };
  let baseUrl: string | null = null;
  if (upstream) {
    const problem = publicUrlProblem(upstream.baseUrl);
    if (problem) report("upstream.baseUrl", problem);
    else baseUrl = upstream.baseUrl as string;
    auth = readAuth(upstream.auth, "upstream.auth", report);
  }

  const tools: (Tool | GraphqlTool)[] = [];
  if (!Array.isArray(root.tools) || root.tools.length === 0) {
    report("tools", "Must list at least one tool.");
  } else if (root.tools.length > LIMITS.tools) {
    report("tools", `Must have at most ${LIMITS.tools} tools.`);
  } else {
    const ids = new Set<string>();
    const names = new Set<string>();
    const routes = new Map<string, "rest" | "graphql">();
    root.tools.forEach((raw, i) => {
      const at = `tools[${i}]`;
      const tool = readTool(raw, at, baseUrl, report, warn);
      if (!tool) return;
      if (ids.has(tool.id)) report(`${at}.id`, "Duplicate tool id.");
      if (names.has(tool.name)) report(`${at}.name`, "Duplicate tool name.");
      const route = `${tool.method} ${String(tool.path).replace(/\{[^{}/]+\}/g, "{}")}`;
      // Every query goes to the same address, so only two of them may share a route.
      const kind = graphqlOf(tool) ? "graphql" : "rest";
      const taken = routes.get(route);
      if (taken && !(taken === "graphql" && kind === "graphql")) {
        report(`${at}.path`, "Another tool already uses this method and path.");
      }
      ids.add(tool.id);
      names.add(tool.name);
      routes.set(route, kind);
      tools.push(tool);
    });
    if (tools.filter(graphqlOf).length > ADAPTER_LIMITS.operations) {
      report("tools", `Must have at most ${ADAPTER_LIMITS.operations} GraphQL tools.`);
    }
    if (!tools.some((tool) => tool.enabled)) warn("tools", "No tool is enabled.");
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    config: { version: 1, name, upstream: { baseUrl: upstream!.baseUrl as string, auth }, tools },
    warnings,
  };
}

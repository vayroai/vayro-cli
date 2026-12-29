import { canonicalJson } from "../canonical";
import type { Auth, Config, Issue, Parameter, Tool, Validation } from "../types";
import {
  SCHEMA_CHILDREN, SCHEMA_LISTS, SCHEMA_MAPS,
  authHeaderProblem, isScalarSchema, publicUrlProblem, validateConfig,
} from "../validate";

/**
 * Turns a parsed OpenAPI 3.0 or 3.1 document into a draft config.
 *
 * It never fetches anything. An operation the runtime cannot call faithfully
 * is left out with a warning, never approximated. Only plain GET reads start
 * enabled; the owner turns on the rest.
 */
type Json = Record<string, unknown>;
type Method = Tool["method"];

const METHODS: readonly Method[] = ["GET", "PUT", "POST", "DELETE", "PATCH"];
const MAX_REF_DEPTH = 24;
const MAX_SCHEMA_NODES = 20_000;

/** The document asks for something the runtime cannot do. Messages are safe to show. */
class Unsupported extends Error {}

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value: Json, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
const pointer = (...parts: string[]) =>
  `#/${parts.map((p) => p.slice(0, 200).replace(/~/g, "~0").replace(/\//g, "~1")).join("/")}`;

function lookup(doc: Json, ref: unknown): unknown {
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    throw new Unsupported("Uses a reference outside this document.");
  }
  let node: unknown = doc;
  for (const raw of ref.slice(2).split("/")) {
    let key: string;
    try {
      key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    } catch {
      throw new Unsupported("Uses an invalid reference.");
    }
    if (node === null || typeof node !== "object" || !own(node as Json, key)) {
      throw new Unsupported("Uses a reference that does not exist.");
    }
    node = (node as Json)[key];
  }
  return node;
}

/** Follows references on parameters, bodies, path items and security schemes. */
function deref(doc: Json, value: unknown): Json {
  let node = value;
  for (let hops = 0; isObject(node) && own(node, "$ref"); hops++) {
    if (hops > MAX_REF_DEPTH) throw new Unsupported("Uses a circular reference.");
    node = lookup(doc, node.$ref);
  }
  if (!isObject(node)) throw new Unsupported("Is malformed.");
  return node;
}

const ANNOTATIONS = ["title", "description", "default", "deprecated", "examples", "readOnly", "writeOnly"];
/** Carry no constraint on what the assistant may send. */
const DROPPED = new Set([
  "xml", "externalDocs", "discriminator", "$comment", "$schema", "$id", "$anchor", "$defs", "definitions",
]);

/** Inlines references and rewrites OpenAPI 3.0 keywords as JSON Schema. */
function inlineSchema(doc: Json, input: unknown): Json {
  const modern = String(doc.openapi).startsWith("3.1");
  let nodes = 0;

  const visit = (value: unknown, trail: readonly string[], depth: number): unknown => {
    if (typeof value === "boolean") return value;
    if (!isObject(value)) throw new Unsupported("Has a malformed schema.");
    if (++nodes > MAX_SCHEMA_NODES || depth > MAX_REF_DEPTH) {
      throw new Unsupported("Has a schema that is too large.");
    }
    if (own(value, "$ref")) {
      const ref = String(value.$ref);
      if (trail.includes(ref)) throw new Unsupported("Has a schema that refers to itself.");
      const target = visit(lookup(doc, value.$ref), [...trail, ref], depth + 1);
      const notes: Json = {};
      const limits: Json = {};
      for (const [key, child] of Object.entries(value)) {
        if (key === "$ref") continue;
        (ANNOTATIONS.includes(key) ? notes : limits)[key] = child;
      }
      // OpenAPI 3.0 ignores constraints beside a reference; 3.1 applies them.
      const extra = modern ? visit(limits, trail, depth + 1) as Json : {};
      if (Object.keys(extra).length > 0) return { allOf: [target, extra], ...notes };
      return isObject(target) ? { ...target, ...notes } : target;
    }

    const out: Json = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === "__proto__") throw new Unsupported("Has a malformed schema.");
      if (DROPPED.has(key) || key.startsWith("x-") || key === "nullable" || key === "example") continue;
      if (key === "exclusiveMinimum" || key === "exclusiveMaximum") {
        if (typeof child !== "boolean") out[key] = child;
      } else if (SCHEMA_CHILDREN.includes(key)) {
        out[key] = visit(child, trail, depth + 1);
      } else if (SCHEMA_LISTS.includes(key) && Array.isArray(child)) {
        out[key] = child.map((item) => visit(item, trail, depth + 1));
      } else if (SCHEMA_MAPS.includes(key) && isObject(child)) {
        out[key] = Object.fromEntries(
          Object.entries(child).map(([name, item]) => [name, visit(item, trail, depth + 1)]),
        );
      } else {
        out[key] = child;
      }
    }
    if (own(value, "example") && !own(out, "examples")) out.examples = [value.example];
    if (value.exclusiveMinimum === true && own(out, "minimum")) {
      out.exclusiveMinimum = out.minimum;
      delete out.minimum;
    }
    if (value.exclusiveMaximum === true && own(out, "maximum")) {
      out.exclusiveMaximum = out.maximum;
      delete out.maximum;
    }
    if (value.nullable === true) {
      if (typeof out.type === "string" && !["allOf", "anyOf", "oneOf", "not", "const"].some((k) => own(out, k))) {
        out.type = [out.type, "null"];
        if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...out.enum, null];
      } else {
        return { anyOf: [out, { type: "null" }] };
      }
    }
    return out;
  };

  const schema = visit(input, [], 0);
  if (!isObject(schema)) throw new Unsupported("Has a schema that allows anything or nothing.");
  return schema;
}

/** Reads a JSON object body as named fields, merging a plain allOf. */
function bodyFields(schema: Json, warn: (message: string) => void): Pick<Parameter, "name" | "required" | "schema">[] {
  const fields = new Map<string, unknown>();
  const required = new Set<string>();
  let open = false;
  const read = (part: unknown): void => {
    if (!isObject(part)) throw new Unsupported("Has a request body that is not an object with named fields.");
    for (const key of Object.keys(part)) {
      if (!["type", "properties", "required", "additionalProperties", "allOf"].includes(key) &&
          !ANNOTATIONS.includes(key)) {
        throw new Unsupported("Has a request body that cannot be expressed as named fields.");
      }
    }
    if (part.type !== undefined && part.type !== "object") {
      throw new Unsupported("Has a request body that is not an object with named fields.");
    }
    if (isObject(part.properties)) {
      for (const [name, field] of Object.entries(part.properties)) {
        if (fields.has(name) && canonicalJson(fields.get(name)) !== canonicalJson(field)) {
          throw new Unsupported("Has a request body that defines a field twice.");
        }
        fields.set(name, field);
      }
    }
    if (Array.isArray(part.required)) part.required.forEach((name) => required.add(String(name)));
    if (part.additionalProperties !== undefined && part.additionalProperties !== false) open = true;
    if (Array.isArray(part.allOf)) part.allOf.forEach(read);
  };
  read(schema);

  let readOnly = false;
  const out: Pick<Parameter, "name" | "required" | "schema">[] = [];
  for (const [name, field] of fields) {
    if (isObject(field) && field.readOnly === true) {
      readOnly = true;
      required.delete(name);
      continue;
    }
    out.push({ name, required: required.delete(name), schema: isObject(field) ? field : field === true ? {} : { not: {} } });
  }
  if (required.size > 0) throw new Unsupported("Requires a body field it does not define.");
  if (out.length === 0) throw new Unsupported("Has a request body without named fields.");
  if (open) warn("The body also accepts undeclared fields. Only declared fields were imported.");
  if (readOnly) warn("Read-only body fields were left out.");
  return out;
}

type Access = { auth: Auth; key: string };

function schemeAccess(doc: Json, name: string): Access | null {
  const components = isObject(doc.components) ? doc.components : {};
  const schemes = isObject(components.securitySchemes) ? components.securitySchemes : {};
  if (!own(schemes, name)) return null;
  let scheme: Json;
  try {
    scheme = deref(doc, schemes[name]);
  } catch {
    return null;
  }
  const secretRef = name.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^[^A-Za-z]+/, "").slice(0, 64) || "upstream_credential";
  let auth: Auth | null = null;
  const type = scheme.type;
  if (type === "http") {
    const kind = String(scheme.scheme).toLowerCase();
    if (kind === "bearer" || kind === "basic") {
      auth = { mode: "static", header: "Authorization", scheme: kind === "bearer" ? "Bearer" : "Basic", secretRef };
    }
  } else if (type === "apiKey" && scheme.in === "header" && !authHeaderProblem(scheme.name)) {
    auth = { mode: "static", header: scheme.name as string, secretRef };
  } else if (type === "openIdConnect" && typeof scheme.openIdConnectUrl === "string") {
    const issuer = scheme.openIdConnectUrl.replace(/\/\.well-known\/openid-configuration$/, "");
    if (issuer !== scheme.openIdConnectUrl && !publicUrlProblem(issuer)) auth = { mode: "passthrough", issuer };
  }
  return auth && { auth, key: canonicalJson(auth) };
}

const NONE: Access = { auth: { mode: "none" }, key: "none" };

/** Alternatives the runtime can satisfy: no credentials, or exactly one scheme. */
function accessOptions(doc: Json, operation: Json): Access[] {
  const security = operation.security ?? doc.security;
  if (security === undefined || (Array.isArray(security) && security.length === 0)) return [NONE];
  if (!Array.isArray(security)) return [];
  return security.flatMap((option) => {
    if (!isObject(option)) return [];
    const names = Object.keys(option);
    if (names.length === 0) return [NONE];
    const access = names.length === 1 ? schemeAccess(doc, names[0]) : null;
    return access ? [access] : [];
  });
}

function serverUrl(doc: Json, warnings: Issue[]): { url: string } | { error: Issue } {
  const at = pointer("servers", "0", "url");
  const servers = Array.isArray(doc.servers) ? doc.servers : [];
  const server = servers[0];
  if (!isObject(server) || typeof server.url !== "string") {
    return { error: { path: pointer("servers"), message: "Add the public https:// URL of the API." } };
  }
  const variables = isObject(server.variables) ? server.variables : {};
  let missing = false;
  let filled = false;
  const url = server.url.trim().replace(/\{([^{}]*)\}/g, (match, name: string) => {
    const variable = own(variables, name) ? variables[name] : undefined;
    if (!isObject(variable) || typeof variable.default !== "string" || !variable.default) {
      missing = true;
      return match;
    }
    filled = true;
    return variable.default;
  });
  if (missing) return { error: { path: at, message: "Replace the server variables with the real URL." } };
  const problem = publicUrlProblem(url);
  if (problem) return { error: { path: at, message: problem } };
  if (filled) warnings.push({ path: at, message: "Server variables were filled with their defaults. Check the URL." });
  if (servers.length > 1) warnings.push({ path: pointer("servers"), message: "Only the first server was used." });
  return { url };
}

/** Short and stable, so ids do not depend on the order of the document. */
function hash(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}

const slug = (value: string) => value.trim().replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
const suffixed = (base: string, key: string) => `${base.slice(0, 55)}_${hash(key)}`;

type Operation = { path: string; method: Method; item: Json; operation: Json; at: string; key: string };

function readParameters(doc: Json, entry: Operation, warn: (message: string) => void): Parameter[] {
  const { item, operation, method } = entry;
  const merged = new Map<string, Json>();
  for (const list of [item.parameters, operation.parameters]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Unsupported("Has a malformed parameter list.");
    for (const raw of list) {
      const parameter = deref(doc, raw);
      merged.set(`${String(parameter.in)}:${String(parameter.name)}`, parameter);
    }
  }

  // An optional input the runtime cannot send is dropped with a warning. A
  // required one makes the whole operation unsupported.
  const optional = (required: boolean, label: string, read: () => Parameter[]): Parameter[] => {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof Unsupported) || required) throw error;
      warn(`Left out ${label}. ${error.message}`);
      return [];
    }
  };

  let body: Parameter[] = [];
  if (operation.requestBody !== undefined) {
    const request = deref(doc, operation.requestBody);
    body = optional(request.required === true, "the optional request body", () => {
      if (method === "GET" || method === "DELETE") {
        throw new Unsupported(`The runtime does not send a body with ${method}.`);
      }
      const content = isObject(request.content) ? request.content : {};
      const type = Object.keys(content).find((t) => t.split(";", 1)[0].trim().toLowerCase() === "application/json");
      const media = type === undefined ? undefined : content[type];
      if (!isObject(media) || media.schema === undefined) {
        throw new Unsupported("Only application/json request bodies with a schema are supported.");
      }
      const notes: string[] = [];
      const fields = bodyFields(inlineSchema(doc, media.schema), (message) => notes.push(message));
      if (request.required !== true && fields.some((field) => field.required)) {
        notes.push("The optional body has required fields, so the body became required.");
      }
      notes.forEach(warn);
      return fields.map((field) => ({ ...field, in: "body" as const }));
    });
  }

  const inputs = [...merged.values()].flatMap((parameter): Parameter[] => {
    const name = String(parameter.name);
    const place = parameter.in;
    // OpenAPI says these header parameters are to be ignored.
    if (place === "header" && /^(?:accept|content-type|authorization)$/i.test(name)) return [];
    const required = place === "path" || parameter.required === true;
    return optional(required, `the optional ${String(place)} parameter ${JSON.stringify(name.slice(0, 64))}`, () => {
      if (place !== "path" && place !== "query") {
        throw new Unsupported(`The runtime cannot send ${String(place).slice(0, 20)} parameters.`);
      }
      if (parameter.schema === undefined) throw new Unsupported("Has a parameter without a schema.");
      if (parameter.style !== undefined && parameter.style !== (place === "path" ? "simple" : "form")) {
        throw new Unsupported("Uses an unsupported parameter style.");
      }
      const schema = inlineSchema(doc, parameter.schema);
      if (!isScalarSchema(schema, place === "query")) {
        throw new Unsupported("The runtime can only send single values in the path or query.");
      }
      if (place === "query" && body.length > 0) {
        throw new Unsupported("The runtime cannot send query and body parameters in one request.");
      }
      const description = text(parameter.description);
      return [{ name, in: place, required, schema, ...(description ? { description } : {}) }];
    });
  });
  return [...inputs, ...body];
}

export function importOpenApi(input: unknown): Validation {
  const fail = (path: string, message: string): Validation => ({ ok: false, errors: [{ path, message }] });
  if (!isObject(input)) return fail("#", "Must be a parsed OpenAPI document.");
  if (input.swagger !== undefined) {
    return fail("#/swagger", "Swagger 2.0 is not supported. Convert the document to OpenAPI 3 first.");
  }
  if (typeof input.openapi !== "string" || !/^3\.[01](?:\.|$)/.test(input.openapi)) {
    return fail("#/openapi", "Must be OpenAPI 3.0 or 3.1.");
  }
  if (!isObject(input.paths)) return fail("#/paths", "Is required.");
  const doc = input;
  const warnings: Issue[] = [];
  const server = serverUrl(doc, warnings);
  if ("error" in server) return { ok: false, errors: [server.error] };

  const found: Operation[] = [];
  const skip = (at: string, reason: string) => {
    warnings.push({ path: at, message: `Operation left out. ${reason}` });
  };
  for (const [path, rawItem] of Object.entries(input.paths)) {
    if (path.startsWith("x-")) continue;
    let item: Json;
    try {
      item = deref(doc, rawItem);
    } catch (error) {
      if (!(error instanceof Unsupported)) throw error;
      skip(pointer("paths", path), error.message);
      continue;
    }
    for (const method of ["head", "options", "trace"]) {
      if (own(item, method)) skip(pointer("paths", path, method), `The runtime does not support ${method.toUpperCase()}.`);
    }
    for (const method of METHODS) {
      const operation = item[method.toLowerCase()];
      if (operation === undefined) continue;
      const at = pointer("paths", path, method.toLowerCase());
      if (!isObject(operation)) skip(at, "Is malformed.");
      else if (item.servers !== undefined || operation.servers !== undefined) skip(at, "It uses its own server.");
      else found.push({ path, method, item, operation, at, key: `${method} ${path}` });
    }
  }

  // One config has one credential, so use the one that covers most operations.
  const options = new Map(found.map((entry) => [entry, accessOptions(doc, entry.operation)]));
  const uses = new Map<string, { access: Access; count: number }>();
  for (const list of options.values()) {
    for (const [key, access] of new Map(list.map((option) => [option.key, option]))) {
      const use = uses.get(key) ?? { access, count: 0 };
      use.count++;
      uses.set(key, use);
    }
  }
  let chosen = NONE;
  let most = 0;
  for (const { access, count } of uses.values()) {
    if (access !== NONE && count > most) [chosen, most] = [access, count];
  }
  if (chosen.auth.mode === "passthrough") {
    warnings.push({ path: "#/components/securitySchemes", message: "The issuer was read from openIdConnectUrl. Check it." });
  }

  const operationIds = found.map(({ operation }) => text(operation.operationId));
  const idUses = new Map<string, number>();
  const nameUses = new Map<string, number>();
  const baseName = (entry: Operation, id: string | undefined) =>
    slug(id ?? "") || slug(entry.key).toLowerCase() || "tool";
  found.forEach((entry, i) => {
    const id = operationIds[i];
    if (id) idUses.set(id, (idUses.get(id) ?? 0) + 1);
    const name = baseName(entry, id);
    nameUses.set(name, (nameUses.get(name) ?? 0) + 1);
  });

  const upstream: Config["upstream"] = { baseUrl: server.url, auth: chosen.auth };
  const tools: Tool[] = [];
  found.forEach((entry, i) => {
    const { path, method, operation, at, key } = entry;
    if (!options.get(entry)!.some((option) => option === NONE || option.key === chosen.key)) {
      skip(at, "Its authentication is unsupported or differs from the rest of the API.");
      return;
    }
    const operationId = operationIds[i];
    const base = baseName(entry, operationId);
    const name = base.length > 64 || nameUses.get(base)! > 1 || base in Object.prototype ? suffixed(base, key) : base;
    const id = operationId && idUses.get(operationId) === 1 && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(operationId)
      ? operationId
      : `${slug(key).toLowerCase().slice(0, 100)}-${hash(key)}`;
    const summary = text(operation.summary)?.replace(/\s+/g, " ");
    const notes: string[] = [];
    let tool: Tool;
    try {
      tool = {
        id,
        name,
        title: summary && summary.length <= 200 ? summary : name.replace(/[_-]+/g, " ").trim() || name,
        description: text(operation.description) ?? summary ?? `${method} ${path}`,
        method,
        path,
        parameters: readParameters(doc, entry, (message) => notes.push(message)),
        effect: method === "GET" ? "read" : method === "DELETE" ? "destructive" : "write",
        enabled: method === "GET" && operation.deprecated !== true,
      };
    } catch (error) {
      if (!(error instanceof Unsupported)) throw error;
      skip(at, error.message);
      return;
    }
    const checked = validateConfig({ version: 1, name: "draft", upstream, tools: [tool] });
    if (!checked.ok) {
      const { path: where, message } = checked.errors[0];
      skip(at, `${where.replace(/^tools\[0\]\.?/, "")}: ${message}`);
      return;
    }
    if (operation.deprecated === true) notes.push("Deprecated, so it starts off.");
    for (const message of notes) warnings.push({ path: at, message });
    tools.push(tool);
  });

  if (tools.length === 0) {
    const errors = [{ path: "#/paths", message: "No operation could be imported." }, ...warnings];
    return { ok: false, errors };
  }
  const info = isObject(doc.info) ? doc.info : {};
  const title = text(info.title)?.replace(/\s+/g, " ");
  if (!title || title.length > 100) {
    warnings.push({ path: "#/info/title", message: "Missing or too long. Check the generated name." });
  }
  const result = validateConfig({
    version: 1,
    name: title ? title.slice(0, 100).trim() : new URL(server.url).hostname.slice(0, 100),
    upstream,
    tools,
  });
  return result.ok ? { ...result, warnings: [...warnings, ...result.warnings] } : result;
}

import type { Parameter, Tool } from "../../../core/src/types";
import { looksSecret } from "../../../core/src/importers/request";
import { findTop, splitArgs, type Range } from "./lex";
import { safeName } from "./javascript";
import type { Args, PyClass, PyFunction, PyModule, PyProject, Resolved } from "./python";
import { issue, type Ambiguity, type AuthHint, type Evidence, type Found } from "./types";

type Json = Record<string, unknown>;
type Method = Tool["method"];
const VERBS = new Map<string, Method>([["get", "GET"], ["post", "POST"], ["put", "PUT"], ["patch", "PATCH"], ["delete", "DELETE"]]);

const SCALARS: Record<string, Json> = {
  str: { type: "string" }, int: { type: "integer" }, float: { type: "number" }, bool: { type: "boolean" },
  Decimal: { type: "number" }, UUID: { type: "string", format: "uuid" }, UUID4: { type: "string", format: "uuid" },
  datetime: { type: "string", format: "date-time" }, date: { type: "string", format: "date" }, time: { type: "string", format: "time" },
  EmailStr: { type: "string", format: "email" }, HttpUrl: { type: "string", format: "uri" }, AnyUrl: { type: "string", format: "uri" },
  PositiveInt: { type: "integer", minimum: 1 }, NonNegativeInt: { type: "integer", minimum: 0 },
};
const LISTS = new Set(["list", "List", "set", "Set", "frozenset", "tuple", "Tuple", "Sequence", "Iterable"]);
const OBJECTS = new Set(["dict", "Dict", "Mapping"]);
const MARKERS = new Set(["Query", "Path", "Body", "Header", "Cookie", "Form", "File", "Depends", "Security", "Field"]);
const INJECTED = new Set(["Response", "BackgroundTasks", "SecurityScopes", "WebSocket"]);
const SECURITY = new Map([
  ["HTTPBearer", "Authorization"], ["HTTPBasic", "Authorization"], ["HTTPDigest", "Authorization"],
  ["OAuth2PasswordBearer", "Authorization"], ["OAuth2AuthorizationCodeBearer", "Authorization"], ["OpenIdConnect", "Authorization"],
  ["APIKeyHeader", ""], ["APIKeyQuery", ""], ["APIKeyCookie", ""],
]);
const KEYWORDS: Record<string, string> = { ge: "minimum", le: "maximum", gt: "exclusiveMinimum", lt: "exclusiveMaximum", multiple_of: "multipleOf" };

type Marker = { name: string; args: Args; mod: PyModule; line: number };
type Shape = { schema: Json; kind: "scalar" | "list" | "object" | "model" | "unknown"; markers: Marker[]; model?: PyClass; known: boolean };
type Param = { name: string; line: number; type: Range | null; value: Range | null };

const last = (name: string) => name.split(".").pop()!;

export function findFastApiRoutes(project: PyProject, found: Found): void {
  const sources = [...project.files].filter(([file]) => file.endsWith(".py"));
  if (!sources.some(([, text]) => /\bfastapi\b/.test(text))) return;

  type Entry = { path: string | null; where: Evidence } & (
    | { kind: "route"; method: Method; mod: PyModule; args: Args; fn: PyFunction }
    | { kind: "mount"; target: string });
  type Owner = { key: string; app: boolean; name: string; prefix: string | null; where: Evidence; mod: PyModule; entries: Entry[] };
  const owners = new Map<string, Owner>();

  const owner = (mod: PyModule, name: string[] | null): Owner | null => {
    const value = name && project.resolve(mod, name);
    if (value?.kind !== "value") return null;
    const call = project.call(value.mod, value.s, value.e);
    const type = call?.name && /^fastapi(?:\.|$)/.test(call.name) ? last(call.name) : null;
    if (type !== "FastAPI" && type !== "APIRouter") return null;
    const key = `${value.mod.file}:${value.s}`;
    let item = owners.get(key);
    if (!item) {
      const prefix = type === "APIRouter" ? call!.args.named.get("prefix") : undefined;
      const where = { file: value.mod.file, line: value.mod.t[value.s].line, what: type === "FastAPI" ? "Creates a FastAPI app" : "Creates an APIRouter" };
      item = {
        key, app: type === "FastAPI", name: last(name!.join(".")), where, mod: value.mod, entries: [],
        prefix: prefix ? project.string(value.mod, prefix.s, prefix.e) : call!.args.unpacked ? null : "",
      };
      owners.set(key, item);
      if (type === "FastAPI" && call!.args.named.has("root_path")) {
        found.warnings.push(issue("root_path", "note", "This app sets root_path. Make sure the base URL you choose includes any proxy prefix.", where));
      }
    }
    return item;
  };

  for (const [file, text] of sources) {
    if (!/\b(?:fastapi|include_router|add_api_route)\b|@\s*[\w.]+\.(?:get|post|put|patch|delete|api_route)\s*\(/.test(text)) continue;
    const mod = project.module(file);
    if (!mod) continue;
    const { t } = mod;
    const pending: { at: number; add: () => void }[] = [];

    for (const { at, fn } of mod.decorated) {
      if (t[at.e - 1].v !== ")") continue;
      const open = t[at.e - 1].pair;
      const callee = project.dotted(mod, at.s, open);
      const verb = callee?.[callee.length - 1] ?? "";
      if (!callee || (!VERBS.has(verb) && verb !== "api_route")) continue;
      const where: Evidence = { file, line: t[at.s].line, what: `Declares ${VERBS.get(verb) ?? "a route"}` };
      const target = owner(mod, callee.slice(0, -1));
      const args = project.call(mod, at.s, at.e)!.args;
      const first = args.named.get("path") ?? args.positional[0];
      if (!target) {
        if (first && project.string(mod, first.s, first.e)?.startsWith("/")) {
          found.warnings.push(issue("router_unresolved", "note", "This looks like a route, but Vayro could not tell which FastAPI app or router it belongs to. It was left out.", where));
        }
        continue;
      }
      let methods: Method[] = VERBS.has(verb) ? [VERBS.get(verb)!] : [];
      if (verb === "api_route") {
        const list = args.named.get("methods");
        const values = !list ? ["GET"] : t[list.s].v === "[" ? splitArgs(t, list.s + 1, t[list.s].pair).map((part) => project.string(mod, part.s, part.e)) : [null];
        if (values.includes(null)) found.warnings.push(issue("methods_unresolved", "note", "Vayro could not read every method of this route.", where));
        methods = values.flatMap((value) => VERBS.get(value?.toLowerCase() ?? "") ?? []);
      }
      const path = first ? project.string(mod, first.s, first.e) : null;
      for (const method of methods) {
        pending.push({ at: at.s, add: () => target.entries.push({ kind: "route", method, path, where: { ...where, what: `Declares ${method}` }, mod, args, fn }) });
      }
    }

    for (let i = 2; i < t.length; i++) {
      if (t[i].v !== "(" || t[i - 2].v !== "." || !["include_router", "mount", "add_api_route"].includes(t[i - 1].v)) continue;
      const what = t[i - 1].v;
      let s = i - 3;
      while (t[s - 1]?.v === "." && t[s - 2]?.kind === "id") s -= 2;
      const target = owner(mod, project.dotted(mod, s, i - 2));
      if (!target) {
        if (what === "include_router") found.warnings.push(issue("mount_unresolved", "note", "A router is included here in an app Vayro could not trace.", { file, line: t[i].line, what: "Untraced include" }));
        continue;
      }
      const { args } = project.call(mod, s, t[i].pair + 1)!;
      const where: Evidence = { file, line: t[i - 1].line, what: what === "mount" ? "Mounts an app" : "Includes a router" };
      if (what === "add_api_route") {
        found.warnings.push(issue("route_unresolved", "note", "Routes added with add_api_route are not read. Add this one by hand.", { ...where, what: "Route added by a call" }));
        continue;
      }
      const mountPath = what === "mount" ? args.named.get("path") ?? args.positional[0] : args.named.get("prefix");
      const childRange = what === "mount" ? args.named.get("app") ?? args.positional[1] : args.named.get("router") ?? args.positional[0];
      const child = childRange ? owner(mod, project.dotted(mod, childRange.s, childRange.e)) : null;
      if (!child) {
        if (what === "include_router") found.warnings.push(issue("mount_unresolved", "note", "A router is included here, but Vayro could not trace it. Its routes are missing or have no full path.", { ...where, what: "Untraced router" }));
        continue;
      }
      const path = mountPath ? project.string(mod, mountPath.s, mountPath.e) : args.unpacked ? null : "";
      pending.push({ at: i, add: () => target.entries.push({ kind: "mount", path, target: child.key, where }) });
    }
    pending.sort((a, b) => a.at - b.at).forEach((item) => item.add());
    found.authHints.push(...authHints(project, mod));
  }

  const mounted = new Set([...owners.values()].flatMap((item) => item.entries.flatMap((entry) => (entry.kind === "mount" ? [entry.target] : []))));
  const reached = new Set<string>();
  let budget = 20_000;
  const walk = (item: Owner, app: string, before: string, chain: Evidence[], inherited: Ambiguity | null, stack: string[]) => {
    reached.add(item.key);
    const unread = (where: Evidence) => issue("path_unresolved", "blocks", "Part of this path is worked out when the app runs, so Vayro cannot read it.", where);
    const problem = inherited ?? (item.prefix === null ? unread(item.where) : null);
    const prefix = before + (item.prefix ?? "/(unknown)");
    for (const entry of item.entries) {
      if (--budget < 0) return;
      const full = prefix + (entry.path ?? "/(unknown)");
      const blocked = problem ?? (entry.path === null ? unread(entry.where) : null);
      if (entry.kind === "mount") {
        const child = owners.get(entry.target)!;
        if (!stack.includes(child.key)) walk(child, app, full, [...chain, entry.where], blocked, [...stack, child.key]);
        continue;
      }
      const { mod, args, fn } = entry;
      const { path, names, problem: pattern } = fastApiPath(full || "/");
      const read = readFunction(project, fn, names, entry.method);
      if (blocked) read.ambiguities.push(blocked);
      else if (pattern) read.ambiguities.push(issue("unsupported_path", "blocks", pattern, entry.where));
      if (args.named.has("dependencies")) read.ambiguities.push(issue("dependencies", "note", "This route has extra dependencies, which may require sign-in or other inputs.", entry.where));
      const hidden = args.named.get("include_in_schema");
      if (hidden && mod.t[hidden.s].v === "False") read.ambiguities.push(issue("hidden_from_schema", "note", "This route is hidden from the app's own API docs, so it may not be meant for customers.", entry.where));
      const text = (key: string) => {
        const range = args.named.get(key);
        return range ? project.string(mod, range.s, range.e) : null;
      };
      const description = cleanDoc(text("description") ?? fn.doc ?? text("summary"));
      found.routes.push({
        framework: "fastapi", app, method: entry.method, path, name: text("operation_id") ?? fn.name,
        ...(description ? { description } : {}),
        parameters: read.parameters, ambiguities: read.ambiguities,
        evidence: [entry.where, { file: fn.mod.file, line: fn.line, what: `Handler ${safeName(fn.name)}` }, ...chain],
      });
    }
  };
  const start = (item: Owner, problem: Ambiguity | null) => {
    const id = `fastapi:${item.where.file}#${safeName(item.name)}`;
    const before = found.routes.length;
    walk(item, id, "", [], problem, [item.key]);
    if (found.routes.length > before) found.apps.push({ id, framework: "fastapi", evidence: [item.where] });
  };
  for (const item of owners.values()) if (item.app && !mounted.has(item.key)) start(item, null);
  for (const item of owners.values()) {
    if (!reached.has(item.key) && item.entries.length) {
      start(item, issue("not_mounted", "blocks", "Vayro could not find where this router is included, so the full path is unknown.", item.where));
    }
  }
}

export function fastApiPath(path: string): { path: string; names: string[]; problem: string | null } {
  const names: string[] = [];
  let problem: string | null = null;
  const out = path.replace(/\{([^{}:]+)(?::([^{}]+))?\}/g, (_, name: string, converter?: string) => {
    names.push(name);
    if (converter === "path") problem = "A path converter matches several path parts, which one tool cannot express.";
    return `{${name}}`;
  });
  return { path: out, names, problem };
}

function cleanDoc(doc: string | null): string | null {
  if (!doc) return null;
  // FastAPI drops everything after a form feed from public docs.
  const text = doc.split("\f")[0].replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
  if (!text || looksSecret(text)) return null;
  return text.length > 1000 ? `${text.slice(0, 999).trimEnd()}…` : text;
}

function authHints(project: PyProject, mod: PyModule): AuthHint[] {
  const out: AuthHint[] = [];
  for (const decl of mod.decls.values()) {
    if (decl?.kind !== "value") continue;
    const call = project.call(mod, decl.s, decl.e);
    const type = call?.name?.startsWith("fastapi.security") ? last(call.name) : "";
    if (!SECURITY.has(type)) continue;
    const range = type === "APIKeyHeader" ? call!.args.named.get("name") : undefined;
    const header = SECURITY.get(type) || (range && project.string(mod, range.s, range.e)) || undefined;
    out.push({ file: mod.file, line: mod.t[decl.s].line, ...(header ? { header: safeName(header) } : {}), what: `Uses ${type}` });
  }
  return out;
}

function functionParams(mod: PyModule, range: Range): Param[] {
  const { t } = mod;
  return splitArgs(t, range.s, range.e).flatMap(({ s, e }) => {
    if (t[s].kind !== "id") return [];
    const eq = findTop(t, s, e, "=");
    const colon = findTop(t, s, eq < 0 ? e : eq, ":");
    return [{
      name: t[s].v, line: t[s].line,
      type: colon < 0 ? null : { s: colon + 1, e: eq < 0 ? e : eq },
      value: eq < 0 ? null : { s: eq + 1, e },
    }];
  });
}

/** Reads a type annotation into JSON Schema. Unknown parts are left open and reported by `known`. */
function shapeOf(project: PyProject, mod: PyModule, range: Range, depth = 0, seen: PyClass[] = []): Shape {
  const { t } = mod;
  const { s, e } = range;
  const unknown: Shape = { schema: {}, kind: "unknown", markers: [], known: false };
  const inner = (part: Range) => shapeOf(project, mod, part, depth + 1, seen);
  if (depth > 12 || e <= s || ++project.types > 2000) return unknown;
  const isNone = (part: Range) => part.e === part.s + 1 && t[part.s].v === "None";
  const union = (parts: Range[]): Shape => {
    const real = parts.filter((part) => !isNone(part)).map(inner);
    if (real.length === 1) return real[0];
    const scalar = real.every((item) => item.kind === "scalar");
    return { schema: { anyOf: real.map((item) => item.schema) }, kind: scalar ? "scalar" : "unknown", markers: [], known: real.every((item) => item.known) };
  };
  const pipes = splitArgs(t, s, e, "|");
  if (pipes.length > 1) return union(pipes);
  if (t[e - 1].v === "]") {
    const open = t[e - 1].pair;
    const name = project.dotted(mod, s, open);
    if (!name) return unknown;
    const target = project.resolve(mod, name);
    const generic = target?.kind === "external" ? last(target.name) : name.length === 1 && !target ? name[0] : "";
    const args = splitArgs(t, open + 1, e - 1);
    if (!args.length) return unknown;
    if (generic === "Annotated") {
      const base = inner(args[0]);
      return { ...base, markers: [...base.markers, ...args.slice(1).flatMap((part) => marker(project, mod, part) ?? [])] };
    }
    if (generic === "Optional") return inner(args[0]);
    if (generic === "Union") return union(args);
    if (generic === "Literal") {
      const values = args.map((part) => literal(project, mod, part));
      return values.some((value) => value === undefined) ? unknown : { schema: { enum: [...new Set(values)] }, kind: "scalar", markers: [], known: true };
    }
    if (LISTS.has(generic)) {
      const item = inner(args[0]);
      return { schema: { type: "array", items: item.schema }, kind: "list", markers: [], known: item.known };
    }
    if (OBJECTS.has(generic)) return { schema: { type: "object" }, kind: "object", markers: [], known: true };
    return unknown;
  }
  const name = project.dotted(mod, s, e);
  if (!name) return unknown;
  const target: Resolved | null = project.resolve(mod, name);
  if (!target || target.kind === "external") {
    if (!target && (name.length > 1 || mod.decls.has(name[0]) || mod.imports.has(name[0]))) return unknown;
    const simple = target?.kind === "external" ? last(target.name) : name[0];
    if (Object.hasOwn(SCALARS, simple)) return { schema: { ...SCALARS[simple] }, kind: "scalar", markers: [], known: true };
    if (LISTS.has(simple)) return { schema: { type: "array", items: {} }, kind: "list", markers: [], known: true };
    if (OBJECTS.has(simple)) return { schema: { type: "object" }, kind: "object", markers: [], known: true };
    return unknown;
  }
  if (target.kind === "value") return shapeOf(project, target.mod, target, depth + 1, seen);
  if (target.kind === "function") return unknown;
  const values = enumValues(project, target);
  if (values) return { schema: { enum: values }, kind: "scalar", markers: [], known: true };
  if (!isModel(project, target)) return unknown;
  if (seen.includes(target)) return { schema: { type: "object" }, kind: "model", markers: [], model: target, known: false };
  const fields = modelFields(project, target, depth + 1, [...seen, target]);
  const required = fields.items.filter((field) => field.required).map((field) => field.name);
  return {
    schema: { type: "object", properties: Object.fromEntries(fields.items.map((field) => [field.name, field.schema])), ...(required.length ? { required } : {}) },
    kind: "model", markers: [], model: target, known: fields.known,
  };
}

function marker(project: PyProject, mod: PyModule, range: Range): Marker | null {
  const call = project.call(mod, range.s, range.e);
  const name = call?.name && /^(?:fastapi|pydantic|sqlmodel)(?:\.|$)/.test(call.name) ? last(call.name) : "";
  return MARKERS.has(name) ? { name, args: call!.args, mod, line: mod.t[range.s].line } : null;
}

function literal(project: PyProject, mod: PyModule, range: Range): string | number | boolean | undefined {
  const { t } = mod;
  const negative = t[range.s].v === "-";
  const token = t[negative ? range.s + 1 : range.s];
  if (range.e === range.s + (negative ? 2 : 1)) {
    if (token.kind === "num") {
      const value = Number(token.v.replace(/_/g, ""));
      return Number.isFinite(value) ? (negative ? -value : value) : undefined;
    }
    if (token.v === "True" || token.v === "False") return token.v === "True";
  }
  return project.string(mod, range.s, range.e) ?? undefined;
}

function baseClasses(project: PyProject, item: PyClass): (Resolved | null)[] {
  return item.bases.filter((base) => item.mod.t[base.s + 1]?.v !== "=").map((base) => {
    const name = project.dotted(item.mod, base.s, base.e);
    if (!name) return null;
    return project.resolve(item.mod, name) ?? (name.length === 1 && ["str", "int"].includes(name[0]) ? { kind: "external", name: name[0] } : null);
  });
}

function enumValues(project: PyProject, item: PyClass): (string | number | boolean)[] | null {
  if (!baseClasses(project, item).some((base) => base?.kind === "external" && /^enum\.(?:Str|Int)?Enum$/.test(base.name))) return null;
  const { t } = item.mod;
  const values = item.body.flatMap(({ s, e }) => (t[s].kind === "id" && t[s + 1]?.v === "=" ? [literal(project, item.mod, { s: s + 2, e })] : []));
  return values.length && values.every((value) => value !== undefined) ? [...new Set(values as string[])] : null;
}

function isModel(project: PyProject, item: PyClass, depth = 0): boolean {
  return depth < 8 && baseClasses(project, item).some((base) =>
    base?.kind === "external" ? /^(?:pydantic(?:\.\w+)*\.BaseModel|sqlmodel\.SQLModel)$/.test(base.name)
      : base?.kind === "class" && base !== item && isModel(project, base, depth + 1));
}

type Field = { name: string; schema: Json; required: boolean; description?: string };
function modelFields(project: PyProject, item: PyClass, depth: number, seen: PyClass[]): { items: Field[]; known: boolean } {
  const fields = new Map<string, Field>();
  let known = true;
  for (const base of baseClasses(project, item)) {
    if (base?.kind === "class" && base !== item && depth < 12) {
      const inherited = modelFields(project, base, depth + 1, seen);
      known &&= inherited.known;
      for (const field of inherited.items) fields.set(field.name, field);
    } else if (base?.kind !== "external") known = false;
  }
  const { t } = item.mod;
  for (const { s, e } of item.body) {
    // Model settings can rename fields.
    if (t[s].v === "model_config" || (t[s].v === "class" && t[s + 1]?.v === "Config")) {
      if (/alias_generator/.test(t.slice(s, t[s].v === "class" ? s + 60 : e).map((token) => token.v).join(" "))) known = false;
      continue;
    }
    if (t[s].kind !== "id" || t[s + 1]?.v !== ":" || t[s].v.startsWith("_") || t[s + 2]?.v === "ClassVar") continue;
    const eq = findTop(t, s, e, "=");
    const shape = shapeOf(project, item.mod, { s: s + 2, e: eq < 0 ? e : eq }, depth + 1, seen);
    const value = eq < 0 ? null : { s: eq + 1, e };
    const own = value && marker(project, item.mod, value);
    const markers = [...shape.markers, ...(own ? [own] : [])];
    const details = readMarkers(project, markers, shape);
    known &&= shape.known;
    const name = details.alias ?? t[s].v;
    fields.set(name, { name, schema: details.schema, required: own ? !details.hasDefault : value === null && !details.hasDefault, ...(details.description ? { description: details.description } : {}) });
    if (details.description) fields.get(name)!.schema.description = details.description;
  }
  return { items: [...fields.values()], known };
}

function readMarkers(project: PyProject, markers: Marker[], shape: Shape) {
  const schema: Json = { ...shape.schema };
  let alias: string | undefined;
  let description: string | undefined;
  let hasDefault = false;
  let embed = false;
  for (const { name, args, mod } of markers) {
    if (name === "Depends" || name === "Security") continue;
    const first = args.named.get("default") ?? args.positional[0];
    if (first ? mod.t[first.s].v !== "..." : args.named.has("default_factory")) hasDefault = true;
    for (const [key, range] of args.named) {
      const value = literal(project, mod, range);
      if (KEYWORDS[key] && typeof value === "number") schema[KEYWORDS[key]] = value;
      else if ((key === "min_length" || key === "max_length") && typeof value === "number") {
        schema[key.slice(0, 3) + (shape.kind === "list" ? "Items" : "Length")] = value;
      } else if ((key === "pattern" || key === "regex") && typeof value === "string") {
        try {
          new RegExp(value);
          schema.pattern = value;
        } catch { /* Python-only syntax. The API still checks it. */ }
      } else if ((key === "validation_alias" || (key === "alias" && !alias)) && typeof value === "string") alias = value;
      else if (key === "description" && typeof value === "string") description = cleanDoc(value) ?? undefined;
      else if (key === "embed" && value === true) embed = true;
    }
  }
  return { schema, alias, description, hasDefault, embed };
}

function readFunction(project: PyProject, fn: PyFunction, pathNames: string[], method: Method): { parameters: Parameter[]; ambiguities: Ambiguity[] } {
  project.types = 0;
  const ambiguities: Ambiguity[] = [];
  const path = new Map<string, Parameter>(pathNames.map((name) => [name, { name, in: "path", required: true, schema: { type: "string" } }]));
  const query = new Map<string, Parameter>();
  const bodies: { name: string; shape: Shape; schema: Json; required: boolean; embed: boolean; where: Evidence; description?: string }[] = [];
  const visited = new Set<PyFunction>();

  const visit = (current: PyFunction, depth: number) => {
    if (visited.has(current)) return;
    visited.add(current);
    const { mod } = current;
    for (const param of functionParams(mod, current.params)) {
      const where: Evidence = { file: mod.file, line: param.line, what: `Parameter ${safeName(param.name)}` };
      const shape: Shape = param.type ? shapeOf(project, mod, param.type) : { schema: { type: "string" }, kind: "scalar", markers: [], known: true };
      const own = param.value && marker(project, mod, param.value);
      const markers = [...shape.markers, ...(own ? [own] : [])];
      const place = markers.map((item) => item.name).filter((name) => name !== "Field").pop() ?? null;
      const details = readMarkers(project, markers, shape);
      const required = own ? !details.hasDefault : param.value === null && !details.hasDefault;
      const name = details.alias ?? param.name;
      const described = details.description ? { description: details.description } : {};

      if (place === "Depends" || place === "Security") {
        const dependency = markers.filter((item) => item.name === place).pop()!;
        const range = dependency.args.positional[0] ?? dependency.args.named.get("dependency");
        const target = range && project.dotted(dependency.mod, range.s, range.e);
        const value = target && project.resolve(dependency.mod, target);
        const scheme = value?.kind === "value" ? project.call(value.mod, value.s, value.e)?.name : null;
        if (value?.kind === "function" && depth < 6) visit(value, depth + 1);
        else if (!scheme?.startsWith("fastapi.security")) {
          ambiguities.push(issue("dependency_unresolved", "note", "A dependency could not be traced. It may require sign-in or other inputs.", where));
        }
        continue;
      }
      if (path.has(name)) {
        if (shape.kind === "scalar") path.set(name, { name, in: "path", required: true, schema: details.schema, ...described });
        continue;
      }
      const type = param.type && project.dotted(mod, param.type.s, param.type.e);
      const external = type && project.resolve(mod, type);
      const injected = external?.kind === "external" && /^(?:fastapi|starlette)\./.test(external.name) ? last(external.name) : null;
      if (injected && INJECTED.has(injected)) continue;
      if (injected === "Request" || injected === "HTTPConnection") {
        ambiguities.push(issue("request_passed_on", method === "GET" || method === "DELETE" ? "note" : "review", "The handler takes the raw request, so it may read inputs Vayro cannot see.", where));
        continue;
      }
      if (place === "Form" || place === "File" || injected === "UploadFile") {
        ambiguities.push(issue("unsupported_body", "blocks", "This route takes form data or files. Vayro sends JSON only.", where));
        continue;
      }
      if (place === "Header" || place === "Cookie") {
        ambiguities.push(issue("header_input", "note", `This route reads the ${safeName(details.alias ?? param.name.replace(/_/g, "-"))} ${place.toLowerCase()}. Vayro only sends the sign-in header you choose.`, where));
        continue;
      }
      const isBody = place === "Body" || (place === null && ["model", "object", "list"].includes(shape.kind));
      if (isBody) {
        bodies.push({ name, shape, schema: details.schema, required, embed: details.embed, where, ...described });
      } else if (shape.kind === "scalar") {
        query.set(name, { name, in: "query", required, schema: details.schema, ...described });
      } else if (shape.kind === "list") {
        ambiguities.push(issue("query_list", required ? "review" : "note", `Query parameter ${safeName(name)} takes a list, which Vayro cannot send. It was left out.`, where));
      } else {
        ambiguities.push(issue("parameter_unresolved", "review", `Vayro could not work out the type of ${safeName(name)}. It was left out.`, where));
      }
    }
  };
  visit(fn, 0);

  const parameters = [...path.values()];
  if (!bodies.length) return { parameters: [...parameters, ...query.values()], ambiguities };
  if (method === "GET" || method === "DELETE") {
    ambiguities.push(issue("body_not_sent", "review", `This route takes a body, but Vayro does not send one with ${method}.`, bodies[0].where));
    return { parameters: [...parameters, ...query.values()], ambiguities };
  }
  if (query.size) ambiguities.push(issue("query_and_body", "review", "This route takes both a query and a body. Vayro sends one or the other, so the query parameters were left out.", bodies[0].where));
  const [only] = bodies;
  if (bodies.length === 1 && !only.embed) {
    const properties = only.shape.kind === "model" ? only.shape.schema.properties as Record<string, Json> | undefined : undefined;
    if (!properties) {
      ambiguities.push(issue("body_unknown", "review", "The body is not a model with named fields, so its fields are not known.", only.where));
    } else {
      const needed = (only.shape.schema.required ?? []) as string[];
      for (const [name, schema] of Object.entries(properties)) {
        const { description, ...rest } = schema;
        parameters.push({ name, in: "body", required: only.required && needed.includes(name), schema: rest, ...(typeof description === "string" ? { description } : {}) });
      }
    }
  } else {
    for (const { name, schema, required, description } of bodies) parameters.push({ name, in: "body", required, schema, ...(description ? { description } : {}) });
  }
  if (bodies.some((body) => !body.shape.known && body.shape.kind === "model")) {
    ambiguities.push(issue("body_partly_known", "review", "Some body fields have types or names Vayro could not read.", bodies[0].where));
  }
  return { parameters, ambiguities };
}

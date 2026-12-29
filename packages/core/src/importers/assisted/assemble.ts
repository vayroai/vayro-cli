import type { Auth, Config, Effect, Issue, Parameter, Tool } from "../../types";
import { isScalarSchema, LIMITS, SCHEMA_CHILDREN, SCHEMA_LISTS, SCHEMA_MAPS, validateConfig } from "../../validate";
import { buildDraft, finish, isCredentialName, Unsupported, type Context } from "../request";
import { checkBaseUrl, cleanText, looksLikeInstructions } from "./source";
import type { AssistedResult, Evidence, FieldProvenance, Origin } from "./types";

type Json = Record<string, unknown>;
export type Sourced<T> = { value: T; origin: Origin; evidence: Evidence[]; review: boolean; note?: string };
export type CandidateParameter = {
  name: string;
  in?: Parameter["in"] | "header" | "cookie";
  required?: boolean;
  schema?: Json;
  description?: string;
  origin: Origin;
  evidence: Evidence[];
  note?: string;
};
export type Candidate = {
  at: string;
  method: string;
  /** A path relative to the base URL, or an absolute URL. */
  target: string;
  title?: string;
  description?: string;
  effect?: Effect;
  parameters: CandidateParameter[];
  origin: Origin;
  evidence: Evidence[];
  note?: string;
};
export type Assembly = {
  candidates: Candidate[];
  baseUrl: Sourced<string>;
  auth: Sourced<Auth>;
  name: Sourced<string | undefined>;
  context: Context;
  warnings: Issue[];
  skipped: Issue[];
};

const SEVERITY: Effect[] = ["read", "write", "destructive"];
const PARAMETER_NAME = /^[\w.$:@[\]-]{1,128}$/;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

/** Sample and default values may be somebody's data, so only the shape is kept. */
function withoutValues(schema: unknown, depth = 0): unknown {
  if (depth > LIMITS.jsonDepth) throw new Unsupported("A parameter schema is nested too deeply.");
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return schema;
  const next = (value: unknown) => withoutValues(value, depth + 1);
  return Object.fromEntries(Object.entries(schema)
    .filter(([key]) => !["default", "example", "examples"].includes(key))
    .map(([key, value]) => {
      if (SCHEMA_CHILDREN.includes(key)) return [key, next(value)];
      if (SCHEMA_LISTS.includes(key) && Array.isArray(value)) return [key, value.map(next)];
      if (SCHEMA_MAPS.includes(key) && typeof value === "object" && value !== null) {
        return [key, Object.fromEntries(Object.entries(value).map(([name, child]) => [name, next(child)]))];
      }
      return [key, value];
    }));
}

/** Returns the path below the base URL. */
function relativePath(target: string, baseUrl: string): { path: string; note?: string } {
  const slash = baseUrl.indexOf("/", 8);
  const origin = (slash === -1 ? baseUrl : baseUrl.slice(0, slash)).toLowerCase();
  const prefix = slash === -1 ? "" : baseUrl.slice(slash);
  const below = (path: string) => prefix !== "" && (path === prefix || /^[/?]/.test(path.slice(prefix.length))) && path.startsWith(prefix);
  if (!/^[a-z]+:/i.test(target)) {
    if (!target.startsWith("/")) throw new Unsupported("The path must start with /.");
    return below(target)
      ? { path: target.slice(prefix.length) || "/", note: `The path repeated ${prefix} from the base URL, so it was removed.` }
      : { path: target };
  }
  const [, host, path] = /^(https:\/\/[^/?#]*)([^#]*)/i.exec(target) ?? [];
  if (host === undefined) throw new Unsupported("The URL must start with https://.");
  if (host.toLowerCase() !== origin || (prefix && !below(path))) {
    throw new Unsupported("It is outside the base URL. Import each API separately.");
  }
  return { path: path.slice(prefix.length) || "/" };
}

const operationKey = (tool: Pick<Tool, "method" | "path">) => `${tool.method} ${tool.path.replace(/\{[^{}]*\}/g, "{}")}`;

type Group = { path: string; note?: string; members: Candidate[] };
type BuiltParameter = { value: Parameter; origin: Origin; evidence: Evidence[]; review: boolean; note?: string };

export function assemble(input: Assembly): AssistedResult {
  const { candidates, context, warnings, skipped } = input;
  if (candidates.length > LIMITS.tools) {
    throw new Unsupported(`The source describes more than ${LIMITS.tools} operations. Import the relevant pages only.`);
  }
  const baseUrl = checkBaseUrl(input.baseUrl.value, "baseUrl");
  const origin = new URL(baseUrl).origin;
  const draftFor = (candidate: Candidate, path: string, text: { name?: string; description?: string } = {}) =>
    buildDraft({
      at: candidate.at, method: candidate.method, url: origin + path, ...text,
      headers: [], credentials: [], warnings: [],
    }, context);
  const skip = (at: string, error: unknown) => {
    if (!(error instanceof Unsupported)) throw error;
    skipped.push({ path: at, message: `Skipped: ${error.message}` });
  };

  // The same operation is often listed in an index, a section and a sample.
  const groups = new Map<string, Group>();
  for (const candidate of candidates) {
    try {
      const { path, note } = relativePath(candidate.target, baseUrl);
      const key = operationKey(draftFor(candidate, path).tool);
      const group = groups.get(key);
      if (!group) groups.set(key, { path, note, members: [candidate] });
      else {
        // A stated path has better argument names than one taken from a sample.
        if (group.members.every((m) => m.origin === "example") && candidate.origin !== "example") Object.assign(group, { path, note });
        group.members.push(candidate);
      }
    } catch (error) {
      skip(candidate.at, error);
    }
  }

  const tools: Tool[] = [];
  const fields: FieldProvenance[] = [];
  const add = (path: string, source: Omit<FieldProvenance, "path">) => {
    const { origin: from, evidence, review, note } = source;
    fields.push({ path, origin: from, evidence, review, ...(note ? { note } : {}) });
  };
  add("name", input.name);
  add("upstream.baseUrl", input.baseUrl);
  add("upstream.auth", input.auth);

  const ids = new Set<string>();
  const names = new Set<string>();
  for (const { path, note, members } of groups.values()) {
    const lead = members.find((m) => m.origin !== "example") ?? members[0];
    try {
      const notes: Issue[] = [];
      const warn = (message: string) => notes.push({ path: lead.at, message });
      const text = (kind: "title" | "description") => {
        const member = members.find((m) => m[kind]?.trim());
        if (!member) return undefined;
        if (!looksLikeInstructions(member[kind]!)) return member;
        warn(`The ${kind} was removed because it reads like instructions to an assistant.`);
        return undefined;
      };
      const title = text("title");
      const description = text("description");
      const draft = draftFor(lead, path, { name: title?.title, description: description?.description });
      const base = finish([draft], undefined, [], context);
      if (!base.ok) throw new Unsupported(base.errors[0].message);
      const tool = base.config.tools[0];
      notes.push(...draft.warnings.filter((w) => !/start(s)? disabled/.test(w.message)));

      const parameters = mergeParameters(tool, members, context, warn);
      const claimed = members.flatMap((m) => (m.effect ? [m.effect] : []));
      const effect = [tool.effect, ...claimed].reduce((a, b) => (SEVERITY.indexOf(b) > SEVERITY.indexOf(a) ? b : a));
      const lowered = claimed.some((value) => SEVERITY.indexOf(value) < SEVERITY.indexOf(effect));

      const unique = (value: string, used: Set<string>) => {
        let candidate = value;
        for (let n = 2; used.has(candidate); n++) candidate = `${value.slice(0, 60)}_${n}`;
        return candidate;
      };
      const built: Tool = {
        ...tool,
        id: unique(tool.id, ids),
        name: unique(tool.name, names),
        parameters: parameters.map((p) => p.value),
        effect,
        enabled: false,
      };
      const checked = validateConfig({ version: 1, name: "draft", upstream: { baseUrl, auth: { mode: "none" } }, tools: [built] });
      if (!checked.ok) {
        throw new Unsupported(`${checked.errors[0].path.replace(/^tools\[0\]\.?/, "") || "tool"}: ${checked.errors[0].message}`);
      }

      const at = `tools[${tools.length}]`;
      ids.add(built.id);
      names.add(built.name);
      tools.push(checked.config.tools[0]);
      warnings.push(...notes);

      const operationNotes = [
        note,
        ...members.map((m) => m.note),
        ...(lead.origin === "example" ? ["Known only from a sample request."] : []),
      ].filter(Boolean);
      add(`${at}.path`, {
        origin: lead.origin,
        evidence: members.flatMap((m) => m.evidence),
        review: lead.origin !== "documented" || operationNotes.length > 0,
        note: [...new Set(operationNotes)].join(" ") || undefined,
      });
      for (const [kind, member] of [["title", title], ["description", description]] as const) {
        add(`${at}.${kind}`, member
          ? { origin: member.origin, evidence: member.origin === "agent" ? [] : member.evidence, review: kind === "description" && member.origin === "agent" }
          : { origin: "inferred", evidence: [], review: false, note: "Generated from the method and path." });
      }
      add(`${at}.effect`, {
        origin: claimed.includes(effect) && tool.effect !== effect ? "agent" : "inferred",
        evidence: [],
        review: effect !== "read" || lowered,
        note: lowered
          ? "The agent claimed a weaker effect than the request implies. The stronger one was kept."
          : "Based on the method and wording. Check what the operation really does.",
      });
      if (!parameters.length) {
        const writes = ["POST", "PUT", "PATCH"].includes(built.method);
        add(`${at}.parameters`, {
          origin: "inferred", evidence: [], review: writes,
          note: writes ? "No request body was found. Check whether this operation needs one." : "No parameters were found.",
        });
      }
      parameters.forEach((p, i) => add(`${at}.parameters[${i}]`, p));
    } catch (error) {
      skip(lead.at, error);
    }
  }

  if (!tools.length) {
    return {
      ok: false,
      errors: skipped.length ? skipped : [{ path: "documents", message: "No operations such as GET /bookings were found." }],
      warnings,
    };
  }
  const name = input.name.value === undefined ? "" : cleanText(input.name.value, context).slice(0, 100).trim();
  const config: Config = {
    version: 1,
    name: name || new URL(baseUrl).hostname.slice(0, 100),
    upstream: { baseUrl, auth: input.auth.value },
    tools,
  };
  const validated = validateConfig(config);
  if (!validated.ok) return { ok: false, errors: validated.errors, warnings };
  return {
    ok: true,
    draft: {
      status: "needs_review",
      config: validated.config,
      fields,
      warnings: [...warnings, ...validated.warnings.filter((w) => w.path !== "tools")],
      skipped,
    },
  };
}

function mergeParameters(tool: Tool, members: Candidate[], context: Context, warn: (message: string) => void): BuiltParameter[] {
  const built = new Map<string, BuiltParameter>();
  const evidence = members.flatMap((m) => m.evidence);
  const lead = members.find((m) => m.origin !== "example") ?? members[0];
  // buildDraft found these in the path and query string.
  for (const parameter of tool.parameters) {
    const optional = parameter.in === "query";
    built.set(`${parameter.in}:${parameter.name}`, {
      value: { ...parameter, required: !optional },
      origin: lead.origin, evidence, review: optional,
      ...(optional ? { note: "Seen in the URL only. The type is a guess and it was marked optional." } : {}),
    });
  }
  const placeholders = tool.parameters.filter((p) => p.in === "path").map((p) => p.name);
  const declared = members.flatMap((m) => m.parameters)
    .sort((a, b) => Number(a.origin === "example") - Number(b.origin === "example"));
  const stated = new Set<string>();

  for (const item of declared) {
    const optional = item.required === false || (item.origin === "example" && lead.origin !== "example");
    /** An optional argument can be left out. Without a required one the call would fail. */
    const drop = (reason: string) => {
      if (!optional) throw new Unsupported(reason);
      warn(`An optional parameter was removed. ${reason}`);
    };
    if (!PARAMETER_NAME.test(item.name) || RESERVED.has(item.name) || [...context.secrets].includes(item.name)) {
      drop("A parameter name is not supported.");
      continue;
    }
    if (item.in === "header" || item.in === "cookie") {
      // Credentials belong in upstream.auth, which is reviewed on its own.
      if (!isCredentialName(item.name)) drop("Header and cookie parameters are not supported by the runtime.");
      continue;
    }
    if (isCredentialName(item.name)) {
      drop("A parameter carries a credential. Send credentials in a header through upstream.auth.");
      continue;
    }
    const inPath = placeholders.includes(item.name);
    const location = item.in ?? (inPath ? "path" : tool.method === "GET" || tool.method === "DELETE" ? "query" : "body");
    if (location === "path" && !inPath) {
      if (item.origin !== "example") warn(`The path parameter "${item.name}" does not appear in the path, so it was ignored.`);
      continue;
    }
    const key = `${location}:${item.name}`;
    // The first statement wins, and a sample never overrides one.
    if (stated.has(key) || (item.origin === "example" && built.has(key))) continue;

    const schema = item.schema === undefined ? { type: "string" } : withoutValues(item.schema) as Json;
    if (location !== "body" && !isScalarSchema(schema, location === "query")) {
      drop("The runtime cannot send lists or objects in the path or query string.");
      continue;
    }
    const notes = [
      item.note,
      item.origin === "example" && "Seen in a sample request only. The type is a guess and it was marked optional.",
      item.schema === undefined && "The type was not stated, so it was set to string.",
      item.in === undefined && location !== "path" && `Where it is sent was not stated, so ${location} was assumed.`,
      item.required === undefined && location !== "path" && item.origin !== "example" &&
        "Whether it is required was not stated, so it was marked optional.",
    ].filter(Boolean);
    let description = item.description?.trim() ? cleanText(item.description, context) : "";
    if (description && looksLikeInstructions(description)) {
      warn(`The description of "${item.name}" was removed because it reads like instructions to an assistant.`);
      description = "";
    }
    stated.add(key);
    built.set(key, {
      value: {
        name: item.name, in: location, schema,
        required: location === "path" || (item.origin !== "example" && item.required === true),
        ...(description ? { description } : {}),
      },
      origin: item.origin,
      evidence: item.evidence,
      review: notes.length > 0 || item.origin === "agent",
      ...(notes.length ? { note: notes.join(" ") } : {}),
    });
  }
  return [...built.values()];
}

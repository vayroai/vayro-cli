import { canonicalJson } from "../canonical";
import type { Tool } from "../types";
import { ACTION_LIMITS, type Problem } from "./types";

type Json = Record<string, unknown>;
export type CheckedArguments =
  | { ok: true; value: Json; hiddenCharacters: string[] }
  | { ok: false; problems: Problem[] };

const MAX_STEPS = 100_000;
const MAX_PATTERN_COST = 50_000_000;
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const names = (value: unknown): string[] => Array.isArray(value) ? value as string[] : [];
const pointer = (parent: string, key: string | number) => `${parent}/${JSON.stringify(key)}`;

/** Stops the check. The path never contains a name the caller made up. */
class Refused extends Error {
  constructor(readonly path: string, message: string) {
    super(message);
  }
}

/** A plain copy, so that what was checked cannot change afterwards. Throws if it is not plain, bounded JSON. */
function copyJson(input: unknown): unknown {
  let nodes = 0;
  let characters = 0;
  const refuse = (message: string): never => { throw new Refused("arguments", message); };
  const text = (value: string) => {
    characters += value.length;
    if (characters > ACTION_LIMITS.argumentCharacters) refuse("Are too large.");
    if (!value.isWellFormed()) refuse("Contain text that is not valid Unicode.");
    return value;
  };
  const copy = (value: unknown, depth: number): unknown => {
    if (++nodes > ACTION_LIMITS.argumentNodes) refuse("Are too large.");
    if (depth > ACTION_LIMITS.argumentDepth) refuse("Are nested too deeply.");
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") return text(value);
    if (typeof value === "number") {
      // A larger integer may already have been rounded before the human saw it.
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
        refuse("Contain a number that cannot be represented exactly.");
      }
      return value === 0 ? 0 : value;
    }
    if (Array.isArray(value)) return Array.from(value, (item) => copy(item, depth + 1));
    if (!isObject(value)) return refuse("Must be plain JSON.");
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) refuse("Must be plain JSON.");
    const out: Json = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === "__proto__") refuse("Contain a name that is not allowed.");
      out[text(key)] = copy(child, depth + 1);
    }
    return out;
  };
  return copy(input, 0);
}

/** Text that is equal for equal arguments, whatever a tool declares. Null if they are not plain JSON. */
export function argumentsText(input: unknown): string | null {
  try {
    return canonicalJson(copyJson(input));
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }
}

/** 0.3 / 0.1 is not exactly 3, so a fraction may be off by a few units in the last place. */
function isMultiple(value: number, of: number): boolean {
  if (Number.isInteger(value) && Number.isInteger(of)) return value % of === 0;
  const ratio = value / of;
  return Math.abs(ratio - Math.round(ratio)) <= 4 * Number.EPSILON * Math.max(1, Math.abs(ratio));
}

/**
 * An upper bound on backtracking steps for one match, or Infinity for syntax
 * that is not modelled. The owner writes patterns, but the caller picks the
 * text, so an expensive pattern must not run.
 */
export function patternCost(pattern: string, length: number): number {
  let choices = 1;
  let size = 1;
  let previous: "none" | "atom" | "group" = "none";
  for (let i = 0; i < pattern.length;) {
    const rest = pattern.slice(i);
    // Backreferences, and \p, which means a literal "p" without the u flag.
    if (/^\\(?:[1-9]|k|p)/i.test(rest)) return Infinity;
    const quantifier = /^(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})\??/.exec(rest);
    if (quantifier && previous !== "none") {
      const [all, symbol, low, comma, high] = quantifier;
      const min = symbol ? (symbol === "+" ? 1 : 0) : Number(low);
      const max = symbol ? (symbol === "?" ? 1 : length) : !comma ? min : high ? Number(high) : length;
      if (previous === "group" && max > 1) return Infinity;
      choices *= Math.max(1, Math.min(max, length) - min + 1);
      size += min;
      previous = "none";
      i += all.length;
      continue;
    }
    const atom = /^(?:\\[^]|\[(?:\\[^]|[^\]\\])*\]|\((?!\?)|\(\?:|[^])/.exec(rest)![0];
    if (atom === "(" && rest.startsWith("(?")) return Infinity; // Lookaround and named groups.
    if (atom === "|") choices *= 2;
    previous = atom === ")" ? "group" : ["(", "(?:", "|", "^", "$"].includes(atom) ? "none" : "atom";
    size++;
    i += atom.length;
  }
  const anchored = pattern.startsWith("^") && !pattern.includes("|");
  return choices * size * (anchored ? 1 : length + 1);
}

type Result = { problems: Problem[]; declared: Set<string> };

/**
 * JSON Schema validation for the keywords a config may use. It also collects
 * every location that the schema names, so that anything else can be refused.
 * `format` and other annotations are not enforced: the approver sees the value.
 */
class Checker {
  private steps = 0;
  private cost = 0;

  private matches(pattern: string, value: string, at: string): boolean {
    this.cost += patternCost(pattern, value.length);
    if (this.cost > MAX_PATTERN_COST) throw new Refused(at, "Has a pattern that is too complex to check safely.");
    let expression: RegExp;
    try {
      expression = new RegExp(pattern);
    } catch {
      throw new Refused(at, "Has a pattern that is not valid.");
    }
    return expression.test(value);
  }

  private declareAll(value: unknown, where: string, declared: Set<string>): void {
    if (++this.steps > MAX_STEPS) throw new Refused("arguments", "Are too complex to check.");
    declared.add(where);
    if (typeof value !== "object" || value === null) return;
    for (const [key, child] of Object.entries(value)) {
      this.declareAll(child, pointer(where, Array.isArray(value) ? Number(key) : key), declared);
    }
  }

  check(value: unknown, schema: unknown, at: string, where = ""): Result {
    if (++this.steps > MAX_STEPS) throw new Refused("arguments", "Are too complex to check.");
    const problems: Problem[] = [];
    const declared = new Set([where]);
    const fail = (message: string, path = at) => { problems.push({ path, message }); };
    const include = (result: Result) => {
      problems.push(...result.problems);
      result.declared.forEach((item) => declared.add(item));
    };
    if (schema === true) {
      // The owner explicitly allowed anything here.
      this.declareAll(value, where, declared);
      return { problems, declared };
    }
    if (!isObject(schema)) return { problems: [{ path: at, message: "Is not allowed." }], declared };
    const has = (key: string) => Object.hasOwn(schema, key);
    const count = (key: string) => has(key) ? schema[key] as number : undefined;
    const limit = (size: number, min: string, max: string, unit: string) => {
      if (size < (count(min) ?? 0)) fail(`Must have at least ${count(min)} ${unit}.`);
      if (size > (count(max) ?? Infinity)) fail(`Must have at most ${count(max)} ${unit}.`);
    };

    if (has("type")) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
      if (!types.includes(actual) && !(types.includes("integer") && Number.isInteger(value))) {
        fail(`Must be ${types.join(" or ")}.`);
        return { problems, declared };
      }
    }
    if (has("enum") || has("const")) {
      const allowed = [...(has("enum") ? [schema.enum as unknown[]] : []), ...(has("const") ? [[schema.const]] : [])];
      const text = canonicalJson(value);
      if (allowed.every((list) => list.some((item) => canonicalJson(item) === text))) {
        this.declareAll(value, where, declared);
      } else fail("Must be one of the listed values.");
    }

    if (typeof value === "string") {
      limit([...value].length, "minLength", "maxLength", "characters");
      if (has("pattern") && !problems.length && !this.matches(schema.pattern as string, value, at)) {
        fail("Does not match the required pattern.");
      }
    } else if (typeof value === "number") {
      if (value < (count("minimum") ?? -Infinity)) fail(`Must be at least ${count("minimum")}.`);
      if (value > (count("maximum") ?? Infinity)) fail(`Must be at most ${count("maximum")}.`);
      if (value <= (count("exclusiveMinimum") ?? -Infinity)) fail(`Must be more than ${count("exclusiveMinimum")}.`);
      if (value >= (count("exclusiveMaximum") ?? Infinity)) fail(`Must be less than ${count("exclusiveMaximum")}.`);
      if (has("multipleOf") && !isMultiple(value, schema.multipleOf as number)) {
        fail(`Must be a multiple of ${schema.multipleOf}.`);
      }
    } else if (Array.isArray(value)) {
      this.array(value, schema, at, where, include, fail, limit);
    } else if (isObject(value)) {
      this.object(value, schema, at, where, include, fail, limit);
    }

    for (const part of names(schema.allOf)) include(this.check(value, part, at, where));
    for (const key of ["anyOf", "oneOf"]) {
      if (!has(key)) continue;
      const passed = names(schema[key]).map((part) => this.check(value, part, at, where)).filter((r) => !r.problems.length);
      if (!passed.length) fail("Does not match any of the allowed forms.");
      else if (key === "oneOf" && passed.length > 1) fail("Matches more than one form. Exactly one must match.");
      else passed.forEach(include);
    }
    if (has("not") && !this.check(value, schema.not, at, where).problems.length) fail("Matches a form that is not allowed.");
    if (has("if")) {
      const condition = this.check(value, schema.if, at, where);
      if (!condition.problems.length) include(condition);
      const branch = condition.problems.length ? "else" : "then";
      if (has(branch)) include(this.check(value, schema[branch], at, where));
    }
    return { problems, declared };
  }

  private array(
    value: unknown[], schema: Json, at: string, where: string, include: (r: Result) => void,
    fail: (message: string, path?: string) => void, limit: (n: number, min: string, max: string, unit: string) => void,
  ): void {
    limit(value.length, "minItems", "maxItems", "items");
    if (schema.uniqueItems === true && new Set(value.map(canonicalJson)).size !== value.length) fail("Must not repeat an item.");
    const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
    value.forEach((item, i) => {
      const child = i < prefix.length ? prefix[i] : schema.items;
      if (child !== undefined) include(this.check(item, child, `${at}[${i}]`, pointer(where, i)));
    });
    if (Object.hasOwn(schema, "contains") &&
        !value.some((item, i) => !this.check(item, schema.contains, at, pointer(where, i)).problems.length)) {
      fail("Does not contain a required item.");
    }
  }

  private object(
    value: Json, schema: Json, at: string, where: string, include: (r: Result) => void,
    fail: (message: string, path?: string) => void, limit: (n: number, min: string, max: string, unit: string) => void,
  ): void {
    const keys = Object.keys(value);
    limit(keys.length, "minProperties", "maxProperties", "fields");
    for (const name of names(schema.required)) {
      if (!Object.hasOwn(value, name)) fail("Is required.", `${at}.${name}`);
    }
    const properties = isObject(schema.properties) ? schema.properties : {};
    const patterns = Object.entries(isObject(schema.patternProperties) ? schema.patternProperties : {});
    for (const key of keys) {
      const child = pointer(where, key);
      let known = false;
      if (Object.hasOwn(properties, key)) {
        known = true;
        include(this.check(value[key], properties[key], `${at}.${key}`, child));
      }
      for (const [pattern, rule] of patterns) {
        if (!this.matches(pattern, key, at)) continue;
        known = true;
        include(this.check(value[key], rule, `${at}[*]`, child));
      }
      if (!known && Object.hasOwn(schema, "additionalProperties")) {
        if (schema.additionalProperties === false) fail("Contains an undeclared input.");
        else include(this.check(value[key], schema.additionalProperties, `${at}[*]`, child));
      }
      if (Object.hasOwn(schema, "propertyNames") && this.check(key, schema.propertyNames, at).problems.length) {
        fail("Contains a field name that is not allowed.");
      }
    }
    for (const [key, rule] of Object.entries(isObject(schema.dependentSchemas) ? schema.dependentSchemas : {})) {
      if (Object.hasOwn(value, key)) include(this.check(value, rule, at, where));
    }
  }
}

/** Walks declared parents only, so the reported path holds no caller-made names. */
function findUndeclared(value: unknown, declared: Set<string>, at: string, where: string, out: Problem[]): void {
  if (typeof value !== "object" || value === null) return;
  const list = Array.isArray(value);
  let reported = false;
  Object.entries(value).forEach(([key, child], i) => {
    const next = pointer(where, list ? i : key);
    if (declared.has(next)) findUndeclared(child, declared, list ? `${at}[${i}]` : `${at}[*]`, next, out);
    else if (!reported) {
      reported = true;
      out.push({ path: at, message: "Contains an undeclared input." });
    }
  });
}

function findHidden(value: unknown, at: string, out: string[]): void {
  if (typeof value === "string") {
    if (HIDDEN.test(value)) out.push(at);
  } else if (Array.isArray(value)) value.forEach((item, i) => findHidden(item, `${at}[${i}]`, out));
  else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      // Escaped, so that a hidden character in the name shows up too.
      const name = /^[\w$-]+$/.test(key) ? `.${key}`
        : `[${JSON.stringify(key).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}]`;
      if (HIDDEN.test(key)) out.push(`${at}${name}`);
      findHidden(child, `${at}${name}`, out);
    }
  }
}

/**
 * Checks a call against the tool's declared parameters: path and query values
 * at the top level, body fields under `body`, as the Worker expects them.
 * Nothing is dropped, coerced or filled in. Fields the schema does not name are
 * refused, including inside objects, unless it sets `additionalProperties`.
 */
export function checkArguments(tool: Tool, input: unknown): CheckedArguments {
  const body = tool.parameters.filter((p) => p.in === "body");
  const flat = tool.parameters.filter((p) => p.in !== "body");
  const group = (list: typeof body, extra: [string, unknown][] = [], required: string[] = []) => ({
    type: "object",
    properties: Object.fromEntries([...list.map((p) => [p.name, p.schema] as [string, unknown]), ...extra]),
    required: [...list.filter((p) => p.required).map((p) => p.name), ...required],
    additionalProperties: false,
  });
  const schema = body.length
    ? group(flat, [["body", group(body)]], body.some((p) => p.required) ? ["body"] : [])
    : group(flat);
  try {
    const value = copyJson(input);
    const { problems, declared } = new Checker().check(value, schema, "arguments");
    if (!problems.length) findUndeclared(value, declared, "arguments", "", problems);
    if (!problems.length) {
      for (const p of flat) {
        // These would change which resource the path names.
        if (p.in === "path" && ["", ".", ".."].includes(String((value as Json)[p.name]))) {
          problems.push({ path: `arguments.${p.name}`, message: "Is not a usable path value." });
        }
      }
    }
    if (problems.length) return { ok: false, problems: problems.slice(0, ACTION_LIMITS.problems) };
    const hiddenCharacters: string[] = [];
    findHidden(value, "arguments", hiddenCharacters);
    return { ok: true, value: value as Json, hiddenCharacters };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, problems: [{ path: error.path, message: error.message }] };
    throw error;
  }
}

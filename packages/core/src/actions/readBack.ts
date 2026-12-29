import { canonicalJson } from "../canonical";
import type { Config, Tool } from "../types";
import { checkArguments } from "./arguments";
import {
  ACTION_LIMITS, type JsonPath, type Problem, type ReadBack, type ReadBackPlan, type UpstreamReply,
  type ValueSource, type Verification,
} from "./types";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const hasOnly = (value: Record<string, unknown>, ...keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isPath = (value: unknown): value is JsonPath =>
  Array.isArray(value) && value.length > 0 && value.length <= ACTION_LIMITS.argumentDepth &&
  value.every((part) => typeof part === "string" || (Number.isSafeInteger(part) && part >= 0));
const isSource = (value: unknown): value is ValueSource => {
  if (!isObject(value)) return false;
  if (value.from === "constant") {
    return hasOnly(value, "from", "value") &&
      (value.value === null || ["string", "boolean"].includes(typeof value.value) || Number.isFinite(value.value));
  }
  return (value.from === "argument" || value.from === "result") && hasOnly(value, "from", "path") && isPath(value.path);
};

/** Strict, because an ignored field could hide a check the owner thinks is running. */
export function readBackProblems(config: Config, write: Tool, readBack: unknown): Problem[] {
  const problem = (path: string, message: string): Problem[] => [{ path: `readBack.${path}`, message }];
  if (!isObject(readBack) || !hasOnly(readBack, "toolId", "arguments", "expect")) {
    return [{ path: "readBack", message: "Must have exactly toolId, arguments and expect." }];
  }
  const read = config.tools.find((tool) => tool.id === readBack.toolId);
  if (!read || !read.enabled || read.effect !== "read" || read.method !== "GET" || read.id === write.id) {
    return problem("toolId", "Must be an enabled GET tool that only reads.");
  }
  const args = readBack.arguments;
  if (!isObject(args)) return problem("arguments", "Must be an object.");
  if (Object.keys(args).some((name) => !read.parameters.some((p) => p.name === name)) ||
      read.parameters.some((p) => p.required && !Object.hasOwn(args, p.name))) {
    return problem("arguments", "Must name every required parameter of the read tool and nothing it does not declare.");
  }
  if (!Object.values(args).every(isSource)) return problem("arguments", "Has a value source that is not valid.");
  const expect = readBack.expect;
  if (isObject(expect) && expect.kind === "absent" && hasOnly(expect, "kind")) return [];
  if (!isObject(expect) || expect.kind !== "fields" || !hasOnly(expect, "kind", "fields") || !Array.isArray(expect.fields) ||
      expect.fields.length < 1 || expect.fields.length > ACTION_LIMITS.expectedFields ||
      !expect.fields.every((f) => isObject(f) && hasOnly(f, "path", "equals") && isPath(f.path) && isSource(f.equals))) {
    return problem("expect", `Must be absent, or between 1 and ${ACTION_LIMITS.expectedFields} fields to compare.`);
  }
  return [];
}

function lookup(value: unknown, path: JsonPath): { value: unknown } | null {
  let current = value;
  for (const part of path) {
    if (typeof current !== "object" || current === null || Array.isArray(current) !== (typeof part === "number") ||
        !Object.hasOwn(current, part)) return null;
    current = (current as Record<string | number, unknown>)[part];
  }
  return current === undefined ? null : { value: current };
}

/** Null when a value is missing or the read tool would not accept it. Never guesses. */
export function planReadBack(readBack: ReadBack, read: Tool, args: unknown, result: unknown): ReadBackPlan | null {
  const resolve = (source: ValueSource) => source.from === "constant"
    ? { value: source.value } : lookup(source.from === "argument" ? args : result, source.path);
  const values: [string, unknown][] = [];
  for (const [name, source] of Object.entries(readBack.arguments)) {
    const found = resolve(source);
    if (!found) return null;
    values.push([name, found.value]);
  }
  const checked = checkArguments(read, Object.fromEntries(values));
  if (!checked.ok) return null;
  if (readBack.expect.kind === "absent") {
    return { toolId: read.id, arguments: checked.value, expect: { kind: "absent" } };
  }
  const fields = [];
  for (const field of readBack.expect.fields) {
    const found = resolve(field.equals);
    if (!found) return null;
    fields.push({ path: [...field.path], equals: found.value });
  }
  return { toolId: read.id, arguments: checked.value, expect: { kind: "fields", fields } };
}

/** Only a clear answer counts. A 403 or a 500 says nothing about the write. */
export function compareReadBack(plan: ReadBackPlan, reply: UpstreamReply): Verification {
  if (!reply.sent) return "unavailable";
  const missing = reply.status === 404 || reply.status === 410;
  if (plan.expect.kind === "absent") {
    return missing ? "matched" : reply.status === 200 ? "mismatched" : "unavailable";
  }
  if (missing) return "mismatched";
  if (reply.status !== 200 || typeof reply.body !== "object" || reply.body === null) return "unavailable";
  return plan.expect.fields.every(({ path, equals }) => {
    const found = lookup(reply.body, path);
    return found !== null && canonicalJson(found.value) === canonicalJson(equals);
  }) ? "matched" : "mismatched";
}

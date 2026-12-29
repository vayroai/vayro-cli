import { GRAPHQL_LIMITS } from "../importers/assisted/graphql";
import type { TypeRef, Value } from "../importers/assisted/graphqlSyntax";
import { ADAPTER_LIMITS } from "./types";

export type JsonSchema = Record<string, unknown>;
// Read GRAPHQL_LIMITS inside functions only. The importer, the validator and this
// file import each other, so it may not be set yet while this file loads.
const INT32 = 2_147_483_647;
const MAX_SCHEMA_DEPTH = 40;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function onlyKeys(schema: JsonSchema, ...allowed: string[]): boolean {
  return Object.keys(schema).every((key) => allowed.includes(key));
}
const isCount = (value: unknown, max: number) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= max;

/**
 * Whether a schema uses only the forms the planner writes, with every limit
 * present. Anything else could be a constraint that `checkValue` would ignore.
 */
export function isBoundedSchema(schema: unknown, depth = 0): schema is JsonSchema {
  if (!isObject(schema) || depth > MAX_SCHEMA_DEPTH) return false;
  // Only a variable itself carries a description.
  const extra = depth === 1 && typeof schema.description === "string" ? ["description"] : [];
  switch (schema.type) {
    case "boolean":
      return onlyKeys(schema, "type", ...extra);
    case "string":
      return Object.hasOwn(schema, "enum")
        ? onlyKeys(schema, "type", "enum", ...extra) && Array.isArray(schema.enum) && schema.enum.length > 0 &&
          schema.enum.every((value) => typeof value === "string")
        : onlyKeys(schema, "type", "maxLength", ...extra) && isCount(schema.maxLength, GRAPHQL_LIMITS.maxStringLength);
    case "integer":
    case "number": {
      const { minimum, maximum } = schema;
      const whole = schema.type === "integer";
      const hard = whole ? INT32 : Number.MAX_SAFE_INTEGER;
      const valid = (n: unknown): n is number =>
        typeof n === "number" && (whole ? Number.isInteger(n) : Number.isFinite(n)) && Math.abs(n) <= hard;
      return onlyKeys(schema, "type", "minimum", "maximum", ...extra) && valid(minimum) && valid(maximum) && minimum <= maximum;
    }
    case "array":
      return onlyKeys(schema, "type", "items", "maxItems", ...extra) && isCount(schema.maxItems, GRAPHQL_LIMITS.maxItems) &&
        // Depth 2 or more, so that a description is not accepted here.
        isBoundedSchema(schema.items, Math.max(depth, 1) + 1);
    case "object": {
      const { properties, required = [] } = schema;
      const oneOf = Object.hasOwn(schema, "minProperties") || Object.hasOwn(schema, "maxProperties");
      return onlyKeys(schema, "type", "properties", "required", "additionalProperties", "minProperties", "maxProperties", ...extra) &&
        schema.additionalProperties === false && isObject(properties) &&
        (!oneOf || (schema.minProperties === 1 && schema.maxProperties === 1)) &&
        Array.isArray(required) && new Set(required).size === required.length &&
        required.every((name) => typeof name === "string" && Object.hasOwn(properties, name)) &&
        Object.values(properties).every((child) => isBoundedSchema(child, depth + 1));
    }
    default:
      return false;
  }
}

/** Whether a variable's schema agrees with the type written in the query. */
export function matchesType(schema: JsonSchema, type: TypeRef): boolean {
  if (type.kind === "nonNull") return matchesType(schema, type.of);
  if (type.kind === "list") return schema.type === "array" && matchesType(schema.items as JsonSchema, type.of);
  const builtIn = new Map([["Int", "integer"], ["Float", "number"], ["String", "string"], ["ID", "string"], ["Boolean", "boolean"]]);
  const expected = builtIn.get(type.name);
  // Enums, inputs and custom scalars cannot be told apart without the schema.
  return expected ? schema.type === expected && !Object.hasOwn(schema, "enum") : schema.type !== "array";
}

/** A default as the JSON a caller would send. `undefined` where null is not representable. */
export function defaultToJson(value: Value, schema: JsonSchema): unknown {
  if (schema.type === "array") {
    // GraphQL turns a single value into a list of one.
    return (value.kind === "list" ? value.values : [value]).map((item) => defaultToJson(item, schema.items as JsonSchema));
  }
  switch (value.kind) {
    case "int":
    case "float":
      return schema.type === "string" ? value.value : Number(value.value);
    case "string":
    case "enum":
    case "boolean":
      return value.value;
    case "object": {
      const properties = isObject(schema.properties) ? schema.properties : {};
      return Object.fromEntries(value.fields.map((field) => [
        field.name, Object.hasOwn(properties, field.name) ? defaultToJson(field.value, properties[field.name] as JsonSchema) : undefined,
      ]));
    }
    default:
      return undefined;
  }
}

/** Raised with a path built from reviewed names only, never from caller input. */
export class InvalidVariable extends Error {
  constructor(readonly path: string, message: string) {
    super(message);
  }
}

/** Checks a value against a bounded schema and returns a fresh copy of it. */
export function checkValue(value: unknown, schema: JsonSchema, path = "variables", budget = { nodes: 0 }): unknown {
  const fail = (message: string): never => { throw new InvalidVariable(path, message); };
  if (++budget.nodes > ADAPTER_LIMITS.variableNodes) fail("Has too many values.");
  switch (schema.type) {
    case "boolean":
      return typeof value === "boolean" ? value : fail("Must be true or false.");
    case "string": {
      if (typeof value !== "string") return fail("Must be text.");
      if (Array.isArray(schema.enum)) return schema.enum.includes(value) ? value : fail("Must be one of the listed values.");
      return value.length <= (schema.maxLength as number) ? value : fail(`Must be at most ${schema.maxLength} characters.`);
    }
    case "integer":
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return fail("Must be a number.");
      if (schema.type === "integer" && !Number.isInteger(value)) fail("Must be a whole number.");
      return value >= (schema.minimum as number) && value <= (schema.maximum as number)
        ? value : fail(`Must be from ${schema.minimum} to ${schema.maximum}.`);
    case "array":
      if (!Array.isArray(value)) return fail("Must be a list.");
      if (value.length > (schema.maxItems as number)) fail(`Must have at most ${schema.maxItems} items.`);
      return Array.from(value, (item, i) => checkValue(item, schema.items as JsonSchema, `${path}[${i}]`, budget));
    default: {
      if (!isObject(value)) return fail("Must be an object.");
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== null && prototype !== Object.prototype) fail("Must be a plain object.");
      const properties = schema.properties as Record<string, JsonSchema>;
      const entries = Object.entries(value);
      if (entries.some(([name]) => !Object.hasOwn(properties, name))) fail("Contains an unknown field.");
      if (schema.maxProperties === 1 && entries.length !== 1) fail("Must have exactly one field.");
      for (const name of (schema.required ?? []) as string[]) {
        if (!Object.hasOwn(value, name)) throw new InvalidVariable(`${path}.${name}`, "Is required.");
      }
      return Object.fromEntries(entries.map(([name, child]) => [name, checkValue(child, properties[name], `${path}.${name}`, budget)]));
    }
  }
}

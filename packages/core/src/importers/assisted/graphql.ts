import type { Issue } from "../../types";
import { publicUrlProblem } from "../../validate";
import { isCredentialName, looksSecret, newContext, Unsupported, type Context } from "../request";
import { getType, namedType, readIntrospection, readSdl, type GraphqlSchema, type InputValue, type TypeDefinition } from "./graphqlSchema";
import { parseQuery, printQuery, printType, printValue, type Argument, type Directive, type Selection, type TypeRef, type Value } from "./graphqlSyntax";
import { cleanText, looksLikeInstructions, reviewDigest } from "./source";

type JsonSchema = Record<string, unknown>;
export type VariableBounds = {
  minimum?: number; maximum?: number; maxLength?: number; maxItems?: number; description?: string;
};
export type ScalarMapping = { type: "string" | "integer" | "number" | "boolean"; maxLength?: number };
export type GraphqlInput = {
  schema: { format: "sdl"; text: string } | { format: "introspection"; data: unknown };
  /** Recorded for review. It is never contacted. */
  endpoint?: string;
  /** How to represent the schema's custom scalars, such as DateTime. */
  scalars?: Record<string, ScalarMapping>;
  operations: {
    /** One named query, plus any fragments it uses. */
    document: string;
    name?: string;
    title?: string;
    description?: string;
    variables?: Record<string, VariableBounds>;
  }[];
};
export type GraphqlPlan = {
  kind: "graphql_query_plan";
  status: "needs_review" | "reviewed";
  /** Vayro config v1 cannot run this. A reviewed plan is still not a tool. */
  execution: { available: false; requires: "graphql_adapter"; reasons: string[] };
  id: string;
  name: string;
  title: string;
  description: string;
  effect: "read";
  enabled: false;
  operationName: string;
  /** The complete fixed text. Callers supply variables only. */
  query: string;
  variablesSchema: JsonSchema;
  limits: { depth: number; fields: number };
  /** Everything a person has to confirm. */
  review: string[];
};
export type GraphqlDraft = { endpoint?: string; plans: GraphqlPlan[]; skipped: Issue[] };
export type GraphqlResult = { ok: true; draft: GraphqlDraft } | { ok: false; errors: Issue[] };
export type GraphqlReview = { digest: string; plans: Record<string, { accept: boolean; confirmed?: string[] }> };

export const GRAPHQL_LIMITS = {
  operations: 100, documentCharacters: 50_000, depth: 10, fields: 200,
  stringLength: 1_000, maxStringLength: 10_000, items: 50, maxItems: 200, page: 100, maxPage: 1_000, inputDepth: 5,
} as const;
const L = GRAPHQL_LIMITS;
const INT32 = 2_147_483_647;

const ADAPTER_REASONS = [
  "Config v1 allows one tool per method and path, but every GraphQL query is sent to the same endpoint.",
  "Config v1 has no place for fixed query text. Exposing it as an argument would allow any query to be run.",
  "The runtime does not validate variables against these limits or treat a GraphQL errors response as a failure.",
];
const SIZE_ARGUMENT = /^(?:first|last|limit|take|count|size|page_?size|per_?page|max_?results)$/i;
const CHANGES_DATA = /^(?:create|update|delete|remove|set|add|send|cancel|reset|revoke|execute|run|trigger|generate)(?=[A-Z_]|$)/;

/** Identifiers help the reviewer, but one may be a pasted credential. */
const show = (name: string) => (looksSecret(name) ? "[redacted]" : name.slice(0, 80));
const refuse = (message: string): never => { throw new Unsupported(message); };

type Usage = { type: TypeRef; hasDefault: boolean; size: boolean };
type Scope = Map<string, { signature: string; children: Scope }>;

class Planner {
  readonly review = new Set<string>();
  readonly usages = new Map<string, Usage[]>();
  readonly usedFragments = new Set<string>();
  fields = 0;
  depth = 0;
  private visits = 0;

  constructor(
    private readonly schema: GraphqlSchema,
    private readonly fragments: ReturnType<typeof parseQuery>["fragments"],
    private readonly scalars: Map<string, ScalarMapping>,
  ) {}

  private use(name: string, usage: Usage) {
    this.usages.set(name, [...(this.usages.get(name) ?? []), usage]);
  }

  /** Checks a value written in the query against the type at that position. */
  value(value: Value, type: TypeRef, hasDefault = false, size = false): void {
    if (value.kind === "variable") return this.use(value.value, { type, hasDefault, size });
    if (value.kind === "null") return type.kind === "nonNull" ? refuse("A required value is null.") : undefined;
    if (type.kind === "nonNull") return this.value(value, type.of, hasDefault, size);
    if (type.kind === "list") {
      if (value.kind !== "list") return this.value(value, type.of);
      return value.values.forEach((item) => this.value(item, type.of));
    }
    const definition = getType(this.schema, type.name);
    const wrong = () => refuse(`A value does not match the type ${show(type.name)}.`);
    if (value.kind === "string" && looksSecret(value.value)) refuse("The query contains a credential. Send it in a header instead.");
    if (definition.kind === "input") {
      if (value.kind !== "object") return wrong();
      this.arguments(value.fields, definition.inputs, `input ${show(type.name)}`);
      if (definition.oneOf && (value.fields.length !== 1 || value.fields[0].value.kind === "null")) refuse(`Input ${show(type.name)} takes exactly one field.`);
      return;
    }
    if (definition.kind === "enum") {
      if (value.kind !== "enum" || !definition.values.includes(value.value)) wrong();
      return;
    }
    if (definition.kind !== "scalar") return wrong();
    const allowed: Record<string, Value["kind"][]> = {
      Int: ["int"], Float: ["int", "float"], String: ["string"], Boolean: ["boolean"], ID: ["string", "int"],
    };
    const kinds = Object.hasOwn(allowed, type.name) ? allowed[type.name] : undefined;
    if (kinds ? !kinds.includes(value.kind) : ["list", "object", "enum"].includes(value.kind)) wrong();
    if (type.name === "Int" && value.kind === "int" && Math.abs(Number(value.value)) > INT32) wrong();
    if (size && value.kind === "int" && Number(value.value) > L.page) {
      this.review.add(`The query always asks for ${value.value} items at a time. Check that the result is small enough.`);
    }
  }

  private arguments(args: Argument[], defined: Map<string, InputValue>, owner: string) {
    const seen = new Set<string>();
    for (const { name, value } of args) {
      const target = defined.get(name);
      if (!target) return refuse(`${owner} has no argument or field ${show(name)}.`);
      if (seen.has(name)) refuse(`${owner} is given ${show(name)} twice.`);
      seen.add(name);
      if (isCredentialName(name)) refuse(`${owner} takes a credential in ${show(name)}. Credentials must be sent in a header.`);
      this.value(value, target.type, target.hasDefault, SIZE_ARGUMENT.test(name));
    }
    for (const [name, target] of defined) {
      if (target.type.kind === "nonNull" && !target.hasDefault && !seen.has(name)) refuse(`${owner} needs ${show(name)}.`);
    }
  }

  private directives(directives: Directive[]) {
    const condition: InputValue = { type: { kind: "nonNull", of: { kind: "named", name: "Boolean" } }, hasDefault: false };
    for (const { name, args } of directives) {
      if (name !== "include" && name !== "skip") refuse("Only the @include and @skip directives are supported.");
      this.arguments(args, new Map([["if", condition]]), `@${name}`);
    }
  }

  selections(selections: Selection[], parentName: string, depth: number, scope: Scope, sized: boolean, active: string[]) {
    if (depth > L.depth) refuse(`The query is nested more than ${L.depth} levels deep.`);
    const parent = getType(this.schema, parentName);
    for (const selection of selections) {
      if (++this.visits > L.fields * 5) refuse(`The query selects more than ${L.fields} fields.`);
      this.directives(selection.directives);
      if (selection.kind !== "field") {
        let on = selection.kind === "inline" ? selection.on : undefined;
        let children = selection.kind === "inline" ? selection.selections : [];
        let nextActive = active;
        if (selection.kind === "spread") {
          const fragment = this.fragments.get(selection.name) ?? refuse(`The fragment ${show(selection.name)} is not defined.`);
          if (active.includes(selection.name)) refuse("Fragments refer to each other in a loop.");
          if (fragment.directives.length) refuse("Directives on fragments are not supported.");
          this.usedFragments.add(selection.name);
          nextActive = [...active, selection.name];
          on = fragment.on;
          children = fragment.selections;
        }
        const target = on ?? parentName;
        const { kind, possible } = getType(this.schema, target);
        if (!["object", "interface", "union"].includes(kind) || ![...possible].some((name) => parent.possible.has(name))) {
          refuse(`A fragment on ${show(target)} can never match ${show(parentName)}.`);
        }
        this.selections(children, target, depth, scope, sized, nextActive);
        continue;
      }
      this.field(selection, parentName, parent, depth, scope, sized, active);
    }
  }

  private field(
    selection: Extract<Selection, { kind: "field" }>, parentName: string, parent: TypeDefinition,
    depth: number, scope: Scope, sized: boolean, active: string[],
  ) {
    if (++this.fields > L.fields) refuse(`The query selects more than ${L.fields} fields.`);
    this.depth = Math.max(this.depth, depth);
    const { name, args } = selection;
    const label = `${show(parentName)}.${show(name)}`;
    const key = selection.alias ?? name;
    const signature = `${name}(${args.map((a) => `${a.name}:${printValue(a.value)}`).sort().join(",")})`;
    const existing = scope.get(key);
    if (existing && existing.signature !== signature) refuse(`Two different selections would both be returned as ${show(key)}. Add an alias.`);
    const entry = existing ?? { signature, children: new Map() as Scope };
    scope.set(key, entry);
    if (name === "__typename") {
      if (args.length || selection.selections.length) refuse("__typename takes no arguments or fields.");
      return;
    }
    if (name.startsWith("__")) refuse("Queries that read the schema itself are not supported.");
    const field = parent.fields.get(name) ?? refuse(`${show(parentName)} has no field ${show(name)}.`);
    this.arguments(args, field.args, label);

    if (field.deprecated) this.review.add(`${label} is deprecated.`);
    if (isCredentialName(name)) this.review.add(`${label} looks like a credential and would be shown to the assistant.`);
    if (depth === 1 && CHANGES_DATA.test(name)) this.review.add(`${label} sounds like it changes data. Confirm that it only reads.`);
    const isSized = args.some((a) => SIZE_ARGUMENT.test(a.name) && a.value.kind !== "null");
    if (isList(field.type) && !isSized && !sized) this.review.add(`${label} returns a list with no size limit.`);

    const result = namedType(field.type);
    const composite = ["object", "interface", "union"].includes(getType(this.schema, result).kind);
    if (composite !== selection.selections.length > 0) {
      refuse(composite ? `Choose which fields of ${label} to return.` : `${label} has no fields to choose.`);
    }
    // A connection is sized on the parent of its list: bookings(first:) { nodes }.
    if (composite) this.selections(selection.selections, result, depth + 1, entry.children, isSized && !isList(field.type), active);
  }

  /** The JSON Schema for one variable. Every value has an upper bound. */
  variable(type: TypeRef, bounds: VariableBounds, size: boolean, stack: string[] = []): JsonSchema {
    if (type.kind === "nonNull") return this.variable(type.of, bounds, size, stack);
    const { maxItems, ...rest } = bounds;
    if (type.kind === "list") {
      return { type: "array", items: this.variable(type.of, rest, false, stack), maxItems: cap(maxItems, L.items, L.maxItems, "maxItems") };
    }
    const only = (...allowed: (keyof VariableBounds)[]) => {
      if ((["minimum", "maximum", "maxLength", "maxItems"] as const).some((key) => bounds[key] !== undefined && !allowed.includes(key))) {
        refuse(`A limit does not apply to the type ${show(type.name)}.`);
      }
    };
    const { name } = type;
    const definition = getType(this.schema, name);
    if (definition.kind === "enum") {
      only();
      if (!definition.values.length) refuse(`The enum ${show(name)} has no values.`);
      return { type: "string", enum: [...definition.values] };
    }
    if (definition.kind === "input") {
      only();
      return this.inputObject(name, definition, stack);
    }
    if (definition.kind !== "scalar") refuse(`${show(name)} cannot be used as a variable type.`);
    const mapping = this.scalars.get(name);
    const kind = { Int: "integer", Float: "number", String: "string", ID: "string", Boolean: "boolean" }[name] ?? mapping?.type;
    if (!kind) return refuse(`The custom scalar ${show(name)} needs an entry in scalars.`);
    if (kind === "boolean") {
      only();
      return { type: "boolean" };
    }
    if (kind === "string") {
      only("maxLength");
      return { type: "string", maxLength: cap(bounds.maxLength ?? mapping?.maxLength, L.stringLength, L.maxStringLength, "maxLength") };
    }
    only("minimum", "maximum");
    const hard = size ? L.maxPage : kind === "integer" ? INT32 : Number.MAX_SAFE_INTEGER;
    const floor = size ? 1 : -hard;
    const minimum = bounds.minimum ?? floor;
    const maximum = bounds.maximum ?? (size ? L.page : hard);
    const valid = (n: number) => (kind === "integer" ? Number.isInteger(n) : Number.isFinite(n)) && n >= floor && n <= hard;
    if (!valid(minimum) || !valid(maximum) || minimum > maximum) refuse(`minimum and maximum must be in order and between ${floor} and ${hard}.`);
    return { type: kind, minimum, maximum };
  }

  private inputObject(name: string, definition: TypeDefinition, stack: string[]): JsonSchema {
    const next = [...stack, name];
    const properties: [string, JsonSchema][] = [];
    const required: string[] = [];
    for (const [field, value] of definition.inputs) {
      const needed = value.type.kind === "nonNull" && !value.hasDefault;
      const label = `${show(name)}.${show(field)}`;
      const problem = isCredentialName(field) ? "it carries a credential"
        : next.includes(namedType(value.type)) ? "it contains itself"
          : next.length >= L.inputDepth && getType(this.schema, namedType(value.type)).kind === "input" ? "it is nested too deeply" : "";
      if (problem) {
        if (needed) refuse(`${label} is required but not supported because ${problem}.`);
        this.review.add(`${label} was left out because ${problem}.`);
        continue;
      }
      if (++this.visits > L.fields * 5) refuse(`The input ${show(name)} has too many fields.`);
      properties.push([field, this.variable(value.type, {}, SIZE_ARGUMENT.test(field), next)]);
      if (needed) required.push(field);
    }
    if (!properties.length) refuse(`The input ${show(name)} has no supported fields.`);
    return {
      type: "object", properties: Object.fromEntries(properties),
      ...(required.length ? { required } : {}),
      ...(definition.oneOf ? { minProperties: 1, maxProperties: 1 } : {}),
      additionalProperties: false,
    };
  }
}

function isList(type: TypeRef): boolean {
  return type.kind === "list" || (type.kind === "nonNull" && isList(type.of));
}
function cap(value: number | undefined, fallback: number, hard: number, name: string): number {
  if (value === undefined) return fallback;
  return Number.isInteger(value) && value >= 1 && value <= hard ? value : refuse(`${name} must be a whole number from 1 to ${hard}.`);
}

/** Whether a variable of one type may be used where another is expected. */
function compatible(variable: TypeRef, location: TypeRef): boolean {
  if (location.kind === "nonNull") return variable.kind === "nonNull" && compatible(variable.of, location.of);
  if (variable.kind === "nonNull") return compatible(variable.of, location);
  if (location.kind === "list" || variable.kind === "list") {
    return location.kind === "list" && variable.kind === "list" && compatible(variable.of, location.of);
  }
  return variable.name === location.name;
}

/** Checks a default against the limits, which are tighter than its GraphQL type. */
function withinLimits(value: Value, schema: JsonSchema): boolean {
  if (schema.type === "array") {
    const items = value.kind === "list" ? value.values : [value];
    return items.length <= (schema.maxItems as number) && items.every((item) => withinLimits(item, schema.items as JsonSchema));
  }
  switch (value.kind) {
    case "null": return true;
    case "int": case "float":
      return schema.type === "string" || (Number(value.value) >= (schema.minimum as number) && Number(value.value) <= (schema.maximum as number));
    case "string": return schema.type !== "string" || schema.enum !== undefined || value.value.length <= (schema.maxLength as number);
    case "object": {
      const properties = schema.properties as Record<string, JsonSchema> | undefined;
      return properties !== undefined && value.fields.every((f) => Object.hasOwn(properties, f.name) && withinLimits(f.value, properties[f.name]));
    }
    default: return true;
  }
}

function planOne(input: GraphqlInput["operations"][number], schema: GraphqlSchema, scalars: Map<string, ScalarMapping>, context: Context): GraphqlPlan {
  if (typeof input?.document !== "string" || input.document.length > L.documentCharacters) refuse("Provide the query as text of a reasonable size.");
  const document = parseQuery(input.document);
  const { operation, fragments } = document;
  const operationName = operation.name ?? refuse("Name the query, for example query ListBookings.");
  if (looksSecret(operationName) || operationName.length > 64) refuse("Choose a shorter, descriptive query name.");
  if (operation.directives.length) refuse("Directives on the query itself are not supported.");

  const planner = new Planner(schema, fragments, scalars);
  planner.selections(operation.selections, schema.query, 1, new Map(), false, []);
  if (planner.usedFragments.size !== fragments.size) refuse("The document contains a fragment that the query does not use.");

  const bounds = new Map(Object.entries(input.variables ?? {}));
  const properties: [string, JsonSchema][] = [];
  const required: string[] = [];
  const declared = new Set<string>();
  for (const { name, type, defaultValue } of operation.variables) {
    const label = `$${show(name)}`;
    if (declared.has(name)) refuse(`${label} is declared twice.`);
    declared.add(name);
    if (name === "__proto__") refuse("A variable name is not supported.");
    if (isCredentialName(name) || looksSecret(name)) refuse(`${label} carries a credential. Send credentials in a header.`);
    const usages = planner.usages.get(name) ?? refuse(`${label} is not used.`);
    for (const { type: location, hasDefault } of usages) {
      // A default lets a nullable variable fill a required position.
      const filled = location.kind === "nonNull" && type.kind !== "nonNull" &&
        ((defaultValue !== undefined && defaultValue.kind !== "null") || hasDefault) ? location.of : location;
      if (!compatible(type, filled)) refuse(`${label} is ${printType(type)}, which does not fit where it is used.`);
    }
    const { description, ...limits } = bounds.get(name) ?? {};
    const variable = planner.variable(type, limits, usages.some((u) => u.size));
    if (defaultValue) {
      planner.value(defaultValue, type);
      if (!withinLimits(defaultValue, variable)) refuse(`The default for ${label} is outside its limits.`);
    }
    const text = typeof description === "string" ? cleanText(description, context) : "";
    if (text && looksLikeInstructions(text)) refuse(`The description of ${label} reads like instructions to an assistant.`);
    properties.push([name, { ...variable, ...(text ? { description: text } : {}) }]);
    if (type.kind === "nonNull" && !defaultValue) required.push(name);
  }
  if ([...planner.usages.keys()].some((name) => !declared.has(name))) refuse("The query uses a variable that it does not declare.");
  if ([...bounds.keys()].some((name) => !declared.has(name))) refuse("Limits were given for a variable that the query does not declare.");

  const words = operationName.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const name = input.name ?? words;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || looksSecret(name) || name in Object.prototype) refuse("The tool name must be 1 to 64 letters, digits, _ or -.");
  const text = (value: string | undefined, fallback: string) => {
    const clean = value?.trim() ? cleanText(value, context) : "";
    if (looksLikeInstructions(clean)) refuse("The title or description reads like instructions to an assistant.");
    return clean || fallback;
  };
  const spaced = words.replace(/_+/g, " ").trim() || words;
  return {
    kind: "graphql_query_plan",
    status: "needs_review",
    execution: { available: false, requires: "graphql_adapter", reasons: [...ADAPTER_REASONS] },
    id: `graphql.${operationName}`,
    name,
    title: text(input.title, spaced[0].toUpperCase() + spaced.slice(1)).slice(0, 200),
    description: text(input.description, `Run the reviewed GraphQL query ${operationName}.`),
    effect: "read",
    enabled: false,
    operationName,
    query: printQuery(document),
    variablesSchema: {
      type: "object", properties: Object.fromEntries(properties),
      ...(required.length ? { required } : {}), additionalProperties: false,
    },
    limits: { depth: planner.depth, fields: planner.fields },
    review: ["Confirm the returned fields, the variable limits and that this query only reads data.", ...planner.review],
  };
}

function readScalars(input: GraphqlInput["scalars"], schema: GraphqlSchema): Map<string, ScalarMapping> {
  const out = new Map(Object.entries(input ?? {}));
  for (const [name, mapping] of out) {
    if (schema.types.get(name)?.kind !== "scalar" || ["Int", "Float", "String", "Boolean", "ID"].includes(name)) {
      throw new Unsupported("An entry does not name a custom scalar in the schema.", "scalars");
    }
    if (!["string", "integer", "number", "boolean"].includes(mapping?.type)) {
      throw new Unsupported("A custom scalar must map to string, integer, number or boolean.", "scalars");
    }
  }
  return out;
}

/**
 * Checks selected queries against a supplied schema and describes each one as a
 * fixed query with bounded variables. The result is a plan, not a config: it
 * cannot be deployed until a GraphQL adapter exists. No network access.
 */
export function planGraphql(input: GraphqlInput): GraphqlResult {
  let at = "schema";
  try {
    const schema = input.schema?.format === "sdl" ? readSdl(input.schema.text)
      : input.schema?.format === "introspection" ? readIntrospection(input.schema.data)
        : refuse("The format must be sdl or introspection.");
    at = "scalars";
    const scalars = readScalars(input.scalars, schema);
    at = "endpoint";
    if (input.endpoint !== undefined) {
      const problem = publicUrlProblem(input.endpoint);
      if (problem) refuse(problem);
    }
    at = "operations";
    if (!Array.isArray(input.operations) || !input.operations.length || input.operations.length > L.operations) {
      refuse(`Select between 1 and ${L.operations} queries.`);
    }

    const context = newContext();
    const plans: GraphqlPlan[] = [];
    const skipped: Issue[] = [];
    input.operations.forEach((operation, i) => {
      try {
        const plan = planOne(operation, schema, scalars, context);
        if (plans.some((p) => p.name === plan.name || p.id === plan.id)) refuse("Another query already uses this name.");
        plans.push(plan);
      } catch (error) {
        if (!(error instanceof Unsupported)) throw error;
        skipped.push({ path: `operations[${i}]`, message: error.message });
      }
    });
    if (!plans.length) return { ok: false, errors: skipped };
    return { ok: true, draft: { ...(input.endpoint ? { endpoint: input.endpoint } : {}), plans, skipped } };
  } catch (error) {
    if (error instanceof Unsupported) return { ok: false, errors: [{ path: error.path ?? at, message: error.message }] };
    throw error;
  }
}

/** Records a person's decisions. Accepted plans remain non-executable. */
export async function reviewGraphql(
  draft: GraphqlDraft, review: GraphqlReview,
): Promise<{ ok: true; plans: GraphqlPlan[] } | { ok: false; errors: Issue[] }> {
  if (review.digest !== await reviewDigest(draft)) {
    return { ok: false, errors: [{ path: "digest", message: "The plans changed after they were reviewed. Review them again." }] };
  }
  const errors: Issue[] = [];
  const decisions = new Map(Object.entries(review.plans));
  if ([...decisions.keys()].some((id) => !draft.plans.some((p) => p.id === id))) errors.push({ path: "plans", message: "A decision names an unknown plan." });
  const plans = draft.plans.flatMap((plan, i): GraphqlPlan[] => {
    const decision = decisions.get(plan.id);
    if (typeof decision?.accept !== "boolean") errors.push({ path: `plans[${i}]`, message: "Accept or reject this plan." });
    else if (decision.accept) {
      if (plan.review.every((item) => decision.confirmed?.includes(item))) return [{ ...plan, status: "reviewed" }];
      errors.push({ path: `plans[${i}].review`, message: "Confirm every review item." });
    }
    return [];
  });
  return errors.length ? { ok: false, errors } : { ok: true, plans };
}

import { GRAPHQL_LIMITS, type GraphqlPlan } from "../importers/assisted/graphql";
import { parseQuery, printQuery, type Directive, type QueryDocument, type Selection, type Value } from "../importers/assisted/graphqlSyntax";
import { checkValue, defaultToJson, isBoundedSchema, isObject, matchesType, type JsonSchema } from "./variables";

/** What one selected field may return, taken from the fixed query. */
export type Shape = { typename: boolean; required: boolean; children: Map<string, Shape> | null };
export type VerifiedPlan = { plan: GraphqlPlan; shape: Map<string, Shape> };

export class InconsistentPlan extends Error {}
const refuse = (message: string): never => { throw new InconsistentPlan(message); };

class Walker {
  readonly variables = new Set<string>();
  readonly fragments = new Set<string>();
  fields = 0;
  depth = 0;
  private visits = 0;

  constructor(private readonly document: QueryDocument) {}

  private use(value: Value): void {
    if (value.kind === "variable") this.variables.add(value.value);
    else if (value.kind === "list") value.values.forEach((item) => this.use(item));
    else if (value.kind === "object") value.fields.forEach((field) => this.use(field.value));
  }

  private directives(directives: Directive[]) {
    for (const { name, args } of directives) {
      if (name !== "include" && name !== "skip") refuse("The query uses an unsupported directive.");
      args.forEach((arg) => this.use(arg.value));
    }
  }

  walk(selections: Selection[], depth: number, conditional: boolean, into: Map<string, Shape>, active: string[]) {
    for (const selection of selections) {
      if (++this.visits > GRAPHQL_LIMITS.fields * 5) refuse("The query is larger than the plan allows.");
      this.directives(selection.directives);
      const optional = conditional || selection.directives.length > 0;
      if (selection.kind === "inline") {
        this.walk(selection.selections, depth, optional || selection.on !== undefined, into, active);
      } else if (selection.kind === "spread") {
        const fragment = this.document.fragments.get(selection.name) ?? refuse("The query uses an undefined fragment.");
        if (active.includes(selection.name) || fragment.directives.length) refuse("The query uses an unsupported fragment.");
        this.fragments.add(selection.name);
        // Without the schema, a type condition may or may not match.
        this.walk(fragment.selections, depth, true, into, [...active, selection.name]);
      } else {
        this.fields++;
        this.depth = Math.max(this.depth, depth);
        const typename = selection.name === "__typename";
        if (selection.name.startsWith("__") && !typename) refuse("The query reads the schema itself.");
        selection.args.forEach((arg) => this.use(arg.value));
        const key = selection.alias ?? selection.name;
        const composite = selection.selections.length > 0;
        const shape = into.get(key) ?? { typename, required: false, children: composite ? new Map<string, Shape>() : null };
        if (composite !== (shape.children !== null) || shape.typename !== typename) refuse("Two selections share one name.");
        shape.required ||= !optional;
        into.set(key, shape);
        if (shape.children) this.walk(selection.selections, depth + 1, optional, shape.children, active);
      }
    }
  }
}

/** The parts of a plan that a config stores. The others are fixed or follow from the query. */
export type QueryParts = Pick<GraphqlPlan, "id" | "operationName" | "query" | "variablesSchema">;

/**
 * Checks that the query is one named read and that its variables all have
 * limits. It works without the GraphQL schema, so field and argument types rest
 * on the planner's earlier check and the digest.
 */
export function verifyQuery(plan: QueryParts): { shape: Map<string, Shape>; limits: GraphqlPlan["limits"] } {
  if (typeof plan.query !== "string" || plan.query.length > GRAPHQL_LIMITS.documentCharacters * 2) refuse("The plan has no usable query.");

  let document: QueryDocument;
  try {
    document = parseQuery(plan.query);
  } catch {
    return refuse("The plan must hold exactly one valid query.");
  }
  const { operation, fragments } = document;
  if (!operation.name || operation.name !== plan.operationName || plan.id !== `graphql.${operation.name}`) refuse("The operation name does not match the query.");
  if (operation.directives.length) refuse("The query uses an unsupported directive.");
  if (printQuery(document) !== plan.query) refuse("The query text is not in the reviewed form.");

  const walker = new Walker(document);
  const shape = new Map<string, Shape>();
  walker.walk(operation.selections, 1, false, shape, []);
  if (walker.fragments.size !== fragments.size) refuse("The query has an unused fragment.");
  if (walker.fields > GRAPHQL_LIMITS.fields || walker.depth > GRAPHQL_LIMITS.depth) refuse("The query is larger than the plan allows.");

  const schema: unknown = plan.variablesSchema;
  if (!isBoundedSchema(schema) || schema.type !== "object" || Object.hasOwn(schema, "minProperties")) return refuse("A variable has no enforceable limits.");
  const properties = schema.properties as Record<string, JsonSchema>;
  const required = new Set((schema.required ?? []) as string[]);
  const declared = operation.variables.map((variable) => variable.name);
  const same = (names: Iterable<string>) => [...names].sort().join() === [...declared].sort().join();
  if (!same(Object.keys(properties)) || !same(walker.variables)) refuse("The variables do not match the query.");
  for (const { name, type, defaultValue } of operation.variables) {
    if (!matchesType(properties[name], type)) refuse("A variable limit does not match its type in the query.");
    if (required.has(name) !== (type.kind === "nonNull" && !defaultValue)) refuse("A required variable does not match the query.");
    if (!defaultValue || (defaultValue.kind === "null" && type.kind !== "nonNull")) continue;
    try {
      checkValue(defaultToJson(defaultValue, properties[name]), properties[name]);
    } catch {
      refuse("A default value is outside its limits or is not supported.");
    }
  }
  return { shape, limits: { depth: walker.depth, fields: walker.fields } };
}

/** Checks that a stored plan is reviewed and that its parts still describe the same query. */
export function verifyPlan(plan: GraphqlPlan): VerifiedPlan {
  if (!isObject(plan) || plan.kind !== "graphql_query_plan") refuse("This is not a GraphQL query plan.");
  if (plan.status !== "reviewed") refuse("The plan has not been reviewed.");
  if (plan.effect !== "read" || plan.enabled !== false || plan.execution?.requires !== "graphql_adapter") {
    refuse("The plan is not a read made for this adapter.");
  }
  if (typeof plan.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(plan.name) || typeof plan.title !== "string" || typeof plan.description !== "string") {
    refuse("The plan has an invalid name, title or description.");
  }
  const { shape, limits } = verifyQuery(plan);
  if (limits.fields !== plan.limits?.fields || limits.depth !== plan.limits.depth) refuse("The recorded size does not match the query.");
  return { plan, shape };
}

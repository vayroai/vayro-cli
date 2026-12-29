import { GRAPHQL_LIMITS, type GraphqlInput } from "../importers/assisted/graphql";
import { namedType, readIntrospection, readSdl, type Field, type GraphqlSchema } from "../importers/assisted/graphqlSchema";
import { printType } from "../importers/assisted/graphqlSyntax";
import { isCredentialName, Unsupported } from "../importers/request";
import type { Issue } from "../types";

/**
 * Two offline sources of queries for `planGraphql`: a schema, and a file somebody
 * wrote. Neither checks a query. The planner does that for both.
 */

/** `at` says where the query came from, for messages. */
export type QuerySource = GraphqlInput["operations"][number] & { at: string };

const MAX_DEPTH = 3;
const MAX_FIELDS = 40;
/** Fields that only wrap a page of results, as in `bookings { nodes { id } }`. */
const WRAPPERS = ["nodes", "edges", "node", "pageInfo"];
const BUILT_IN = ["Int", "Float", "String", "Boolean", "ID"];

const kindOf = (schema: GraphqlSchema, name: string) => schema.types.get(name)?.kind;
const isRequired = ({ type, hasDefault }: { type: Field["type"]; hasDefault: boolean }) => type.kind === "nonNull" && !hasDefault;

/** The plain fields of a type, or null when there are none to choose. */
function select(schema: GraphqlSchema, typeName: string, depth: number, budget: { left: number }): string | null {
  const chosen: string[] = [];
  for (const [name, field] of schema.types.get(typeName)?.fields ?? []) {
    if (budget.left < 1) break;
    if (field.deprecated || name.startsWith("_") || isCredentialName(name) || [...field.args.values()].some(isRequired)) continue;
    const type = namedType(field.type);
    const kind = kindOf(schema, type);
    if (kind === "scalar" || kind === "enum") {
      chosen.push(name);
      budget.left--;
    } else if (depth < MAX_DEPTH && WRAPPERS.includes(name)) {
      const inner = select(schema, type, depth + 1, budget);
      if (inner) chosen.push(`${name} ${inner}`);
    }
  }
  return chosen.length ? `{ ${chosen.join(" ")} }` : null;
}

function draft(schema: GraphqlSchema, name: string, field: Field, scalars: readonly string[]): string {
  const args = [...field.args].filter(([arg, value]) => {
    // Kept when required, so that the planner can say why it is not supported.
    if (isRequired(value)) return true;
    const type = namedType(value.type);
    return !isCredentialName(arg) && (BUILT_IN.includes(type) || scalars.includes(type) || kindOf(schema, type) === "enum");
  }).map(([arg, value]) => {
    const type = value.type.kind === "nonNull" && value.hasDefault ? value.type.of : value.type;
    return { arg, type: printType(type) };
  });
  const type = namedType(field.type);
  const isLeaf = ["scalar", "enum"].includes(kindOf(schema, type) ?? "");
  const fields = isLeaf ? "" : select(schema, type, 1, { left: MAX_FIELDS });
  if (fields === null) throw new Unsupported("It has no plain fields to select. Write this query yourself.");
  const list = (item: (arg: (typeof args)[number]) => string) => (args.length ? `(${args.map(item).join(", ")})` : "");
  return `query ${name[0].toUpperCase()}${name.slice(1)}${list(({ arg, type }) => `$${arg}: ${type}`)} { ${name}${list(({ arg }) => `${arg}: $${arg}`)} ${fields} }`;
}

/**
 * One simple query for each field a schema offers: its plain fields, with its
 * arguments as variables. A starting point for a person to choose from.
 */
export function graphqlCandidates(
  input: GraphqlInput["schema"], scalars: readonly string[] = [],
): { ok: true; queries: QuerySource[]; skipped: Issue[] } | { ok: false; errors: Issue[] } {
  try {
    const schema = input.format === "sdl" ? readSdl(input.text) : readIntrospection(input.data);
    const fields = [...schema.types.get(schema.query)!.fields].filter(([name, { deprecated }]) => !deprecated && !name.startsWith("_"));
    const queries: QuerySource[] = [];
    const skipped: Issue[] = [];
    for (const [name, field] of fields) {
      const at = `${schema.query}.${name}`;
      if (queries.length === GRAPHQL_LIMITS.operations) {
        skipped.push({ path: schema.query, message: `Only the first ${GRAPHQL_LIMITS.operations} fields are listed. Write queries for the others yourself.` });
        break;
      }
      try {
        queries.push({ at, document: draft(schema, name, field, scalars) });
      } catch (error) {
        if (!(error instanceof Unsupported)) throw error;
        skipped.push({ path: at, message: error.message });
      }
    }
    return { ok: true, queries, skipped };
  } catch (error) {
    if (error instanceof Unsupported) return { ok: false, errors: [{ path: "schema", message: error.message }] };
    throw error;
  }
}

const TOKEN = /"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\r\n])*"|#[^\r\n]*|\.\.\.[\s,]*([_A-Za-z]\w*)|[_A-Za-z]\w*|[^\s,\ufeff]/g;

/**
 * Splits a file of named queries into one document each, with the fragments it
 * uses. Comment lines directly above a query become its description, which
 * is the text an assistant sees.
 */
export function splitGraphql(text: string, file: string): QuerySource[] {
  type Definition = { text: string; line: number; words: string[]; spreads: string[]; description: string };
  const definitions: Definition[] = [];
  let open: (Definition & { start: number }) | null = null;
  let nesting: string[] = [];
  let comments: string[] = [];
  let end = 0;
  let line = 1;

  const close = (at: number) => {
    if (open) definitions.push({ ...open, text: text.slice(open.start, at) });
    open = null;
    nesting = [];
  };
  for (const match of text.matchAll(TOKEN)) {
    const [token, spread] = match;
    const breaks = text.slice(end, match.index).split("\n").length - 1;
    line += breaks;
    end = match.index + token.length;
    if (!open && breaks > 1) comments = []; // A blank line separates a comment from the query below it.
    if (token.startsWith("#")) {
      if (!open) comments.push(token.replace(/^#+/, "").trim());
      continue;
    }
    open ??= { start: match.index, line, text: "", words: [], spreads: [], description: comments.join(" ").trim() };
    comments = [];
    line += token.split("\n").length - 1;
    if (spread) {
      if (spread !== "on") open.spreads.push(spread);
    } else if (/^\w/.test(token)) open.words.push(token);
    else if (token === "{" || token === "(") nesting.push(token);
    else if (token === ")" || token === "}") {
      nesting.pop();
      if (token === "}" && !nesting.length) close(end);
    }
  }
  close(text.length);

  const fragments = definitions.filter(({ words }) => words[0] === "fragment");
  return definitions.filter((definition) => !fragments.includes(definition)).map((operation) => {
    const used = new Set<Definition>();
    const include = (spreads: string[]) => {
      for (const fragment of fragments) {
        if (used.has(fragment) || !spreads.includes(fragment.words[1])) continue;
        used.add(fragment);
        include(fragment.spreads);
      }
    };
    include(operation.spreads);
    return {
      at: `${file}:${operation.line}`,
      document: [operation, ...used].map((part) => part.text).join("\n\n"),
      ...(operation.description ? { description: operation.description } : {}),
    };
  });
}

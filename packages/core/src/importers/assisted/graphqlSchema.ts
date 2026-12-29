import { Unsupported } from "../request";
import { Reader, type TypeRef } from "./graphqlSyntax";

export type InputValue = { type: TypeRef; hasDefault: boolean };
export type Field = { type: TypeRef; args: Map<string, InputValue>; deprecated: boolean };
export type TypeDefinition = {
  kind: "scalar" | "object" | "interface" | "union" | "enum" | "input";
  fields: Map<string, Field>;
  inputs: Map<string, InputValue>;
  values: string[];
  interfaces: string[];
  /** Object types this type can be at run time. */
  possible: Set<string>;
  oneOf: boolean;
};
export type GraphqlSchema = { query: string; types: Map<string, TypeDefinition> };

const MAX_SCHEMA = 5_000_000;
const MAX_TYPES = 20_000;
const BUILT_IN = ["Int", "Float", "String", "Boolean", "ID"];

const definition = (kind: TypeDefinition["kind"]): TypeDefinition => ({
  kind, fields: new Map(), inputs: new Map(), values: [], interfaces: [], possible: new Set(), oneOf: false,
});

export function namedType(type: TypeRef): string {
  return type.kind === "named" ? type.name : namedType(type.of);
}
export function getType(schema: GraphqlSchema, name: string): TypeDefinition {
  const type = schema.types.get(name);
  if (!type) throw new Unsupported("The schema does not define a type that the query uses.");
  return type;
}

function complete(types: Map<string, TypeDefinition>, query: string): GraphqlSchema {
  for (const name of BUILT_IN) types.set(name, definition("scalar"));
  if (types.size > MAX_TYPES) throw new Unsupported("The schema has too many types.");
  for (const [name, type] of types) {
    if (type.kind !== "object") continue;
    type.possible.add(name);
    for (const parent of type.interfaces) types.get(parent)?.possible.add(name);
  }
  if (types.get(query)?.kind !== "object") throw new Unsupported("The schema has no query type.");
  return { query, types };
}

function put<T>(map: Map<string, T>, name: string, value: T) {
  if (map.has(name)) throw new Unsupported("The schema defines the same name twice.");
  map.set(name, value);
}

export function readSdl(text: unknown): GraphqlSchema {
  if (typeof text !== "string" || !text.trim()) throw new Unsupported("Provide the schema as SDL text.");
  if (text.length > MAX_SCHEMA) throw new Unsupported("The schema is too large.");
  const reader = new Reader(text);
  const types = new Map<string, TypeDefinition>();
  const extended = new Set<string>();
  let query = "Query";

  const describe = () => {
    if (reader.token.kind === "string" || reader.token.kind === "block") reader.next();
  };
  const input = (): [string, InputValue] => {
    describe();
    const name = reader.name();
    reader.expect(":");
    const type = reader.type();
    const hasDefault = reader.accept("=");
    if (hasDefault) skipValue();
    reader.directives(true);
    return [name, { type, hasDefault }];
  };
  /** Schema defaults may be block strings, which are irrelevant here. */
  const skipValue = () => (reader.token.kind === "block" ? void reader.next() : void reader.value(true));
  const args = () => {
    const out = new Map<string, InputValue>();
    if (reader.is("(")) for (const [name, value] of reader.many("(", ")", input)) put(out, name, value);
    return out;
  };
  const KINDS: Record<string, TypeDefinition["kind"]> = {
    scalar: "scalar", type: "object", interface: "interface", union: "union", enum: "enum", input: "input",
  };

  while (reader.token.kind !== "end") {
    describe();
    const extend = reader.accept("extend");
    const keyword = reader.name();
    if (keyword === "schema") {
      reader.directives(true);
      if (reader.is("{")) {
        for (const [operation, name] of reader.many("{", "}", () => {
          describe();
          const operation = reader.name();
          reader.expect(":");
          return [operation, reader.name()];
        })) if (operation === "query") query = name;
      }
      continue;
    }
    if (keyword === "directive") {
      reader.expect("@");
      reader.name();
      args();
      reader.accept("repeatable");
      reader.expect("on");
      reader.accept("|");
      do reader.name(); while (reader.accept("|"));
      continue;
    }
    const kind = Object.hasOwn(KINDS, keyword) ? KINDS[keyword] : undefined;
    if (!kind) reader.fail("Expected a type definition. Provide the schema, not a query.");
    const name = reader.name();
    let type = types.get(name);
    if (type ? !extend && !extended.has(name) : false) reader.fail("The schema defines the same type twice.");
    if (type && type.kind !== kind) reader.fail("A type is extended as a different kind.");
    if (!type) types.set(name, type = definition(kind!));
    // An extension may come before the definition it extends.
    if (extend) extended.add(name);
    else extended.delete(name);
    const target = type;

    if (reader.accept("implements")) {
      reader.accept("&");
      do target.interfaces.push(reader.name()); while (reader.accept("&"));
    }
    if (reader.directives(true).some((d) => d.name === "oneOf")) target.oneOf = true;
    if (kind === "union" && reader.accept("=")) {
      reader.accept("|");
      do target.possible.add(reader.name()); while (reader.accept("|"));
    } else if (kind === "enum" && reader.is("{")) {
      reader.many("{", "}", () => {
        describe();
        target.values.push(reader.name());
        reader.directives(true);
      });
    } else if (kind === "input" && reader.is("{")) {
      for (const [field, value] of reader.many("{", "}", input)) put(target.inputs, field, value);
    } else if ((kind === "object" || kind === "interface") && reader.is("{")) {
      reader.many("{", "}", () => {
        describe();
        const field = reader.name();
        const parameters = args();
        reader.expect(":");
        const fieldType = reader.type();
        const deprecated = reader.directives(true).some((d) => d.name === "deprecated");
        put(target.fields, field, { type: fieldType, args: parameters, deprecated });
      });
    }
  }
  return complete(types, query);
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads a saved introspection result. The caller is responsible for being allowed to fetch it. */
export function readIntrospection(input: unknown): GraphqlSchema {
  const invalid = () => new Unsupported("Provide a complete introspection result that contains __schema.");
  const root = isObject(input) && isObject(input.data) ? input.data : input;
  const schema = isObject(root) ? root.__schema : undefined;
  if (!isObject(schema) || !Array.isArray(schema.types) || !isObject(schema.queryType)) throw invalid();
  if (schema.types.length > MAX_TYPES) throw new Unsupported("The schema has too many types.");

  const name = (value: unknown): string => {
    if (typeof value !== "string" || !/^[_A-Za-z]\w{0,255}$/.test(value)) throw invalid();
    return value;
  };
  const list = (value: unknown): Json[] => {
    if (value === null || value === undefined) return [];
    if (!Array.isArray(value) || !value.every(isObject)) throw invalid();
    return value;
  };
  const typeRef = (value: unknown, depth = 0): TypeRef => {
    if (!isObject(value) || depth > 20) throw invalid();
    if (value.kind === "NON_NULL") return { kind: "nonNull", of: typeRef(value.ofType, depth + 1) };
    if (value.kind === "LIST") return { kind: "list", of: typeRef(value.ofType, depth + 1) };
    return { kind: "named", name: name(value.name) };
  };
  const inputs = (value: unknown) => {
    const out = new Map<string, InputValue>();
    for (const item of list(value)) {
      put(out, name(item.name), { type: typeRef(item.type), hasDefault: item.defaultValue !== null && item.defaultValue !== undefined });
    }
    return out;
  };
  const KINDS = new Map<unknown, TypeDefinition["kind"]>([
    ["SCALAR", "scalar"], ["OBJECT", "object"], ["INTERFACE", "interface"], ["UNION", "union"], ["ENUM", "enum"], ["INPUT_OBJECT", "input"],
  ]);

  const types = new Map<string, TypeDefinition>();
  for (const raw of list(schema.types)) {
    const kind = KINDS.get(raw.kind);
    if (!kind) throw invalid();
    const type = definition(kind);
    for (const field of list(raw.fields)) {
      put(type.fields, name(field.name), { type: typeRef(field.type), args: inputs(field.args), deprecated: field.isDeprecated === true });
    }
    type.inputs = inputs(raw.inputFields);
    type.values = list(raw.enumValues).map((v) => name(v.name));
    type.interfaces = list(raw.interfaces).map((v) => name(v.name));
    if (kind === "union") type.possible = new Set(list(raw.possibleTypes).map((v) => name(v.name)));
    type.oneOf = raw.isOneOf === true;
    put(types, name(raw.name), type);
  }
  return complete(types, name(schema.queryType.name));
}

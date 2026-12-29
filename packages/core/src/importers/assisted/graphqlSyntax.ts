import { hasMarkerChars, Unsupported } from "../request";

/** A small GraphQL reader. It covers type definitions and query documents only. */

export type TypeRef = { kind: "named"; name: string } | { kind: "list"; of: TypeRef } | { kind: "nonNull"; of: TypeRef };
export type Value =
  | { kind: "variable" | "int" | "float" | "string" | "enum"; value: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "null" }
  | { kind: "list"; values: Value[] }
  | { kind: "object"; fields: Argument[] };
export type Argument = { name: string; value: Value };
export type Directive = { name: string; args: Argument[] };
export type Selection =
  | { kind: "field"; alias?: string; name: string; args: Argument[]; directives: Directive[]; selections: Selection[] }
  | { kind: "spread"; name: string; directives: Directive[] }
  | { kind: "inline"; on?: string; directives: Directive[]; selections: Selection[] };
export type Variable = { name: string; type: TypeRef; defaultValue?: Value };
export type Operation = { name?: string; variables: Variable[]; directives: Directive[]; selections: Selection[] };
export type Fragment = { name: string; on: string; directives: Directive[]; selections: Selection[] };
export type QueryDocument = { operation: Operation; fragments: Map<string, Fragment> };

type Token = { kind: "punct" | "name" | "int" | "float" | "string" | "block" | "end"; text: string; line: number };

const MAX_TOKENS = 400_000;
const MAX_NESTING = 40;
const IGNORED = /(?:[ \t\r\n,\ufeff]+|#[^\r\n]*)+/y;
const PUNCT = /\.\.\.|[!$&():=@[\]{|}]/y;
const NAME = /[_A-Za-z][_0-9A-Za-z]*/y;
const NUMBER = /-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?(?![\w.])/y;
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;

export class Reader {
  private at = 0;
  private line = 1;
  private count = 0;
  private nesting = 0;
  private current: Token;

  constructor(private readonly text: string) {
    if (hasMarkerChars(text)) throw new Unsupported("The GraphQL text contains unsupported characters.");
    this.current = this.read();
  }

  private match(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.at;
    const found = pattern.exec(this.text);
    if (found) {
      this.at = pattern.lastIndex;
      for (const char of found[0]) if (char === "\n") this.line++;
    }
    return found;
  }

  private read(): Token {
    this.match(IGNORED);
    const line = this.line;
    if (this.at >= this.text.length) return { kind: "end", text: "", line };
    if (++this.count > MAX_TOKENS) throw new Unsupported("The GraphQL text is too large.");
    if (this.text.startsWith('"""', this.at)) {
      let end = this.at + 3;
      do end = this.text.indexOf('"""', end) + 3;
      while (end > 2 && this.text[end - 4] === "\\");
      if (end === 2) this.fail();
      const raw = this.text.slice(this.at, end);
      this.line += raw.split("\n").length - 1;
      this.at = end;
      return { kind: "block", text: raw, line };
    }
    const punct = this.match(PUNCT);
    if (punct) return { kind: "punct", text: punct[0], line };
    const name = this.match(NAME);
    if (name) return { kind: "name", text: name[0], line };
    const number = this.match(NUMBER);
    if (number) return { kind: number[1] || number[2] ? "float" : "int", text: number[0], line };
    const string = this.match(STRING);
    if (string) return { kind: "string", text: JSON.parse(string[0]) as string, line };
    return this.fail();
  }

  fail(message = "The GraphQL syntax is not valid."): never {
    throw new Unsupported(`Line ${this.current?.line ?? this.line}: ${message}`);
  }
  get token(): Token {
    return this.current;
  }
  next(): Token {
    const token = this.current;
    this.current = this.read();
    return token;
  }
  is(text: string): boolean {
    return (this.current.kind === "punct" || this.current.kind === "name") && this.current.text === text;
  }
  accept(text: string): boolean {
    if (!this.is(text)) return false;
    this.next();
    return true;
  }
  expect(text: string) {
    if (!this.accept(text)) this.fail(`Expected ${text}.`);
  }
  name(): string {
    return this.current.kind === "name" ? this.next().text : this.fail("Expected a name.");
  }
  nested<T>(read: () => T): T {
    if (++this.nesting > MAX_NESTING) this.fail("The GraphQL text is nested too deeply.");
    const value = read();
    this.nesting--;
    return value;
  }
  many<T>(open: string, close: string, read: () => T): T[] {
    this.expect(open);
    const items = [read()];
    while (!this.accept(close)) items.push(read());
    return items;
  }

  type(): TypeRef {
    return this.nested(() => {
      let type: TypeRef;
      if (this.accept("[")) {
        type = { kind: "list", of: this.type() };
        this.expect("]");
      } else type = { kind: "named", name: this.name() };
      return this.accept("!") ? { kind: "nonNull", of: type } : type;
    });
  }

  value(constant: boolean): Value {
    return this.nested(() => {
      if (this.accept("$")) {
        if (constant) this.fail("A default value cannot use a variable.");
        return { kind: "variable", value: this.name() };
      }
      if (this.accept("[")) {
        const values: Value[] = [];
        while (!this.accept("]")) values.push(this.value(constant));
        return { kind: "list", values };
      }
      if (this.accept("{")) {
        const fields: Argument[] = [];
        while (!this.accept("}")) fields.push(this.argument(constant));
        return { kind: "object", fields };
      }
      const { kind, text } = this.current;
      if (kind === "block") this.fail("Use an ordinary quoted string.");
      if (kind === "punct" || kind === "end") this.fail("Expected a value.");
      this.next();
      if (kind !== "name") return { kind, value: text };
      if (text === "true" || text === "false") return { kind: "boolean", value: text === "true" };
      return text === "null" ? { kind: "null" } : { kind: "enum", value: text };
    });
  }

  argument(constant: boolean): Argument {
    const name = this.name();
    this.expect(":");
    return { name, value: this.value(constant) };
  }
  args(constant: boolean): Argument[] {
    return this.is("(") ? this.many("(", ")", () => this.argument(constant)) : [];
  }
  directives(constant: boolean): Directive[] {
    const out: Directive[] = [];
    while (this.accept("@")) out.push({ name: this.name(), args: this.args(constant) });
    return out;
  }
}

export function parseQuery(text: string): QueryDocument {
  const reader = new Reader(text);
  const operations: Operation[] = [];
  const fragments = new Map<string, Fragment>();
  const selections = (): Selection[] => reader.nested(() => reader.many("{", "}", selection));
  const selection = (): Selection => {
    if (reader.accept("...")) {
      if (reader.token.kind === "name" && !reader.is("on")) {
        return { kind: "spread", name: reader.name(), directives: reader.directives(false) };
      }
      const on = reader.accept("on") ? reader.name() : undefined;
      return { kind: "inline", ...(on ? { on } : {}), directives: reader.directives(false), selections: selections() };
    }
    let name = reader.name();
    let alias: string | undefined;
    if (reader.accept(":")) {
      alias = name;
      name = reader.name();
    }
    return {
      kind: "field", ...(alias ? { alias } : {}), name,
      args: reader.args(false), directives: reader.directives(false), selections: reader.is("{") ? selections() : [],
    };
  };

  while (reader.token.kind !== "end") {
    if (reader.accept("fragment")) {
      const name = reader.name();
      if (name === "on") reader.fail("A fragment cannot be named on.");
      reader.expect("on");
      if (fragments.has(name)) reader.fail("Two fragments have the same name.");
      fragments.set(name, { name, on: reader.name(), directives: reader.directives(false), selections: selections() });
    } else if (reader.is("mutation") || reader.is("subscription")) {
      reader.fail(`A ${reader.token.text} is not supported. Only queries can be planned.`);
    } else if (reader.is("{")) {
      operations.push({ variables: [], directives: [], selections: selections() });
    } else {
      reader.expect("query");
      const name = reader.token.kind === "name" ? reader.name() : undefined;
      const variables = reader.is("(") ? reader.many("(", ")", (): Variable => {
        reader.expect("$");
        const variable = reader.name();
        reader.expect(":");
        const type = reader.type();
        const defaultValue = reader.accept("=") ? reader.value(true) : undefined;
        if (reader.is("@")) reader.fail("Directives on variables are not supported.");
        return { name: variable, type, ...(defaultValue ? { defaultValue } : {}) };
      }) : [];
      operations.push({ ...(name ? { name } : {}), variables, directives: reader.directives(false), selections: selections() });
    }
  }
  if (operations.length !== 1) throw new Unsupported("Provide exactly one query in each document.");
  return { operation: operations[0], fragments };
}

export const printType = (type: TypeRef): string =>
  type.kind === "named" ? type.name : type.kind === "list" ? `[${printType(type.of)}]` : `${printType(type.of)}!`;

export function printValue(value: Value): string {
  switch (value.kind) {
    case "variable": return `$${value.value}`;
    case "string": return JSON.stringify(value.value);
    case "null": return "null";
    case "list": return `[${value.values.map(printValue).join(", ")}]`;
    case "object": return `{${value.fields.map((f) => `${f.name}: ${printValue(f.value)}`).join(", ")}}`;
    default: return String(value.value);
  }
}

const printArgs = (args: Argument[]) => (args.length ? `(${args.map((a) => `${a.name}: ${printValue(a.value)}`).join(", ")})` : "");
const printDirectives = (directives: Directive[]) => directives.map((d) => ` @${d.name}${printArgs(d.args)}`).join("");
function printSelections(selections: Selection[], indent: string): string {
  const inner = `${indent}  `;
  const lines = selections.map((s) => {
    if (s.kind === "spread") return `${inner}...${s.name}${printDirectives(s.directives)}`;
    const head = s.kind === "inline" ? `...${s.on ? ` on ${s.on}` : ""}` : `${s.alias ? `${s.alias}: ` : ""}${s.name}${printArgs(s.args)}`;
    return `${inner}${head}${printDirectives(s.directives)}${s.selections.length ? ` ${printSelections(s.selections, inner)}` : ""}`;
  });
  return `{\n${lines.join("\n")}\n${indent}}`;
}

/** Prints the parsed query, so comments never reach the plan. */
export function printQuery({ operation, fragments }: QueryDocument): string {
  const variables = operation.variables
    .map((v) => `$${v.name}: ${printType(v.type)}${v.defaultValue ? ` = ${printValue(v.defaultValue)}` : ""}`).join(", ");
  return [
    `query ${operation.name}${variables ? `(${variables})` : ""} ${printSelections(operation.selections, "")}`,
    ...[...fragments.values()].map((f) => `fragment ${f.name} on ${f.on} ${printSelections(f.selections, "")}`),
  ].join("\n\n");
}

import type { Parameter } from "../../../core/src/types";
import { findTop, LexError, lexJs, splitArgs, type Range, type Token } from "./lex";
import { issue, type Ambiguity, type AuthHint, type Evidence } from "./types";

type Import = { spec: string; name: string };
type Export = { local: string } | Import | Range;
/** A value in a file: an initializer expression or a function declaration. */
export type Value = Range & { mod: Module };
export type Module = {
  file: string;
  t: Token[];
  imports: Map<string, Import>;
  exports: Map<string, Export>;
  stars: string[];
  /** null when a name is declared more than once, so it cannot be traced safely. */
  decls: Map<string, (Range & { constant: boolean }) | null>;
};

/** `module.exports`, as opposed to an ES default export. */
const CJS = "module.exports";
const NOT_OPERAND = new Set(["await", "return", "typeof", "new", "in", "of", "as", "satisfies", "extends", "async", "instanceof", "void", "delete", "yield", "keyof"]);
const JOINS = new Set(["as", "satisfies", "in", "instanceof"]);

/** End of an expression that starts at s, following semicolon insertion closely enough for declarations. */
function expressionEnd(t: Token[], s: number): number {
  for (let i = s; i < t.length; i++) {
    const { kind, v } = t[i];
    if (kind === "op" && (v === ";" || v === "," || v === ")" || v === "]" || v === "}")) return i;
    if (i > s && t[i].first && (kind !== "op" || v === "@") && !JOINS.has(v)) {
      const prev = t[i - 1];
      const operand = prev.kind === "op" ? ")]}`".includes(prev.v) : !NOT_OPERAND.has(prev.v);
      if (operand) return i;
    }
    if (t[i].pair > i) i = t[i].pair;
  }
  return t.length;
}

/** Index after a balanced <...>, or the same index when there is none. */
export function skipAngles(t: Token[], i: number): number {
  if (t[i]?.v !== "<") return i;
  let depth = 0;
  for (let j = i; j < t.length && j < i + 200; j++) {
    if (t[j].pair > j) j = t[j].pair;
    else if (t[j].v === "<") depth++;
    else if (t[j].v === ">" && --depth === 0) return j + 1;
    else if (t[j].v === ";") break;
  }
  return i;
}

function functionBodyEnd(t: Token[], paramsEnd: number): number {
  let i = paramsEnd + 1;
  const typed = t[i]?.v === ":";
  for (; i < t.length; i++) {
    if (t[i].v === ";") return i;
    if (t[i].v === "{") {
      const end = t[i].pair;
      if (!typed || !["{", ">", "|", "&", "["].includes(t[end + 1]?.v)) return end + 1;
      i = end;
    } else if (t[i].pair > i) i = t[i].pair;
  }
  return t.length;
}

export type Fn = { params: Range; body: Range };

/** The first function written inside [s, e), including one wrapped in a helper call. */
export function findFunction(t: Token[], s: number, e: number): Fn | null {
  // Method shorthand: list(req, res) { ... }
  if (t[s]?.kind === "id" && t[s].v !== "function" && t[s + 1]?.v === "(" && t[t[s + 1].pair + 1]?.v === "{" && t[t[s + 1].pair + 1].pair < e) {
    return { params: { s: s + 2, e: t[s + 1].pair }, body: { s: t[s + 1].pair + 1, e } };
  }
  for (let i = s; i < e; i++) {
    // Callbacks inside option objects and lists are not the handler.
    if (t[i].kind === "op" && (t[i].v === "{" || t[i].v === "[") && t[i].pair > i) {
      i = t[i].pair;
      continue;
    }
    if (t[i].kind === "id" && t[i].v === "function" && t[i - 1]?.v !== ".") {
      let j = i + 1;
      if (t[j]?.v === "*") j++;
      if (t[j]?.kind === "id") j++;
      j = skipAngles(t, j);
      if (t[j]?.v !== "(") continue;
      return { params: { s: j + 1, e: t[j].pair }, body: { s: t[j].pair + 1, e: Math.min(e, functionBodyEnd(t, t[j].pair)) } };
    }
    if (t[i].v === "(" && t[i].kind === "op") {
      let j = t[i].pair + 1;
      if (t[j]?.v === ":") {
        while (j < e && ![";", ",", "=>", "{"].includes(t[j].v)) j = t[j].pair > j ? t[j].pair + 1 : j + 1;
      }
      if (j < e && t[j]?.v === "=>") return { params: { s: i + 1, e: t[i].pair }, body: { s: j + 1, e } };
    }
    if (t[i].kind === "id" && t[i + 1]?.v === "=>" && i + 1 < e) return { params: { s: i, e: i + 1 }, body: { s: i + 2, e } };
  }
  return null;
}

/** Names bound by a destructuring pattern, as [property, local]. A rest element or computed key yields null. */
function patternNames(t: Token[], open: number): ([string, string | null] | null)[] {
  return splitArgs(t, open + 1, t[open].pair).map(({ s, e }) => {
    if (t[s].v === "..." || t[s].v === "[" || (t[s].kind !== "id" && t[s].kind !== "str")) return null;
    const colon = findTop(t, s, e, ":");
    const local = colon < 0 ? t[s] : t[colon + 1];
    return [t[s].v, local?.kind === "id" ? local.v : null];
  });
}

/** Reads `require("x")` and `require("x").name`. */
function requireAt(t: Token[], i: number): (Import & { end: number }) | null {
  if (t[i]?.v !== "require" || t[i].kind !== "id" || t[i + 1]?.v !== "(" || t[i + 2]?.kind !== "str" || t[i + 1].pair !== i + 3) return null;
  const member = t[i + 4]?.v === "." && t[i + 5]?.kind === "id" && !t[i + 4].first;
  return member ? { spec: t[i + 2].v, name: t[i + 5].v, end: i + 6 } : { spec: t[i + 2].v, name: CJS, end: i + 4 };
}

function parse(file: string, text: string): Module {
  const t = lexJs(text);
  const mod: Module = { file, t, imports: new Map(), exports: new Map(), stars: [], decls: new Map() };
  const declare = (name: string, value: Range, constant: boolean) => {
    mod.decls.set(name, mod.decls.has(name) ? null : { ...value, constant });
  };
  const named = (open: number, each: (from: string, to: string) => void) => {
    for (const { s, e } of splitArgs(t, open + 1, t[open].pair)) {
      const from = t[s].v === "type" && e - s > 1 && t[s + 1].v !== "as" ? s + 1 : s;
      each(t[from].v, t[from + 1]?.v === "as" && from + 1 < e ? t[from + 2].v : t[from].v);
    }
  };
  const depthZero = new Set<number>();
  for (let i = 0; i < t.length; i++) {
    depthZero.add(i);
    if (t[i].pair > i) i = t[i].pair;
  }

  for (let i = 0; i < t.length; i++) {
    const { kind, v } = t[i];
    if (kind !== "id" || t[i - 1]?.v === "." || t[i - 1]?.v === "?.") continue;
    const top = depthZero.has(i);
    if (v === "import" && top && t[i + 1]?.v !== "(" && t[i + 1]?.v !== ".") {
      let j = i + 1;
      while (j < t.length && t[j].kind !== "str" && t[j].v !== ";") j = t[j].v === "{" ? t[j].pair + 1 : j + 1;
      if (t[j]?.kind !== "str") continue;
      const spec = t[j].v;
      for (const part of splitArgs(t, i + 1, t[j - 1]?.v === "from" ? j - 1 : j)) {
        const at = t[part.s].v === "type" && part.e - part.s > 1 ? part.s + 1 : part.s;
        if (t[at].v === "{") named(at, (from, to) => mod.imports.set(to, { spec, name: from }));
        else if (t[at].v === "*") mod.imports.set(t[at + 2].v, { spec, name: "*" });
        else if (t[at].kind === "id") mod.imports.set(t[at].v, { spec, name: "default" });
      }
      i = j;
    } else if (v === "export" && top) {
      let j = i + 1;
      if (t[j]?.v === "default") {
        const s = j + 1;
        const start = t[s]?.v === "async" ? s + 1 : s;
        if (t[start]?.v === "function") {
          const fn = findFunction(t, start, t.length);
          if (fn) mod.exports.set("default", { s: start, e: fn.body.e });
        } else mod.exports.set("default", { s, e: expressionEnd(t, s) });
      } else if (t[j]?.v === "*") {
        const alias = t[j + 1]?.v === "as" ? t[j + 2].v : null;
        const spec = t[j + (alias ? 4 : 2)];
        if (spec?.kind === "str") alias ? mod.exports.set(alias, { spec: spec.v, name: "*" }) : mod.stars.push(spec.v);
      } else if (t[j]?.v === "{") {
        const spec = t[t[j].pair + 1]?.v === "from" ? t[t[j].pair + 2]?.v : null;
        named(j, (from, to) => mod.exports.set(to, spec === null ? { local: from } : { spec, name: from }));
        i = t[j].pair;
      } else {
        if (t[j]?.v === "async") j++;
        if (t[j]?.v === "function") {
          const name = t[t[j + 1]?.v === "*" ? j + 2 : j + 1];
          if (name?.kind === "id") mod.exports.set(name.v, { local: name.v });
        } else if (["const", "let", "var"].includes(t[j]?.v)) {
          if (t[j + 1]?.v === "{") {
            for (const name of patternNames(t, j + 1)) if (name?.[1]) mod.exports.set(name[1], { local: name[1] });
          } else {
            for (let k = j + 1; t[k]?.kind === "id";) {
              mod.exports.set(t[k].v, { local: t[k].v });
              k = declarator(k).end;
              if (t[k]?.v !== ",") break;
              k++;
            }
          }
        }
      }
    } else if (v === "function") {
      const name = t[t[i + 1]?.v === "*" ? i + 2 : i + 1];
      const fn = name?.kind === "id" ? findFunction(t, i, t.length) : null;
      if (fn) declare(name.v, { s: i, e: fn.body.e }, true);
    } else if ((v === "const" || v === "let" || v === "var") && t[i + 1]) {
      if (t[i + 1].v === "{") {
        const eq = t[i + 1].pair + 1;
        const required = t[eq]?.v === "=" ? requireAt(t, eq + 1) : null;
        for (const name of patternNames(t, i + 1)) {
          if (!name?.[1]) continue;
          if (required?.name === CJS) mod.imports.set(name[1], { spec: required.spec, name: name[0] });
          else declare(name[1], { s: i, e: i }, false);
        }
        continue;
      }
      for (let k = i + 1; t[k]?.kind === "id";) {
        const { init, end } = declarator(k);
        const required = init === null ? null : requireAt(t, init);
        if (required && required.end === end) mod.imports.set(t[k].v, required);
        else declare(t[k].v, { s: init ?? k, e: init === null ? k : end }, v === "const");
        k = end;
        if (t[k]?.v !== ",") break;
        k++;
      }
    } else if (v === "module" && top && t[i + 1]?.v === "." && t[i + 2]?.v === "exports") {
      if (t[i + 3]?.v === "=") {
        const s = i + 4;
        const chained = t[s]?.v === "exports" && t[s + 1]?.v === "=" ? s + 2 : s;
        mod.exports.set(CJS, { s: chained, e: expressionEnd(t, chained) });
      } else if (t[i + 3]?.v === "." && t[i + 5]?.v === "=") mod.exports.set(t[i + 4].v, { s: i + 6, e: expressionEnd(t, i + 6) });
    } else if (v === "exports" && top && t[i + 1]?.v === "." && t[i + 3]?.v === "=") {
      mod.exports.set(t[i + 2].v, { s: i + 4, e: expressionEnd(t, i + 4) });
    }
  }
  return mod;

  function declarator(k: number): { init: number | null; end: number } {
    let j = k + 1;
    if (t[j]?.v === ":" || t[j]?.v === "!") {
      while (t[j] && t[j].v !== "=" && t[j].v !== ";" && !(t[j].first && t[j - 1].v !== ":" && t[j].kind === "id")) {
        const past = skipAngles(t, j);
        j = past > j ? past : t[j].pair > j ? t[j].pair + 1 : j + 1;
      }
    }
    return t[j]?.v === "=" ? { init: j + 1, end: expressionEnd(t, j + 1) } : { init: null, end: j };
  }
}

const EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Null when the path leaves the scanned folder. */
function joinPath(dir: string, path: string): string | null {
  const parts = dir ? dir.split("/") : [];
  for (const part of path.split("/")) {
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

function readAliases(text: string): [string, string][] {
  let t: Token[];
  try {
    t = lexJs(text);
  } catch {
    return [];
  }
  const after = (name: string) => t.findIndex((token, i) => token.kind === "str" && token.v === name && t[i + 1]?.v === ":") + 2;
  const base = after("baseUrl") > 1 && t[after("baseUrl")]?.kind === "str" ? t[after("baseUrl")].v : ".";
  const open = after("paths");
  if (open < 2 || t[open]?.v !== "{") return [];
  return splitArgs(t, open + 1, t[open].pair).flatMap(({ s }): [string, string][] =>
    t[s].kind === "str" && t[s + 2]?.v === "[" && t[s + 3]?.kind === "str" ? [[t[s].v, `${base}/${t[s + 3].v}`]] : []);
}

export class JsProject {
  private readonly cache = new Map<string, Module | null>();
  private readonly aliases = new Map<string, [string, string][]>();
  readonly unparsed: Evidence[] = [];
  private steps = 0;
  constructor(readonly files: Map<string, string>) {}

  /** Every file read so far, including helpers reached from a route. */
  parsed(): Module[] {
    return [...this.cache.values()].filter((mod) => mod !== null);
  }

  module(file: string): Module | null {
    const cached = this.cache.get(file);
    if (cached !== undefined) return cached;
    let mod: Module | null = null;
    const text = this.files.get(file);
    if (text !== undefined && file !== "package.json") {
      try {
        mod = parse(file, text);
      } catch (error) {
        this.unparsed.push({ file, line: error instanceof LexError ? error.line : 1, what: "Syntax Vayro could not read" });
      }
    }
    this.cache.set(file, mod);
    return mod;
  }

  /** Applies `paths` from the nearest tsconfig or jsconfig, such as `@/*`. */
  private aliased(dir: string, spec: string): string | null {
    for (let folder: string | null = dir; folder !== null; folder = folder === "" ? null : folder.split("/").slice(0, -1).join("/")) {
      const config = ["tsconfig.json", "jsconfig.json"].map((name) => (folder ? `${folder}/${name}` : name)).find((path) => this.files.has(path));
      if (!config) continue;
      let paths = this.aliases.get(config);
      if (!paths) this.aliases.set(config, paths = readAliases(this.files.get(config)!));
      for (const [from, to] of paths) {
        const star = from.indexOf("*");
        if (star < 0 ? spec !== from : !(spec.startsWith(from.slice(0, star)) && spec.endsWith(from.slice(star + 1)))) continue;
        return joinPath(folder, star < 0 ? to : to.replace("*", () => spec.slice(star, spec.length - (from.length - star - 1))));
      }
      return null;
    }
    return null;
  }

  private target(from: string, spec: string): Module | null {
    const dir = from.split("/").slice(0, -1).join("/");
    const base = /^\.\.?(?:\/|$)/.test(spec) ? joinPath(dir, spec) : this.aliased(dir, spec);
    if (base === null) return null;
    const stem = base.replace(/\.([cm]?)jsx?$/, "");
    const candidates = [
      ...EXTENSIONS.map((ext) => base + ext),
      ...(stem === base ? [] : EXTENSIONS.slice(1).map((ext) => stem + ext)),
      ...EXTENSIONS.slice(1).map((ext) => (base ? `${base}/index${ext}` : `index${ext}`)),
    ];
    const file = candidates.find((path) => /\.[cm]?[jt]sx?$/.test(path) && this.files.has(path));
    return file ? this.module(file) : null;
  }

  private exported(mod: Module, name: string, depth: number): Value | null {
    if (depth > 12) return null;
    const entry = mod.exports.get(name);
    if (entry) {
      if ("local" in entry) return this.symbol(mod, entry.local, depth + 1);
      if ("spec" in entry) return this.imported(mod, entry, depth + 1);
      return this.expression(mod, entry.s, entry.e, depth + 1);
    }
    if (name === "default") return mod.exports.has(CJS) ? this.exported(mod, CJS, depth + 1) : null;
    if (name === CJS) return this.exported(mod, "default", depth + 1);
    const object = mod.exports.get(CJS);
    if (object && "s" in object && mod.t[object.s]?.v === "{") {
      for (const { s, e } of splitArgs(mod.t, object.s + 1, mod.t[object.s].pair)) {
        if (mod.t[s].v !== name) continue;
        return mod.t[s + 1]?.v === ":" ? this.expression(mod, s + 2, e, depth + 1) : this.symbol(mod, name, depth + 1);
      }
    }
    const found = mod.stars.map((spec) => this.target(mod.file, spec)).flatMap((next) => {
      const value = next && this.exported(next, name, depth + 1);
      return value ? [value] : [];
    });
    return found.length === 1 ? found[0] : null;
  }

  /** Resolves a re-export of one name. */
  follow(mod: Module, from: Import): Value | null {
    return this.imported(mod, from, 0);
  }

  private imported(mod: Module, { spec, name }: Import, depth: number): Value | null {
    const next = name === "*" ? null : this.target(mod.file, spec);
    return next && this.exported(next, name, depth);
  }

  symbol(mod: Module, name: string, depth = 0): Value | null {
    if (depth > 12) return null;
    const from = mod.imports.get(name);
    if (from) return mod.decls.has(name) ? null : this.imported(mod, from, depth + 1);
    const decl = mod.decls.get(name);
    return decl && decl.e > decl.s ? this.expression(mod, decl.s, decl.e, depth + 1) : null;
  }

  /** Follows names and module members to the expression that creates the value. */
  expression(mod: Module, s: number, e: number, depth = 0): Value | null {
    const { t } = mod;
    if (depth > 12 || e <= s) return null;
    for (let i = s + 1; i < e; i++) {
      if (JOINS.has(t[i].v) && t[i].kind === "id") {
        e = i;
        break;
      }
      if (t[i].pair > i) i = t[i].pair;
    }
    if (t[s].kind === "id" && e === s + 1) return this.symbol(mod, t[s].v, depth + 1);
    const required = requireAt(t, s);
    if (required?.end === e) return this.imported(mod, required, depth + 1);
    if (e === s + 3 && t[s].kind === "id" && t[s + 1].v === "." && t[s + 2].kind === "id") {
      const from = mod.imports.get(t[s].v);
      if (from && (from.name === "*" || from.name === CJS || from.name === "default")) {
        const next = this.target(mod.file, from.spec);
        const direct = next && this.exported(next, t[s + 2].v, depth + 1);
        if (direct) return direct;
      }
      const object = this.symbol(mod, t[s].v, depth + 1);
      if (object && object.mod.t[object.s].v === "{") {
        for (const part of splitArgs(object.mod.t, object.s + 1, object.mod.t[object.s].pair)) {
          const u = object.mod.t;
          if (u[part.s].v !== t[s + 2].v) continue;
          if (u[part.s + 1]?.v === ":") return this.expression(object.mod, part.s + 2, part.e, depth + 1);
          if (u[part.s + 1]?.v === "(") return { mod: object.mod, ...part };
          return this.symbol(object.mod, t[s + 2].v, depth + 1);
        }
      }
      return null;
    }
    return { mod, s, e };
  }

  /** A string known without running anything: literals, constants, templates and concatenation. */
  string(mod: Module, s: number, e: number, depth = 0): string | null {
    const { t } = mod;
    // Constants built from constants can grow exponentially.
    if (depth === 0) this.steps = 0;
    if (depth > 8 || e <= s || ++this.steps > 500) return null;
    if (t[s].v === "`" && t[s].pair === e - 1) {
      let out = "";
      for (let i = s + 1; i < e - 1; i++) {
        if (t[i].kind === "str") out += t[i].v;
        else {
          const value = this.string(mod, i + 1, t[i].pair, depth + 1);
          if (value === null) return null;
          out += value;
          i = t[i].pair;
        }
      }
      return out;
    }
    if (findTop(t, s, e, "+") >= 0) {
      const parts = splitArgs(t, s, e, "+").map((part) => this.string(mod, part.s, part.e, depth + 1));
      return parts.includes(null) ? null : parts.join("");
    }
    if (e === s + 1 && t[s].kind === "str") return t[s].v;
    if (t[s].kind !== "id") return null;
    // A `let` may have been reassigned, so only constants count.
    if (e === s + 1 && mod.decls.get(t[s].v)?.constant === false) return null;
    const value = this.expression(mod, s, e, depth + 1);
    if (!value || (value.mod === mod && value.s === s)) return null;
    return this.string(value.mod, value.s, value.e, depth + 1);
  }
}

// ------------------------------------------------------------ request input

type Kind = "query" | "body";
export type Inputs = { query: Map<string, Evidence>; body: Map<string, Evidence>; bodyRead: Evidence | null; ambiguities: Ambiguity[] };
export const newInputs = (): Inputs => ({ query: new Map(), body: new Map(), bodyRead: null, ambiguities: [] });

const at = (mod: Module, i: number, what: string): Evidence => ({ file: mod.file, line: mod.t[i].line, what });

/** Records the inputs a handler visibly reads. Whatever it cannot follow becomes an ambiguity. */
export function readInputs(
  project: JsProject, value: Value | null, style: "nextjs" | "express", out: Inputs, where: Evidence, position = 0, depth = 0,
): void {
  const fn = value && findFunction(value.mod.t, value.s, value.e);
  if (!value || !fn) {
    out.ambiguities.push(issue("handler_unresolved", "note", "The handler could not be traced, so any query or body inputs are missing.", where));
    return;
  }
  const { mod } = value;
  const { t } = mod;
  const param = splitArgs(t, fn.params.s, fn.params.e)[position];
  if (!param) return;
  if (t[param.s].kind !== "id") {
    out.ambiguities.push(issue("request_destructured", "note", "The handler unpacks the request in its parameters. Check its query and body inputs.", at(mod, param.s, "Request unpacked here")));
    return;
  }
  const request = t[param.s].v;
  const { s, e } = fn.body;

  const add = (kind: Kind, name: string, i: number) => {
    if (!out[kind].has(name)) out[kind].set(name, at(mod, i, `Reads ${kind === "query" ? "query parameter" : "body field"} ${safeName(name)}`));
  };
  const unknown = (kind: Kind, i: number) => {
    out.ambiguities.push(kind === "query"
      ? issue("query_incomplete", "note", "The query is used as a whole here, so some parameters may be missing.", at(mod, i, "Query used as a whole"))
      : issue("body_unknown", "review", "The JSON body is used as a whole here, so its fields are not fully known.", at(mod, i, "Body used as a whole")));
  };
  const members = (kind: Kind, name: string, from: number, skip: number) => {
    for (let i = from; i < e; i++) {
      if (i === skip || t[i].kind !== "id" || t[i].v !== name || t[i - 1].v === "." || t[i - 1].v === "?." || t[i + 1]?.v === ":") continue;
      if (!member(kind, i + 1)) unknown(kind, i);
    }
  };
  /** Reads `.name` or `["name"]` at i. */
  const member = (kind: Kind, i: number): boolean => {
    if ((t[i]?.v === "." || t[i]?.v === "?.") && t[i + 1]?.kind === "id") {
      add(kind, t[i + 1].v, i + 1);
      return true;
    }
    if (t[i]?.v === "?." && t[i + 1]?.v === "[") i++;
    if (t[i]?.v === "[" && t[i + 1]?.kind === "str" && t[i].pair === i + 2) {
      add(kind, t[i + 1].v, i + 1);
      return true;
    }
    return false;
  };
  /** Works out what happens to the object produced by tokens [from, to). */
  const consume = (kind: Kind, from: number, to: number) => {
    if (kind === "body") out.bodyRead ??= at(mod, from, "Reads the JSON body");
    if (t[from - 1]?.v === "await") from--;
    while (t[from - 1]?.v === "(" && t[from - 1].pair === to && t[from - 2]?.kind !== "id") {
      from--;
      to++;
    }
    if (member(kind, to)) return;
    if (t[from - 1]?.v === "=") {
      let k = from - 2;
      while (k > s && !["const", "let", "var"].includes(t[k].v) && t[k].v !== ";" && from - k < 60) k = t[k].pair >= 0 && t[k].pair < k ? t[k].pair - 1 : k - 1;
      if (["const", "let", "var"].includes(t[k]?.v)) {
        const target = k + 1;
        if (t[target].kind === "id") return members(kind, t[target].v, to, -1);
        if (t[target].v === "{") {
          for (const name of patternNames(t, target)) name ? add(kind, name[0], target) : unknown(kind, target);
          return;
        }
      }
      // `let body; try { body = await request.json() }`
      if (t[from - 2]?.kind === "id" && [";", "{", "}"].includes(t[from - 3]?.v)) return members(kind, t[from - 2].v, to, -1);
    }
    unknown(kind, from);
  };

  const params = new Set(["searchParams"]);
  if (style === "nextjs") {
    for (let i = s; i < e; i++) {
      if (t[i].v !== "searchParams" || t[i].kind !== "id") continue;
      if (t[i + 1]?.v === ":" && t[i + 2]?.kind === "id") params.add(t[i + 2].v);
      const ends = t[i + 1]?.v === ";" || t[i + 1]?.first;
      if (t[i - 1]?.v !== "." || !ends) continue;
      let k = i;
      while (k > s && t[k].v !== "=" && t[k].v !== ";") k--;
      if (t[k].v === "=" && t[k - 1].kind === "id" && ["const", "let", "var"].includes(t[k - 2]?.v)) params.add(t[k - 1].v);
    }
  }

  for (let i = s; i < e; i++) {
    if (t[i].kind !== "id") continue;
    const { v } = t[i];
    if (style === "nextjs" && params.has(v)) {
      const method = t[i + 1]?.v === "." || t[i + 1]?.v === "?." ? t[i + 2]?.v : null;
      const name = method && t[i + 3]?.v === "(" && t[i + 4]?.kind === "str" ? t[i + 4].v : null;
      if (name !== null && ["get", "getAll", "has"].includes(method!)) {
        add("query", name, i);
        if (method === "getAll") out.ambiguities.push(issue("query_list", "note", `Query parameter ${safeName(name)} accepts several values. Vayro sends one.`, at(mod, i, "Reads a repeated parameter")));
      } else if (method || ["(", ",", "...", "of"].includes(t[i - 1]?.v)) unknown("query", i);
      continue;
    }
    if (v !== request || t[i - 1]?.v === "." || t[i - 1]?.v === "?." || t[i + 1]?.v === ":") continue;
    if (t[i + 1]?.v === "." || t[i + 1]?.v === "?.") {
      const prop = t[i + 2]?.v;
      if (style === "express") {
        if (prop === "query" || prop === "body") consume(prop, i, i + 3);
        else if (prop === "file" || prop === "files") out.ambiguities.push(issue("unsupported_body", "blocks", "The handler reads an uploaded file. Vayro sends JSON only.", at(mod, i, "Reads an upload")));
      } else if (prop === "json" && t[i + 3]?.v === "(") {
        let to = t[i + 3].pair + 1;
        if (t[to]?.v === "." && t[to + 1]?.v === "catch" && t[to + 2]?.v === "(") to = t[to + 2].pair + 1;
        consume("body", i, to);
      } else if (prop === "formData") {
        out.ambiguities.push(issue("unsupported_body", "blocks", "The handler reads form data. Vayro sends JSON only.", at(mod, i, "Reads form data")));
      } else if (["text", "body", "blob", "arrayBuffer", "bytes"].includes(prop)) {
        out.bodyRead ??= at(mod, i, "Reads the raw body");
        out.ambiguities.push(issue("body_unknown", "review", "The handler reads the raw body, so its fields are not known.", at(mod, i, "Reads the raw body")));
      }
      continue;
    }
    // The request itself is handed on. Follow it one call at a time.
    let open = i - 1;
    while (open > s && !(t[open].pair > i)) open = t[open].pair >= 0 && t[open].pair < open ? t[open].pair - 1 : open - 1;
    const alone = (t[i - 1]?.v === "(" || t[i - 1]?.v === ",") && (t[i + 1]?.v === ")" || t[i + 1]?.v === ",");
    if (alone && t[open]?.v === "(" && t[open - 1]?.kind === "id" && depth < 3) {
      const start = t[open - 2]?.v === "." ? open - 3 : open - 1;
      const callee = t[start - 1]?.v === "." || start < 0 ? null : project.expression(mod, start, open);
      const index = splitArgs(t, open + 1, t[open].pair).findIndex((arg) => arg.s <= i && i < arg.e);
      if (callee && findFunction(callee.mod.t, callee.s, callee.e)) {
        readInputs(project, callee, style, out, where, index, depth + 1);
        continue;
      }
    }
    out.ambiguities.push(issue("request_passed_on", "note", "The request is passed to code Vayro did not trace, which may read more inputs.", at(mod, i, "Request passed on")));
  }
}

/** Input names come from source, so keep only what is safe to print. */
export const safeName = (name: string) => name.replace(/[^\w.$-]/g, "?").slice(0, 64);

export function toParameters(inputs: Inputs, method: string, pathNames: string[]): { parameters: Parameter[]; ambiguities: Ambiguity[]; evidence: Evidence[] } {
  const ambiguities = [...inputs.ambiguities];
  const hasBody = method !== "GET" && method !== "DELETE";
  const taken = new Set([...pathNames, "body"]);
  const query = [...inputs.query].filter(([name]) => !taken.has(name));
  const body = [...inputs.body];
  if (hasBody && !inputs.bodyRead) {
    // Untraced code may read a body, and a write sent without one would be wrong.
    for (const [i, item] of ambiguities.entries()) {
      if (["handler_unresolved", "request_destructured", "request_passed_on"].includes(item.code)) ambiguities[i] = { ...item, severity: "review" };
    }
  }
  if (!hasBody && inputs.bodyRead) {
    ambiguities.push(issue("body_not_sent", "review", `The handler reads a body, but Vayro does not send one with ${method}.`, inputs.bodyRead));
  }
  const useBody = hasBody && (body.length > 0 || inputs.bodyRead !== null);
  if (useBody && query.length) {
    ambiguities.push(issue("query_and_body", "review", "The handler reads both a query and a body. Vayro sends one or the other, so the query parameters were left out.", query[0][1]));
  }
  if (query.length || (useBody && body.length)) {
    ambiguities.push(issue("inputs_inferred", "note", "Input names were read from the handler. Types and required inputs were not, so check them.", (query[0] ?? body[0])[1]));
  }
  const parameters: Parameter[] = pathNames.map((name) => ({ name, in: "path", required: true, schema: { type: "string" } }));
  if (useBody) parameters.push(...body.map(([name]): Parameter => ({ name, in: "body", required: false, schema: {} })));
  else parameters.push(...query.map(([name]): Parameter => ({ name, in: "query", required: false, schema: { type: "string" } })));
  return { parameters, ambiguities, evidence: [...(useBody ? body : query)].map(([, evidence]) => evidence) };
}

/** Request headers that look like sign-in. Outgoing headers are not matched. */
export function jsAuthHints(mod: Module): AuthHint[] {
  const { t } = mod;
  const hints: AuthHint[] = [];
  for (let i = 1; i < t.length; i++) {
    const header = t[i].v.toLowerCase();
    if (!["authorization", "x-api-key", "api-key"].includes(header)) continue;
    const viaMember = t[i].kind === "id" && t[i - 1].v.endsWith(".") && t[i - 2]?.v === "headers";
    const viaIndex = t[i].kind === "str" && t[i - 1].v === "[" && t[i - 2]?.v === "headers";
    const viaCall = t[i].kind === "str" && t[i - 1].v === "(" && ["get", "header"].includes(t[i - 2]?.v) &&
      (/^(?:headers|req|request|\))$/.test(t[i - 4]?.v ?? ""));
    if (t[viaIndex ? i + 2 : i + 1]?.v === "=") continue;
    if (viaMember || viaIndex || viaCall) {
      const name = header === "authorization" ? "Authorization" : header;
      hints.push({ file: mod.file, line: t[i].line, header: name, what: `Reads the ${name} request header` });
    }
  }
  return hints;
}

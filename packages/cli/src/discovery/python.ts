import { findTop, LexError, lexPy, splitArgs, type Range, type Token } from "./lex";
import type { Evidence } from "./types";

export type Statement = Range & { col: number };
export type PyValue = Range & { mod: PyModule };
export type PyFunction = { kind: "function"; mod: PyModule; name: string; line: number; params: Range; doc: string | null };
export type PyClass = { kind: "class"; mod: PyModule; name: string; line: number; bases: Range[]; body: Statement[] };
type Assigned = { kind: "value" } & Range;
type Decl = PyFunction | PyClass | Assigned;
type Import = { module: string; name: string | null };
export type Decorated = { at: Range; fn: PyFunction };
export type PyModule = {
  file: string;
  t: Token[];
  imports: Map<string, Import>;
  /** null when a name is bound more than once. */
  decls: Map<string, Decl | null>;
  decorated: Decorated[];
};
export type Resolved = PyFunction | PyClass | ({ kind: "value" } & PyValue) | { kind: "external"; name: string };

function parse(file: string, text: string): PyModule {
  const t = lexPy(text);
  const mod: PyModule = { file, t, imports: new Map(), decls: new Map(), decorated: [] };
  const statements: Statement[] = [];
  for (let i = 0, s = 0; i < t.length; i++) {
    if (t[i].pair > i) i = t[i].pair;
    else if (t[i].kind === "nl" || t[i].v === ";") {
      if (i > s) statements.push({ s, e: i, col: t[s].col });
      s = i + 1;
    }
  }
  // Module-level names win over names inside functions.
  const level = new Map<string, number>();
  const declare = (name: string, decl: Decl, col: number) => {
    const rank = Math.min(col, 1);
    const seen = level.get(name);
    if (seen !== undefined && seen < rank) return;
    mod.decls.set(name, seen === rank ? null : decl);
    level.set(name, rank);
  };

  let pending: Range[] = [];
  // Members of a class are not names in the module.
  let classCol = -1;
  statements.forEach(({ s, e, col }, index) => {
    if (classCol >= 0 && col <= classCol) classCol = -1;
    if (t[s].v === "@") {
      pending.push({ s: s + 1, e });
      return;
    }
    const decorators = pending;
    pending = [];
    const head = t[s].v === "async" ? s + 1 : s;
    if (t[head].kind === "id" && t[head].v === "def" && t[head + 1]?.kind === "id") {
      const open = t[head + 2]?.v === "[" ? t[head + 2].pair + 1 : head + 2;
      if (t[open]?.v !== "(") return;
      const colon = findTop(t, open, e, ":");
      const next = colon === e - 1 ? statements[index + 1] : undefined;
      const doc = next && next.col > col && t[next.s].kind === "str" && next.e === next.s + 1 ? t[next.s].v : null;
      const fn: PyFunction = { kind: "function", mod, name: t[head + 1].v, line: t[head].line, params: { s: open + 1, e: t[open].pair }, doc };
      if (classCol < 0) declare(fn.name, fn, col);
      for (const at of decorators) mod.decorated.push({ at, fn });
    } else if (t[s].v === "class" && t[s + 1]?.kind === "id") {
      const body: Statement[] = [];
      for (let k = index + 1; k < statements.length && statements[k].col > col; k++) {
        if (!body.length || statements[k].col === body[0].col) body.push(statements[k]);
      }
      const bases = t[s + 2]?.v === "(" ? splitArgs(t, s + 3, t[s + 2].pair) : [];
      if (classCol < 0) {
        declare(t[s + 1].v, { kind: "class", mod, name: t[s + 1].v, line: t[s].line, bases, body }, col);
        classCol = col;
      }
    } else if (t[s].v === "from") {
      let i = s + 1;
      let module = "";
      while (i < e && t[i].v !== "import") module += t[i++].v;
      const list = t[i + 1]?.v === "(" ? splitArgs(t, i + 2, t[i + 1].pair) : splitArgs(t, i + 1, e);
      for (const part of list) {
        if (t[part.s].kind !== "id") continue;
        mod.imports.set(t[part.s + 1]?.v === "as" && part.s + 2 < part.e ? t[part.s + 2].v : t[part.s].v, { module, name: t[part.s].v });
      }
    } else if (t[s].v === "import") {
      for (const part of splitArgs(t, s + 1, e)) {
        const as = t.findIndex((token, k) => k > part.s && k < part.e && token.v === "as");
        const module = t.slice(part.s, as < 0 ? part.e : as).map((token) => token.v).join("");
        // `import a.b` binds `a`; only the full dotted name is followed.
        mod.imports.set(as < 0 ? module : t[as + 1].v, { module, name: null });
      }
    } else if (classCol < 0 && t[s].kind === "id" && (t[s + 1]?.v === "=" || t[s + 1]?.v === ":")) {
      const eq = findTop(t, s + 1, e, "=");
      if (eq > 0 && eq < e - 1) declare(t[s].v, { kind: "value", s: eq + 1, e }, col);
    }
  });
  return mod;
}

export class PyProject {
  private readonly cache = new Map<string, PyModule | null>();
  readonly unparsed: Evidence[] = [];
  private steps = 0;
  /** Types read for the current route. Models that nest models can grow exponentially. */
  types = 0;
  constructor(readonly files: Map<string, string>) {}

  module(file: string): PyModule | null {
    const cached = this.cache.get(file);
    if (cached !== undefined) return cached;
    let mod: PyModule | null = null;
    const text = this.files.get(file);
    if (text !== undefined) {
      try {
        mod = parse(file, text);
      } catch (error) {
        this.unparsed.push({ file, line: error instanceof LexError ? error.line : 1, what: "Syntax Vayro could not read" });
      }
    }
    this.cache.set(file, mod);
    return mod;
  }

  /** Finds a module file. Absolute imports are tried from each folder above the importing file. */
  private locate(from: string, module: string): string | null {
    const dir = from.split("/").slice(0, -1);
    const dots = /^\.*/.exec(module)![0].length;
    const names = module.slice(dots).split(".").filter(Boolean);
    const tries = dots ? (dots - 1 <= dir.length ? [dir.slice(0, dir.length - dots + 1)] : [])
      : dir.map((_, i) => dir.slice(0, dir.length - i)).concat([[]]);
    for (const base of tries) {
      const path = [...base, ...names].join("/");
      if (names.length && this.files.has(`${path}.py`)) return `${path}.py`;
      const init = path ? `${path}/__init__.py` : "__init__.py";
      if (this.files.has(init)) return init;
    }
    return null;
  }

  private submodule(from: string, module: string, name: string): string | null {
    return this.locate(from, module.endsWith(".") || !module ? module + name : `${module}.${name}`);
  }

  /** Follows a dotted name. External libraries come back by their full name. */
  resolve(mod: PyModule, dotted: string[], depth = 0): Resolved | null {
    if (depth > 12 || !dotted.length) return null;
    for (let n = dotted.length; n > 0; n--) {
      const from = mod.imports.get(dotted.slice(0, n).join("."));
      if (!from) continue;
      const rest = dotted.slice(n);
      if (mod.decls.has(dotted[0])) return null;
      const file = from.name === null ? this.locate(mod.file, from.module) : this.submodule(mod.file, from.module, from.name);
      if (file && rest.length) {
        const next = this.module(file);
        return next && this.resolve(next, rest, depth + 1);
      }
      if (from.name !== null) {
        const parent = this.locate(mod.file, from.module);
        const next = parent && parent !== mod.file ? this.module(parent) : null;
        if (next) return this.resolve(next, [from.name, ...rest], depth + 1);
        if (file || from.module.startsWith(".")) return null;
      }
      return { kind: "external", name: [from.module, ...(from.name === null ? [] : [from.name]), ...rest].join(".") };
    }
    const decl = mod.decls.get(dotted[0]);
    if (!decl || dotted.length > 1) return null;
    if (decl.kind !== "value") return decl;
    const alias = this.dotted(mod, decl.s, decl.e);
    if (alias && alias[0] !== dotted[0]) return this.resolve(mod, alias, depth + 1) ?? { ...decl, mod };
    return { ...decl, mod };
  }

  /** ["a", "b"] when the range is exactly `a.b`. */
  dotted(mod: PyModule, s: number, e: number): string[] | null {
    const out: string[] = [];
    for (let i = s; i < e; i += 2) {
      if (mod.t[i].kind !== "id" || (i + 1 < e && (mod.t[i + 1].v !== "." || i + 2 >= e))) return null;
      out.push(mod.t[i].v);
    }
    return out.length ? out : null;
  }

  /** The callee and arguments when the range is exactly one call. */
  call(mod: PyModule, s: number, e: number): { callee: string[]; name: string | null; args: Args } | null {
    const { t } = mod;
    if (e <= s || t[e - 1].v !== ")") return null;
    const open = t[e - 1].pair;
    const callee = this.dotted(mod, s, open);
    if (!callee) return null;
    const target = this.resolve(mod, callee);
    return { callee, name: target?.kind === "external" ? target.name : null, args: readArgs(t, open) };
  }

  string(mod: PyModule, s: number, e: number, depth = 0): string | null {
    const { t } = mod;
    // Constants built from constants can grow exponentially.
    if (depth === 0) this.steps = 0;
    if (depth > 8 || e <= s || ++this.steps > 500) return null;
    if (findTop(t, s, e, "+") >= 0) {
      const parts = splitArgs(t, s, e, "+").map((part) => this.string(mod, part.s, part.e, depth + 1));
      return parts.includes(null) ? null : parts.join("");
    }
    if (t.slice(s, e).every((token) => token.kind === "str")) return t.slice(s, e).map((token) => token.v).join("");
    if (t[s].v === "(" && t[s].pair === e - 1) return this.string(mod, s + 1, e - 1, depth + 1);
    const name = this.dotted(mod, s, e);
    const value = name && this.resolve(mod, name);
    return value?.kind === "value" ? this.string(value.mod, value.s, value.e, depth + 1) : null;
  }
}

export type Args = { positional: Range[]; named: Map<string, Range>; unpacked: boolean };
export function readArgs(t: Token[], open: number): Args {
  const out: Args = { positional: [], named: new Map(), unpacked: false };
  for (const part of splitArgs(t, open + 1, t[open].pair)) {
    if (t[part.s].v === "**" || t[part.s].v === "*") out.unpacked = true;
    else if (t[part.s].kind === "id" && t[part.s + 1]?.v === "=" && part.e > part.s + 2) out.named.set(t[part.s].v, { s: part.s + 2, e: part.e });
    else out.positional.push(part);
  }
  return out;
}

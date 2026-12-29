/** Small tokenizers for reading source as data. Nothing is evaluated. */
export type Token = {
  kind: "id" | "str" | "num" | "op" | "regex" | "nl";
  v: string;
  line: number;
  /** First token on its line. */
  first: boolean;
  /** Indentation, for Python statements. */
  col: number;
  /** For an opening bracket, the index of its partner; for a closing one, the index of the opener. */
  pair: number;
};

export class LexError extends Error {
  constructor(readonly line: number) {
    super("Unreadable syntax");
  }
}

const ID = /[\p{ID_Start}$_#][\p{ID_Continue}$\u200c\u200d]*/uy;
const NUM = /(?:0[xXbBoO][\da-fA-F_]+|(?:\d[\d_]*)?\.?\d[\d_]*\.?(?:[eE][+-]?\d+)?)[nj]?/y;
const JS_OP = /=>|\?\.(?!\d)|\.\.\.|\?\?=|&&=|\|\|=|\*\*=|>>>=|<<=|===|!==|\*\*|==|!=|<=|&&|\|\||\?\?|\+\+|--|[+\-*/%&|^]=|[\s\S]/y;
const PY_OP = /\*\*=|\/\/=|\.\.\.|->|:=|\*\*|\/\/|==|!=|<=|>=|[+\-*/%&|^@]=|[\s\S]/y;
const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const REGEX_AFTER = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "await", "yield", "instanceof", "default"]);
const SIMPLE_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0", "\n": "" };

function escapeAt(text: string, i: number): [string, number] {
  const c = text[i + 1];
  const hex = c === "x" ? /^[\da-fA-F]{2}/.exec(text.slice(i + 2, i + 4))
    : c === "u" ? /^(?:\{[\da-fA-F]{1,6}\}|[\da-fA-F]{4})/.exec(text.slice(i + 2, i + 10)) : null;
  if (hex) {
    const code = parseInt(hex[0].replace(/[{}]/g, ""), 16);
    return [code <= 0x10ffff ? String.fromCodePoint(code) : "", i + 2 + hex[0].length];
  }
  return [SIMPLE_ESCAPES[c] ?? c ?? "", i + 2];
}

class Builder {
  readonly tokens: Token[] = [];
  readonly stack: number[] = [];
  line = 1;
  lineStart = 0;
  private lastLine = 0;
  push(kind: Token["kind"], v: string, at: number, line = this.line): number {
    this.tokens.push({ kind, v, line, first: line !== this.lastLine, col: at - this.lineStart, pair: -1 });
    this.lastLine = line;
    return this.tokens.length - 1;
  }
  open(v: string, at: number) {
    this.stack.push(this.push("op", v, at));
  }
  close(v: string, at: number, opener: string) {
    const from = this.stack.pop();
    if (from === undefined || this.tokens[from].v !== opener) throw new LexError(this.line);
    const to = this.push("op", v, at);
    this.tokens[from].pair = to;
    this.tokens[to].pair = from;
  }
  newline(at: number) {
    this.line++;
    this.lineStart = at + 1;
  }
  countLines(text: string, from: number, to: number) {
    for (let i = from; i < to; i++) if (text[i] === "\n") this.newline(i);
  }
  finish(): Token[] {
    if (this.stack.length) throw new LexError(this.tokens[this.stack[this.stack.length - 1]].line);
    return this.tokens;
  }
}

function match(pattern: RegExp, text: string, at: number): string | null {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] || null;
}

export function lexJs(text: string): Token[] {
  const out = new Builder();
  const { tokens, stack } = out;
  let i = text.startsWith("#!") ? Math.max(text.indexOf("\n"), 0) : 0;

  // Reads template text from i up to the closing backtick or the next ${.
  const template = () => {
    const from = i;
    const line = out.line;
    let value = "";
    for (;;) {
      if (i >= text.length) throw new LexError(line);
      if (text[i] === "`") {
        const plain = tokens[tokens.length - 1].v === "`" && tokens[tokens.length - 1].pair < 0 && stack[stack.length - 1] === tokens.length - 1;
        if (plain) {
          // No substitutions: an ordinary string.
          stack.pop();
          const opener = tokens.pop()!;
          out.countLines(text, from, i);
          tokens.push({ ...opener, kind: "str", v: value });
        } else {
          if (value) out.push("str", value, from, line);
          out.countLines(text, from, i);
          out.close("`", i, "`");
        }
        i++;
        return;
      }
      if (text[i] === "$" && text[i + 1] === "{") {
        if (value) out.push("str", value, from, line);
        out.countLines(text, from, i);
        out.open("${", i);
        i += 2;
        return;
      }
      if (text[i] === "\\") {
        const [c, next] = escapeAt(text, i);
        value += c;
        i = next;
      } else value += text[i++];
    }
  };

  while (i < text.length) {
    const c = text[i];
    if (c === "\n") {
      out.newline(i++);
    } else if (/\s|\ufeff/.test(c)) {
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      i = text.indexOf("\n", i);
      if (i < 0) break;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new LexError(out.line);
      out.countLines(text, i, end);
      i = end + 2;
    } else if (c === '"' || c === "'") {
      const at = i++;
      const line = out.line;
      let value = "";
      while (text[i] !== c) {
        if (i >= text.length || text[i] === "\n") throw new LexError(line);
        if (text[i] === "\\") {
          if (text[i + 1] === "\n") out.newline(i + 1);
          const [part, next] = escapeAt(text, i);
          value += part;
          i = next;
        } else value += text[i++];
      }
      i++;
      out.push("str", value, at, line);
    } else if (c === "`") {
      out.open("`", i++);
      template();
    } else if (c === "}" && tokens[stack[stack.length - 1]]?.v === "${") {
      out.close("}", i++, "${");
      template();
    } else if (c === "/" && regexAllowed(tokens)) {
      const at = i++;
      let inClass = false;
      while (text[i] !== "/" || inClass) {
        if (i >= text.length || text[i] === "\n") throw new LexError(out.line);
        if (text[i] === "\\") i++;
        else if (text[i] === "[") inClass = true;
        else if (text[i] === "]") inClass = false;
        i++;
      }
      i++;
      while (/[a-z]/.test(text[i] ?? "")) i++;
      out.push("regex", "", at);
    } else {
      i = common(text, i, out, JS_OP);
    }
  }
  return out.finish();
}

function common(text: string, i: number, out: Builder, ops: RegExp): number {
  const id = match(ID, text, i);
  if (id) {
    out.push("id", id, i);
    return i + id.length;
  }
  if (/\d/.test(text[i]) || (text[i] === "." && /\d/.test(text[i + 1] ?? ""))) {
    const num = match(NUM, text, i) ?? text[i];
    out.push("num", num, i);
    return i + num.length;
  }
  const op = match(ops, text, i) ?? text[i];
  if (op === "(" || op === "[" || op === "{") out.open(op, i);
  else if (CLOSERS[op]) out.close(op, i, CLOSERS[op]);
  else out.push("op", op, i);
  return i + op.length;
}

function regexAllowed(tokens: Token[]): boolean {
  const last = tokens[tokens.length - 1];
  if (!last) return true;
  if (last.kind === "id") return REGEX_AFTER.has(last.v) && tokens[tokens.length - 2]?.v !== ".";
  if (last.kind !== "op") return false;
  if (last.v === ")") return /^(?:if|while|for|with)$/.test(tokens[last.pair - 1]?.v ?? "");
  return last.v !== "]" && last.v !== "}" && last.v !== "`" && last.v !== "++" && last.v !== "--";
}

const PY_STRING = /([rRbBuUfFtT]{0,2})("""|'''|"|')/y;

export function lexPy(text: string): Token[] {
  const out = new Builder();
  const { tokens, stack } = out;
  let i = text.startsWith("\ufeff") ? 1 : 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "\n") {
      if (!stack.length && tokens.length && tokens[tokens.length - 1].kind !== "nl") out.push("nl", "\n", i);
      out.newline(i++);
      continue;
    }
    if (c === "\\" && /^\\\r?\n/.test(text.slice(i, i + 3))) {
      const at = text.indexOf("\n", i);
      out.newline(at);
      i = at + 1;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "#") {
      i = text.indexOf("\n", i);
      if (i < 0) break;
      continue;
    }
    PY_STRING.lastIndex = i;
    const quote = PY_STRING.exec(text);
    if (quote) {
      const [, prefix, mark] = quote;
      const at = i;
      const col = at - out.lineStart;
      const line = out.line;
      const raw = /r/i.test(prefix);
      let value = "";
      i += quote[0].length;
      while (!text.startsWith(mark, i)) {
        if (i >= text.length || (mark.length === 1 && text[i] === "\n")) throw new LexError(line);
        if (text[i] === "\\") {
          const [part, next] = escapeAt(text, i);
          value += raw ? text.slice(i, i + 2) : part;
          i = raw ? i + 2 : next;
        } else value += text[i++];
      }
      i += mark.length;
      const index = out.push(/[bft]/i.test(prefix) && (/b/i.test(prefix) || /[{}]/.test(value)) ? "regex" : "str", value, at, line);
      tokens[index].col = col;
      out.countLines(text, at, i);
      continue;
    }
    i = common(text, i, out, PY_OP);
  }
  if (tokens.length && tokens[tokens.length - 1].kind !== "nl") out.push("nl", "\n", i);
  return out.finish();
}

export type Range = { s: number; e: number };

/** Splits [s, e) on commas outside brackets. Empty parts are dropped. */
export function splitArgs(t: Token[], s: number, e: number, separator = ","): Range[] {
  const out: Range[] = [];
  let from = s;
  for (let i = s; i < e; i++) {
    if (t[i].pair > i) i = t[i].pair;
    else if (t[i].kind === "op" && t[i].v === separator) {
      if (i > from) out.push({ s: from, e: i });
      from = i + 1;
    }
  }
  if (e > from) out.push({ s: from, e });
  return out;
}

export function findTop(t: Token[], s: number, e: number, v: string): number {
  for (let i = s; i < e; i++) {
    if (t[i].kind === "op" && t[i].v === v) return i;
    if (t[i].pair > i) i = t[i].pair;
  }
  return -1;
}

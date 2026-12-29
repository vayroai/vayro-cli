import { indentOf } from "./edit";
import { isObject } from "./safe";

/**
 * Changes one member of an object in JSON text and leaves every other character as it was. For files that
 * belong to someone else, where writing back the parsed value would reformat them.
 */

const TOKEN = /"(?:[^"\\]+|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g;

/**
 * Whether parsing kept everything the text says. False for repeated keys, of which only the last survives,
 * for numbers JavaScript cannot hold or writes differently, and for bytes that were not UTF-8.
 */
export const isExact = (text: string, value: unknown) =>
  !text.includes("\uFFFD") && (text.match(TOKEN) ?? []).join("") === JSON.stringify(value);

type Member = { key: string; start: number; value: number; end: number };

/** Where the members of the object that opens at `open` are. The text must be valid JSON. */
function scan(text: string, open: number): { members: Member[]; close: number } {
  const members: Member[] = [];
  let depth = 0, end = open, member: Member | null = null;
  for (const match of text.slice(open).matchAll(TOKEN)) {
    const at = open + match.index, token = match[0];
    const closing = token === "}" || token === "]";
    if (closing) depth--;
    if (member && (depth === 0 || (depth === 1 && token === ","))) {
      members.push({ ...member, end });
      member = null;
    } else if (depth === 1 && !closing && token !== ",") {
      if (!member) member = { key: JSON.parse(token), start: at, value: -1, end: -1 };
      else if (token !== ":" && member.value < 0) member.value = at;
    }
    if (closing && depth === 0) return { members, close: at };
    if (token === "{" || token === "[") depth++;
    end = at + token.length;
  }
  throw new Error("Not a JSON object");
}

function openingOf(text: string, path: string[]): number {
  return path.reduce((open, key) => scan(text, open).members.find((member) => member.key === key)!.value, text.indexOf("{"));
}

/** Indentation of the line that holds this position, and whether nothing else comes before it there. */
function lineAt(text: string, at: number): { indent: string; first: boolean } {
  const before = text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
  const indent = /^[ \t]*/.exec(before)![0];
  return { indent, first: indent === before };
}

/** Sets `key` in the object at `path`. A new member goes last. */
export function setMember(text: string, path: string[], key: string, value: unknown): string {
  const open = openingOf(text, path);
  const { members, close } = scan(text, open);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const unit = indentOf(text);
  const step = typeof unit === "string" ? unit : " ".repeat(unit);
  const print = (indent: string) => JSON.stringify(value, null, step).replaceAll("\n", eol + indent);
  const label = `${JSON.stringify(key)}: `;

  const existing = members.find((member) => member.key === key);
  if (existing) {
    const { indent, first } = lineAt(text, existing.start);
    return text.slice(0, existing.value) + (first ? print(indent) : JSON.stringify(value)) + text.slice(existing.end);
  }
  const last = members.at(-1);
  if (!last) {
    const { indent } = lineAt(text, open);
    return `${text.slice(0, open + 1)}${eol}${indent}${step}${label}${print(indent + step)}${eol}${indent}${text.slice(close)}`;
  }
  const { indent, first } = lineAt(text, last.start);
  return `${text.slice(0, last.end)},${first ? `${eol}${indent}${label}${print(indent)}` : ` ${label}${JSON.stringify(value)}`}${text.slice(last.end)}`;
}

/** Takes `key` out of the object at `path`, with the comma that belonged to it. */
export function removeMember(text: string, path: string[], key: string): string {
  const open = openingOf(text, path);
  const { members, close } = scan(text, open);
  const at = members.findIndex((member) => member.key === key);
  if (at < 0) return text;
  if (members.length === 1) return text.slice(0, open + 1) + text.slice(close);
  return at === members.length - 1 ? text.slice(0, members[at - 1].end) + text.slice(members[at].end)
    : text.slice(0, members[at].start) + text.slice(members[at + 1].start);
}

/** The parsed object, or null when the text is not one. */
export function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

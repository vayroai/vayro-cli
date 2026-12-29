import { canonicalJson, sha256Hex } from "../../canonical";
import { publicUrlProblem } from "../../validate";
import { addSecret, buildDraft, hasMarkerChars, looksSecret, Unsupported, type Context } from "../request";
import type { Evidence, SourceDocument } from "./types";

const MAX_DOCUMENTS = 50;
const MAX_CHARACTERS = 1_000_000;
const MAX_LINE = 5_000;
const INVISIBLE = /[\u200b-\u200f\u2060-\u2064\ufeff]|\udb40[\udc00-\udc7f]/g;

export type PreparedDocument = { id: string; lines: string[] };

/** Checks the documents and removes text that a person reading them would not see. */
export function prepareDocuments(input: unknown, context: Context): PreparedDocument[] {
  if (!Array.isArray(input) || !input.length) throw new Unsupported("Provide at least one document.", "documents");
  if (input.length > MAX_DOCUMENTS) throw new Unsupported(`Provide at most ${MAX_DOCUMENTS} documents.`, "documents");
  const ids = new Set<string>();
  let characters = 0;
  return input.map((document: SourceDocument, i) => {
    const at = `documents[${i}]`;
    if (typeof document?.id !== "string" || typeof document.text !== "string") {
      throw new Unsupported("Must have an id and text.", at);
    }
    const { id, text } = document;
    if (!/^[\w .()/@+-]{1,200}$/.test(id) || looksSecret(id)) {
      throw new Unsupported("Must be a plain label such as a file name, not a URL.", `${at}.id`);
    }
    if (ids.has(id)) throw new Unsupported("Duplicate document id.", `${at}.id`);
    ids.add(id);
    characters += text.length;
    if (characters > MAX_CHARACTERS) throw new Unsupported("The documents are too large. Import the relevant pages only.", "documents");
    if (hasMarkerChars(text) || text.includes("\0")) throw new Unsupported("Contains unsupported characters.", at);
    const lines = hideComments(text.replace(INVISIBLE, "")).split(/\r\n|\n|\r/);
    if (lines.some((line) => line.length > MAX_LINE)) {
      throw new Unsupported(`Has a line longer than ${MAX_LINE} characters. Provide Markdown or plain text, not minified HTML.`, at);
    }
    lines.forEach((line) => collectSecrets(line, context));
    return { id, lines };
  });
}

/** Blanks HTML comments and keeps the line numbers. */
function hideComments(text: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const start = text.indexOf("<!--", at);
    if (start === -1) return out + text.slice(at);
    const end = text.indexOf("-->", start + 4);
    const comment = text.slice(start, end === -1 ? undefined : end + 3);
    out += text.slice(at, start) + comment.replace(/[^\r\n]+/g, "");
    if (end === -1) return out;
    at = end + 3;
  }
}

/** Remembers sample credentials so they are redacted wherever they recur. */
function collectSecrets(line: string, context: Context) {
  const pattern = /(?:authorization|key|token|secret|password)["'`]?\s*[:=]\s*["'`]?(?:(?:bearer|basic|token)\s+)?([\w.~+/=-]{8,})/gi;
  for (const [, value] of line.matchAll(pattern)) if (/\d/.test(value)) addSecret(context, value);
}

/** Runs free text through the redaction the request importers already use. */
export function cleanText(text: string, context: Context): string {
  const draft = buildDraft({
    at: "", method: "GET", url: "https://example.com/", headers: [], credentials: [], warnings: [],
    query: [{ name: "text", value: "", description: text }],
  }, context);
  return draft.tool.parameters[0].description ?? "";
}

/** Text aimed at the assistant rather than describing the API. */
export function looksLikeInstructions(text: string): boolean {
  return /\b(?:ignore|disregard|forget|override)\b.{0,40}\b(?:previous|prior|above|earlier|system|instructions?)\b|\bsystem prompt\b|\b(?:do not|don't|never) (?:tell|inform|mention)\b.{0,30}\buser\b|<\/?(?:system|instructions?|important)>/i.test(text);
}

/** Finds a quotation, ignoring differences in whitespace. */
export function locateQuote(documents: PreparedDocument[], source: string, quote: string): Evidence | null {
  const document = documents.find((d) => d.id === source);
  const wanted = quote.trim().replace(/\s+/g, " ");
  if (!document || wanted.length < 4) return null;
  const starts: number[] = [];
  let text = "";
  for (const line of document.lines) {
    starts.push(text.length);
    const flat = line.trim().replace(/\s+/g, " ");
    if (flat) text += `${flat} `;
  }
  const at = text.indexOf(wanted);
  if (at === -1) return null;
  const lineOf = (offset: number) => {
    let line = starts.length;
    while (line > 1 && starts[line - 1] > offset) line--;
    return line;
  };
  return { source, startLine: lineOf(at), endLine: lineOf(at + wanted.length - 1) };
}

export function checkBaseUrl(value: unknown, path: string): string {
  const problem = publicUrlProblem(value);
  if (problem) throw new Unsupported(problem, path);
  return (value as string).replace(/\/+$/, "");
}

/** Identifies exactly what a person was shown. */
export function reviewDigest(value: unknown): Promise<string> {
  // Through JSON first, so absent and undefined fields hash the same.
  return sha256Hex(canonicalJson(JSON.parse(JSON.stringify(value))));
}

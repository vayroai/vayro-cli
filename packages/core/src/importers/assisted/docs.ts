import type { Auth, Issue } from "../../types";
import { publicUrlProblem } from "../../validate";
import { importCurl } from "../curl";
import { isCredentialName, newContext, Unsupported, type Context } from "../request";
import { assemble, type Candidate, type CandidateParameter, type Sourced } from "./assemble";
import { prepareDocuments, type PreparedDocument } from "./source";
import type { AssistedResult, DocsInput, Evidence } from "./types";

type Found<T> = { value: T; evidence: Evidence };
type Findings = {
  candidates: Candidate[];
  baseUrls: Found<string>[];
  origins: Found<string>[];
  auths: Found<Auth>[];
  notes: Set<string>;
  title?: Found<string>;
  warnings: Issue[];
  skipped: Issue[];
};

const METHOD = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS";
const TARGET = "(?:https?://|/)[^\\s`|*\"')\\]]*";
const LINE_OPERATION = new RegExp(`^[\\s>*_+\`-]*(?:\\d+[.)][\\s*_\`]+)?(${METHOD})[\\s\`*_:]+(${TARGET})`);
const INLINE_OPERATION = new RegExp(`(?:^|[\\s\`*(:])(${METHOD})[\\s\`*_:]+(${TARGET})`);
const ONLY_METHOD = new RegExp(`^(?:${METHOD})$`);
const ONLY_TARGET = new RegExp(`^${TARGET}$`);
const MAX_CURL_LINES = 200;

/** Markdown decoration and link targets are not content. */
const plain = (text: string) => text
  .replace(/!?\[([^\[\]]*)\]\([^()]*\)/g, "$1")
  .replace(/<\/?[a-z][^<>]*>/gi, " ")
  .replace(/`|\*\*|__/g, "")
  .replace(/\s+/g, " ")
  .trim();
const trimTarget = (target: string) => target.replace(/[.,;:]+$/, "");

function cells(line: string): string[] | null {
  if (!line.trim().startsWith("|") && !/\S\s*\|\s*\S/.test(line)) return null;
  return line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
}
const isRule = (line: string | undefined) => line !== undefined && line.includes("-") && line.includes("|") && /^[\s|:-]+$/.test(line);

function readOperation(line: string, kind: "heading" | "row" | "line"): { method: string; target: string; before: string; after: string } | null {
  if (kind === "row") {
    const row = cells(line)!;
    const method = row.findIndex((c) => ONLY_METHOD.test(plain(c)));
    const target = row.findIndex((c) => ONLY_TARGET.test(c.replace(/^[`*]+|[`*]+$/g, "")));
    if (method !== -1 && target !== -1) {
      const rest = row.filter((c, i) => i !== method && i !== target && /[a-z]/i.test(c));
      return {
        method: plain(row[method]), target: trimTarget(row[target].replace(/^[`*]+|[`*]+$/g, "")),
        before: "", after: rest.at(-1) ?? "",
      };
    }
  }
  const match = (kind === "line" ? LINE_OPERATION : INLINE_OPERATION).exec(line);
  if (!match) return null;
  return {
    method: match[1], target: trimTarget(match[2]),
    before: line.slice(0, match.index),
    after: kind === "row" ? cells(line)!.slice(1).filter((c) => !c.includes(match[2])).at(-1) ?? "" : line.slice(match.index + match[0].length),
  };
}

function readType(text: string): Record<string, unknown> | undefined {
  const type = text.toLowerCase().replace(/\b(?:required|optional)\b/g, "").replace(/[(),]/g, " ").trim();
  const list = /^(?:array|list)\s*(?:of\s+|<)(\w+)>?$/.exec(type)?.[1] ?? /^(\w+)\[\]$/.exec(type)?.[1];
  if (list) {
    const items = readType(list) ?? readType(list.replace(/s$/, ""));
    return items && { type: "array", items };
  }
  if (/^(?:string|str|text)$/.test(type)) return { type: "string" };
  if (/^(?:int|integer|int32|int64|long)$/.test(type)) return { type: "integer" };
  if (/^(?:number|float|double|decimal)$/.test(type)) return { type: "number" };
  if (/^bool(?:ean)?$/.test(type)) return { type: "boolean" };
  if (type === "object") return { type: "object" };
  if (type === "date") return { type: "string", format: "date" };
  if (/^(?:date-?time|timestamp)$/.test(type)) return { type: "string", format: "date-time" };
  if (/^(?:uuid|email|uri|url)$/.test(type)) return { type: "string", format: type === "url" ? "uri" : type };
  return undefined;
}

function readLocation(text: string): CandidateParameter["in"] {
  const word = /\b(path|query|url|body|payload|json|header|cookie)\b/i.exec(text)?.[1].toLowerCase();
  if (!word) return undefined;
  if (word === "payload" || word === "json") return "body";
  // "URL parameters" can mean either, so leave it to the placeholder check.
  return word === "url" ? undefined : word as CandidateParameter["in"];
}

const requiredWord = (text: string) => {
  const word = /\b(not required|required|optional)\b/i.exec(text)?.[1].toLowerCase();
  return word === undefined ? undefined : word === "required";
};
function readRequired(text: string): boolean | undefined {
  if (/^(?:yes|y|true|required|✓|✔|✅|x)$/i.test(text)) return true;
  if (/^(?:no|n|false|optional|-|—|❌|✗)$/i.test(text)) return false;
  return requiredWord(text);
}

/** Labels such as "Response fields" describe output, which is not an argument. */
const isOutput = (label: string) => /\b(?:response|returns?|errors?|status|webhooks?|events?|example)\b/i.test(label);

function parameter(name: string, evidence: Evidence, parts: { type?: string; in?: string; required?: string; description?: string }, label: string): CandidateParameter {
  const type = plain(parts.type ?? "");
  const description = plain(parts.description ?? "");
  const schema = readType(type);
  return {
    name: plain(name).replace(/\*$/, "").replace(/\s*\((?:required|optional)\)$/i, "").trim(),
    in: readLocation(parts.in ?? "") ?? readLocation(label),
    required: readRequired(plain(parts.required ?? "")) ?? requiredWord(type) ??
      requiredWord(/^\W*(?:not required|required|optional)\b/i.exec(description)?.[0] ?? "") ??
      (/\*$|\(required\)/i.test(plain(name)) ? true : undefined),
    schema, description: description || undefined,
    origin: "documented", evidence: [evidence],
    ...(type && !schema && !/^(?:required|optional)$/i.test(type) ? { note: "The stated type was not recognised." } : {}),
  };
}

/** Reads one command, which may span lines through escapes or an open quote. */
function readCommand(lines: string[], start: number): { text: string; end: number } {
  let quote = "";
  for (let i = start; i < lines.length && i - start < MAX_CURL_LINES; i++) {
    let escaped = false;
    for (const char of lines[i]) {
      if (escaped) escaped = false;
      else if (char === "\\" && quote !== "'") escaped = true;
      else if (quote) quote = char === quote ? "" : quote;
      else if (char === "'" || char === '"') quote = char;
    }
    if (!quote && !escaped) return { text: lines.slice(start, i + 1).join("\n"), end: i };
  }
  return { text: lines[start], end: start };
}

function readCurl(text: string, evidence: Evidence, at: string, found: Findings) {
  const result = importCurl(text.trim());
  if (!result.ok) {
    found.skipped.push({ path: at, message: `Skipped a cURL sample: ${result.errors[0].message}` });
    return;
  }
  const { upstream, tools: [tool] } = result.config;
  found.origins.push({ value: upstream.baseUrl, evidence });
  if (upstream.auth.mode !== "none") found.auths.push({ value: upstream.auth, evidence });
  found.warnings.push(...result.warnings
    .filter((w) => /Cookies|header was removed|record ID/.test(w.message))
    .map((w) => ({ path: at, message: w.message })));
  found.candidates.push({
    at, method: tool.method, target: upstream.baseUrl + tool.path, origin: "example", evidence: [evidence],
    parameters: tool.parameters.map((p) => ({ ...p, origin: "example", evidence: [evidence] })),
  });
}

function readAuth(line: string, evidence: Evidence, found: Findings) {
  const add = (header: string, scheme?: string) => {
    const secretRef = `UPSTREAM_${header.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
    found.auths.push({ value: { mode: "static", header, ...(scheme ? { scheme } : {}), secretRef }, evidence });
  };
  const scheme = /\bauthorization["'`]?\s*:\s*["'`]?(bearer|basic|token)\b/i.exec(line)?.[1];
  if (scheme) add("Authorization", scheme[0].toUpperCase() + scheme.slice(1).toLowerCase());
  for (const [header] of line.matchAll(/\bX-[A-Za-z]+(?:-[A-Za-z]+)*\b/gi)) {
    if (isCredentialName(header) && !/csrf|xsrf/i.test(header)) add(header);
  }
  if (/\boauth\s?2/i.test(line)) {
    found.notes.add("The docs mention OAuth 2.0. A static credential makes every user share one account; use passthrough for individual access.");
  }
}

type Section = {
  candidate: Candidate;
  level: number;
  /** Text under the heading, before the operation line. */
  intro: string;
  own: boolean;
};

function readDocument({ id, lines }: PreparedDocument, found: Findings) {
  let section: Section | null = null;
  let fence = "";
  let heading = { text: "", level: 0, operations: new Set<string>() };
  let intro = "";
  let label = "";
  let paragraph: string[] = [];
  let baseUrlLines = 0;
  let table: Record<string, number> | null = null;

  const endParagraph = () => {
    const text = plain(paragraph.join(" "));
    paragraph = [];
    if (!text || isOutput(label)) return;
    if (!section) intro ||= text;
    else if (!section.own) {
      section.candidate.description = text;
      section.own = true;
    }
  };
  const endSection = () => {
    endParagraph();
    if (section && !section.own && section.intro) section.candidate.description = section.intro;
    section = null;
  };
  const startOperation = (line: string, evidence: Evidence, at: string, kind: "heading" | "row" | "line", level: number) => {
    const operation = readOperation(line, kind);
    if (!operation) return false;
    if (/^(?:HEAD|OPTIONS)$/.test(operation.method)) {
      found.skipped.push({ path: at, message: `Skipped: ${operation.method} operations are not supported.` });
      return true;
    }
    endSection();
    const { method, target } = operation;
    const origin = /^https:\/\/[^/?#]+/i.exec(target)?.[0];
    if (origin && !publicUrlProblem(origin)) found.origins.push({ value: origin, evidence });
    // A heading over several operations is a group name, not a title.
    heading.operations.add(`${method} ${target}`);
    const first = heading.operations.size === 1;
    const own = plain(operation.before).replace(/[^\p{L}\p{N})]+$/u, "").replace(/^[#\s\d.)]+/, "");
    const after = plain(operation.after).replace(/^HTTP\/[\d.]+/, "").replace(/^[^\p{L}\p{N}]+/u, "");
    const title = kind === "heading" ? own || (after.length <= 80 ? after : "") : kind === "line" ? heading.text : "";
    const candidate: Candidate = {
      at, method, target, origin: "documented", evidence: [evidence], parameters: [],
      ...(title ? { title } : {}),
      ...(after && after !== title ? { description: after } : {}),
    };
    found.candidates.push(candidate);
    section = { candidate, level, intro: first && kind === "line" && heading.text ? intro : "", own: candidate.description !== undefined };
    label = "";
    if (!first && kind === "line") {
      for (const other of found.candidates) if (other.title === heading.text && other.evidence[0].source === id) delete other.title;
    }
    return true;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const at = `${id}:${i + 1}`;
    const evidence: Evidence = { source: id, startLine: i + 1, endLine: i + 1 };
    const active = () => section as Section | null;

    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (!fence || (mark[0] === fence[0] && mark.length >= fence.length))) {
      endParagraph();
      fence = fence ? "" : mark;
      table = null;
      continue;
    }
    if (/^\s*(?:\$\s+)?curl\s/.test(line)) {
      endParagraph();
      const command = readCommand(lines, i);
      readCurl(command.text, { ...evidence, endLine: command.end + 1 }, at, found);
      i = command.end;
      continue;
    }

    const isHeading = !fence && /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    const labelled = /\b(?:base ur[li]|api root|api base|server url)\b/i.test(line);
    if (labelled) baseUrlLines = 4;
    if (line.trim() && baseUrlLines > 0) {
      baseUrlLines--;
      const url = /https?:\/\/[^\s`"'<>|)\]]+/i.exec(line)?.[0].replace(/[.,;:*/]+$/, "");
      if (url) {
        const problem = publicUrlProblem(url);
        if (problem) found.warnings.push({ path: at, message: `A stated base URL was ignored. ${problem}` });
        else found.baseUrls.push({ value: url, evidence });
        baseUrlLines = 0;
      }
    }
    if (!isOutput(label)) readAuth(line, evidence, found);

    if (isHeading) {
      endParagraph();
      table = null;
      const level = isHeading[1].length;
      const text = plain(isHeading[2]);
      if (active() && level <= active()!.level) endSection();
      if (!active()) intro = "";
      if (level === 1) found.title ??= { value: text, evidence };
      if (!active()) heading = { text: level === 1 ? "" : text, level, operations: new Set() };
      if (readOperation(isHeading[2], "heading")) {
        heading = { text: "", level, operations: new Set() };
        startOperation(isHeading[2], evidence, at, "heading", level);
      } else label = text;
      continue;
    }

    const row = fence ? null : cells(line);
    if (row) {
      endParagraph();
      if (isRule(line)) continue;
      if (startOperation(line, evidence, at, "row", heading.level)) {
        table = null;
        continue;
      }
      if (isRule(lines[i + 1])) {
        const column = (pattern: RegExp) => row.findIndex((c) => pattern.test(plain(c)));
        table = {
          name: column(/^(?:name|param(?:eter)?s?|fields?|property|properties|arguments?|attributes?|key)$/i),
          type: column(/^(?:data ?)?type$/i),
          in: column(/^(?:in|location|where|located in)$/i),
          required: column(/^(?:required\??|optional\??|mandatory)$/i),
          description: column(/^(?:description|details|notes|meaning)$/i),
          inverted: column(/^optional\??$/i),
        };
        if (table.name === -1) table = null;
        continue;
      }
      if (table && active() && !isOutput(label)) {
        const get = (key: string) => (table![key] === -1 ? undefined : row[table![key]]);
        const name = get("name");
        const item = name ? parameter(name, evidence, {
          type: get("type"), in: get("in"), required: get("required"), description: get("description"),
        }, label) : null;
        if (item && table.inverted !== -1) {
          // The column is headed "Optional", so its answer means the opposite.
          const cell = plain(get("required") ?? "");
          const value = readRequired(cell);
          item.required = requiredWord(cell) ?? (value === undefined ? undefined : !value);
        }
        if (item) active()!.candidate.parameters.push(item);
      }
      continue;
    }
    table = null;

    if (startOperation(line, evidence, at, "line", heading.level)) continue;
    if (fence) continue;
    if (!line.trim()) {
      endParagraph();
      continue;
    }
    const bullet = /^\s*[-*+]\s+(?:\*\*)?`([^`\s]{1,128})`(?:\*\*)?\s*(?:\(([^()]{0,100})\))?\s*(?:[:–—-]\s*)?(.*)$/.exec(line);
    if (bullet) {
      endParagraph();
      if (active() && !isOutput(label) && (bullet[2] || /param|argument|field|body|query|path/i.test(label))) {
        active()!.candidate.parameters.push(parameter(bullet[1], evidence, { type: bullet[2], in: bullet[2], description: bullet[3] }, label));
      }
      continue;
    }
    const caption = /^\s*(?:\*\*|__)([^*_]{1,80})(?:\*\*|__):?\s*$/.exec(line) ?? /^\s*([^.|]{1,60}):\s*$/.exec(line);
    if (caption) {
      endParagraph();
      label = plain(caption[1]);
    } else if (!labelled && !/^\s*(?:[-*+>]|\d+[.)])\s/.test(line)) paragraph.push(line);
  }
  endSection();
}

function chooseBaseUrl(input: DocsInput, found: Findings): Sourced<string> {
  if (input.baseUrl !== undefined) return { value: input.baseUrl, origin: "caller", evidence: [], review: false };
  const stated = found.baseUrls.length > 0;
  const options = stated ? found.baseUrls : found.origins;
  const values = [...new Set(options.map((o) => o.value.replace(/\/+$/, "")))];
  if (!values.length) throw new Unsupported("No base URL was found. Provide the API's https URL.", "baseUrl");
  if (values.length > 1) {
    throw new Unsupported(`Found ${values.length} possible base URLs. Choose one, and check whether it is production or a sandbox.`, "baseUrl");
  }
  return {
    value: values[0], origin: stated ? "documented" : "example", review: true,
    evidence: options.map((o) => o.evidence),
    note: "Requests and credentials will be sent here.",
  };
}

function chooseAuth(input: DocsInput, found: Findings): Sourced<Auth> {
  if (input.auth !== undefined) return { value: input.auth, origin: "caller", evidence: [], review: false };
  const options = new Map<string, Found<Auth>[]>();
  for (const auth of found.auths) {
    const { header, scheme = "" } = auth.value as Extract<Auth, { mode: "static" }>;
    const key = `${header}:${scheme}`.toLowerCase();
    options.set(key, [...(options.get(key) ?? []), auth]);
  }
  const notes = [...found.notes];
  const evidence = [...options.values()].flat().map((a) => a.evidence);
  if (options.size === 1) {
    const [[first]] = options.values();
    return {
      value: first.value, origin: "documented", evidence, review: true,
      note: ["One stored credential will be used for every caller.", ...notes].join(" "),
    };
  }
  return {
    value: { mode: "none" }, origin: "inferred", evidence, review: true,
    note: [options.size ? "The docs show more than one credential, so none was chosen. Provide auth." : "No supported credential header was found. Confirm that the API is public.", ...notes].join(" "),
  };
}

/**
 * Finds operations in Markdown or plain text by their written form, such as
 * "GET /bookings", parameter tables and cURL samples. Nothing is fetched or run
 * and links are not followed. The result always needs a person's review.
 */
export function importDocs(input: DocsInput): AssistedResult {
  const found: Findings = {
    candidates: [], baseUrls: [], origins: [], auths: [], notes: new Set(), warnings: [], skipped: [],
  };
  try {
    const context: Context = newContext();
    prepareDocuments(input.documents, context).forEach((document) => readDocument(document, found));
    if (!found.candidates.length) {
      const errors = found.skipped.length ? found.skipped : [{ path: "documents", message: "No operations such as GET /bookings were found." }];
      return { ok: false, errors, warnings: found.warnings };
    }
    return assemble({
      candidates: found.candidates,
      baseUrl: chooseBaseUrl(input, found),
      auth: chooseAuth(input, found),
      name: input.name !== undefined
        ? { value: input.name, origin: "caller", evidence: [], review: false }
        : { value: found.title?.value, origin: found.title ? "documented" : "inferred", evidence: found.title ? [found.title.evidence] : [], review: false },
      context, warnings: found.warnings, skipped: found.skipped,
    });
  } catch (error) {
    if (error instanceof Unsupported) return { ok: false, errors: [{ path: error.path ?? "", message: error.message }], warnings: found.warnings };
    throw error;
  }
}

import type { Auth, Effect, Issue } from "../../types";
import { hasMarkerChars, newContext, Unsupported } from "../request";
import { assemble, type Candidate, type CandidateParameter, type Sourced } from "./assemble";
import { locateQuote, prepareDocuments, type PreparedDocument } from "./source";
import type { AssistedResult, DocsInput, Evidence } from "./types";

type Json = Record<string, unknown>;
const MAX_EXTRACTION = 1_000_000;

function object(value: unknown, path: string, allowed: string[]): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Unsupported("Must be an object.", path);
  // Unknown keys are not echoed, because an agent may have pasted anything.
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new Unsupported(`Has an unknown field. Allowed: ${allowed.join(", ")}.`, path);
  }
  return value as Json;
}
function string(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Unsupported("Must be a non-empty string.", path);
  return value;
}
const optional = (value: unknown, path: string) => (value === undefined ? undefined : string(value, path));
function list(value: unknown, path: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Unsupported("Must be a list.", path);
  return value;
}

/** Keeps quotations that exist in the documents and contain the claimed value. */
function verify(value: unknown, path: string, documents: PreparedDocument[], supports: (quote: string) => boolean) {
  const quotes = list(value, path);
  if (quotes.length > 10) throw new Unsupported("Provide at most 10 quotations.", path);
  const evidence: Evidence[] = [];
  let missing = false;
  quotes.forEach((raw, i) => {
    const item = object(raw, `${path}[${i}]`, ["source", "quote"]);
    const quote = string(item.quote, `${path}[${i}].quote`);
    const found = locateQuote(documents, string(item.source, `${path}[${i}].source`), quote);
    if (found && supports(quote)) evidence.push(found);
    else missing = true;
  });
  const note = missing
    ? "A quotation given by the agent is not in the documents or does not support this value."
    : evidence.length ? undefined : "The agent gave no evidence for this.";
  return { evidence, note };
}

const mentions = (quote: string, word: string) =>
  new RegExp(`(?<![\\w-])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(quote);

/**
 * Converts candidates that a local agent extracted from the supplied documents.
 * No model is called here. The agent's output is untrusted: every value is
 * marked for review, and its quotations are checked against the documents.
 */
export function importExtracted(input: DocsInput & { extraction: unknown }): AssistedResult {
  try {
    const context = newContext();
    const documents = prepareDocuments(input.documents, context);
    let text: string | undefined;
    try {
      text = JSON.stringify(input.extraction);
    } catch {
      // Handled below.
    }
    if (text === undefined || text.length > MAX_EXTRACTION || hasMarkerChars(text)) {
      throw new Unsupported("Must be plain JSON of a reasonable size.", "extraction");
    }
    const root = object(JSON.parse(text), "extraction", ["version", "name", "baseUrl", "auth", "operations"]);
    if (root.version !== 1) throw new Unsupported("Must be 1.", "extraction.version");

    const sourced = <T>(key: "baseUrl" | "auth", supports: (value: T, quote: string) => boolean): Sourced<T> | undefined => {
      if (root[key] === undefined) return undefined;
      const at = `extraction.${key}`;
      const item = object(root[key], at, ["value", "evidence"]);
      const value = item.value as T;
      return { value, origin: "agent", review: true, ...verify(item.evidence, `${at}.evidence`, documents, (q) => supports(value, q)) };
    };
    const caller = <T>(value: T): Sourced<T> => ({ value, origin: "caller", evidence: [], review: false });
    const baseUrl = input.baseUrl !== undefined
      ? caller(input.baseUrl)
      : sourced<string>("baseUrl", (value, quote) => typeof value === "string" && quote.includes(value));
    if (!baseUrl) throw new Unsupported("The base URL is missing. Provide the API's https URL.", "baseUrl");
    const auth = input.auth !== undefined
      ? caller(input.auth)
      : sourced<Auth>("auth", (value, quote) => {
        const needle = value?.mode === "static" || value?.mode === "userKey" ? value.header : value?.mode === "passthrough" ? value.issuer : undefined;
        return typeof needle === "string" && quote.toLowerCase().includes(needle.toLowerCase());
      }) ?? {
        value: { mode: "none" }, origin: "inferred", evidence: [], review: true,
        note: "No authentication was extracted. Confirm that the API is public.",
      };
    const name = input.name ?? optional(root.name, "extraction.name");

    const skipped: Issue[] = [];
    const candidates: Candidate[] = [];
    list(root.operations, "extraction.operations").forEach((raw, i) => {
      const at = `extraction.operations[${i}]`;
      try {
        candidates.push(readOperation(raw, at, documents));
      } catch (error) {
        if (!(error instanceof Unsupported)) throw error;
        skipped.push({ path: error.path ?? at, message: `Skipped: ${error.message}` });
      }
    });
    return assemble({
      candidates, baseUrl, auth, context, skipped, warnings: [],
      name: { value: name, origin: input.name !== undefined ? "caller" : name ? "agent" : "inferred", evidence: [], review: false },
    });
  } catch (error) {
    if (error instanceof Unsupported) return { ok: false, errors: [{ path: error.path ?? "", message: error.message }], warnings: [] };
    throw error;
  }
}

function readOperation(raw: unknown, at: string, documents: PreparedDocument[]): Candidate {
  const item = object(raw, at, ["method", "path", "title", "description", "effect", "parameters", "evidence"]);
  const method = string(item.method, `${at}.method`);
  const target = string(item.path, `${at}.path`);
  if (item.effect !== undefined && !["read", "write", "destructive"].includes(item.effect as string)) {
    throw new Unsupported("Must be read, write or destructive.", `${at}.effect`);
  }
  return {
    at, method, target, origin: "agent",
    title: optional(item.title, `${at}.title`),
    description: optional(item.description, `${at}.description`),
    effect: item.effect as Effect | undefined,
    ...verify(item.evidence, `${at}.evidence`, documents, (quote) => {
      const end = quote.indexOf(target) + target.length;
      // "/users" is not evidence for "/users/{id}", nor the other way round.
      return mentions(quote, method) && quote.includes(target) && !/^[\w/{:<-]/.test(quote.slice(end));
    }),
    parameters: list(item.parameters, `${at}.parameters`).map((value, i) => readParameter(value, `${at}.parameters[${i}]`, documents)),
  };
}

function readParameter(raw: unknown, at: string, documents: PreparedDocument[]): CandidateParameter {
  const item = object(raw, at, ["name", "in", "required", "schema", "description", "evidence"]);
  const name = string(item.name, `${at}.name`);
  if (item.in !== undefined && !["path", "query", "body", "header", "cookie"].includes(item.in as string)) {
    throw new Unsupported("Must be path, query, body, header or cookie.", `${at}.in`);
  }
  if (item.required !== undefined && typeof item.required !== "boolean") {
    throw new Unsupported("Must be true or false.", `${at}.required`);
  }
  if (item.schema !== undefined && (typeof item.schema !== "object" || item.schema === null || Array.isArray(item.schema))) {
    throw new Unsupported("Must be a JSON Schema object.", `${at}.schema`);
  }
  return {
    name, origin: "agent",
    in: item.in as CandidateParameter["in"],
    required: item.required as boolean | undefined,
    schema: item.schema as Json | undefined,
    description: optional(item.description, `${at}.description`),
    ...verify(item.evidence, `${at}.evidence`, documents, (quote) => mentions(quote, name)),
  };
}

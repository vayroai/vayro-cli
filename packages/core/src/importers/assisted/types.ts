import type { Auth, Config, Effect, Issue, Parameter, Tool } from "../../types";

/** Text the caller already holds. `id` is a label such as a file name, never a URL. */
export type SourceDocument = { id: string; text: string };

/** Points at the source without repeating it, because docs often contain live keys. */
export type Evidence = { source: string; startLine: number; endLine: number };

/**
 * caller: given explicitly. documented: stated in the docs. example: taken from
 * a sample request. agent: claimed by an agent. inferred: a default or a guess.
 */
export type Origin = "caller" | "documented" | "example" | "agent" | "inferred";

export type FieldProvenance = {
  /** Path into `config`, in the same form as Issue.path. */
  path: string;
  origin: Origin;
  evidence: Evidence[];
  /** A person must confirm this field before the config can be used. */
  review: boolean;
  note?: string;
};

export type AssistedDraft = {
  status: "needs_review";
  /** Valid, but every tool is disabled until `applyReview`. */
  config: Config;
  fields: FieldProvenance[];
  warnings: Issue[];
  /** Operations found in the source that could not be imported. */
  skipped: Issue[];
};
export type AssistedResult = { ok: true; draft: AssistedDraft } | { ok: false; errors: Issue[]; warnings: Issue[] };

export type DocsInput = {
  documents: SourceDocument[];
  /** These override anything found in the documents. */
  baseUrl?: string;
  auth?: Auth;
  name?: string;
};

/** Text copied exactly from a supplied document. */
export type Quote = { source: string; quote: string };

/** What a local agent returns after reading the documents. Checked as untrusted input. */
export type AgentExtraction = {
  version: 1;
  name?: string;
  baseUrl?: { value: string; evidence?: Quote[] };
  auth?: { value: Auth; evidence?: Quote[] };
  operations: AgentOperation[];
};
export type AgentOperation = {
  method: string;
  /** Relative to baseUrl, or an absolute https URL. */
  path: string;
  title?: string;
  description?: string;
  /** Can raise the effect implied by the request, never lower it. */
  effect?: Effect;
  parameters?: (Partial<Omit<Parameter, "in" | "name">> & {
    name: string;
    in?: Parameter["in"] | "header" | "cookie";
    evidence?: Quote[];
  })[];
  evidence?: Quote[];
};

export type ToolDecision =
  | { accept: false }
  | { accept: true; enabled?: boolean; changes?: Partial<Omit<Tool, "id" | "enabled">> };

export type DraftReview = {
  /** From `reviewDigest(draft)`, so a review cannot be applied to other content. */
  digest: string;
  /** Paths of the `review: true` fields the person confirmed. */
  confirmed: string[];
  /** One decision for every tool, keyed by tool id. */
  tools: Record<string, ToolDecision>;
  baseUrl?: string;
  auth?: Auth;
};

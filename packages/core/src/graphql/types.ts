import type { Issue } from "../types";
import type { GraphqlPlan } from "../importers/assisted/graphql";

/** The largest values the adapter accepts, whatever a plan says. */
export const ADAPTER_LIMITS = {
  operations: 100,
  requestBytes: 200_000,
  variableNodes: 10_000,
  responseBytes: 262_144,
  maxResponseBytes: 1_048_576,
  responseNodes: 50_000,
  responseItems: 1_000,
  responseListDepth: 5,
} as const;

/**
 * Recorded when a person accepts one plan. The digest covers the endpoint, the
 * query, its variables and the text clients see, so none of them can change
 * afterwards. It proves consistency, not authorship: anyone can compute it. In a
 * config, the owner's approval of the release is what makes a query trusted.
 */
export type GraphqlSelection = {
  planId: string;
  toolName: string;
  operationName: string;
  digest: string;
};

/** Everything here is server-owned. None of it may come from a tool call. */
export type GraphqlBinding = {
  endpoint: string;
  /** Reviewed plans. Only those named in `selections` become callable. */
  plans: readonly GraphqlPlan[];
  selections: readonly GraphqlSelection[];
  maxResponseBytes?: number;
};

export type GraphqlTool = {
  name: string;
  title: string;
  description: string;
  effect: "read";
  inputSchema: Record<string, unknown>;
};

/**
 * What the integration must send. It may add only the server-owned credential
 * header. It also owns the timeout, private-address checks and quota, and must
 * not follow redirects.
 */
export type GraphqlRequest = {
  readonly url: string;
  readonly method: "POST";
  readonly headers: Readonly<Record<"content-type" | "accept", string>>;
  readonly body: string;
  readonly redirect: "manual";
};

/** Pass the body unread, so that the adapter can enforce the size limit. */
export type GraphqlResponse = {
  status: number;
  contentType: string | null;
  body: ReadableStream<Uint8Array> | Uint8Array | null;
};

export type GraphqlFailureCode =
  | "unknown_tool"
  | "invalid_variables"
  | "http_status"
  | "content_type"
  | "too_large"
  | "unreadable"
  | "invalid_response"
  | "graphql_errors"
  | "unexpected_data";

/** Messages are fixed text. They never repeat caller or upstream content. */
export type GraphqlFailure = { code: GraphqlFailureCode; message: string; path?: string; status?: number };
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: GraphqlFailure };

export type GraphqlAdapter = {
  readonly tools: readonly GraphqlTool[];
  /** Checks the variables and builds the fixed request. Sends nothing. */
  prepare(toolName: string, variables: unknown): Outcome<GraphqlRequest>;
  /** Reads the response to a request prepared for the same tool. */
  read(toolName: string, response: GraphqlResponse): Promise<Outcome<Record<string, unknown>>>;
};
export type BindResult = { ok: true; adapter: GraphqlAdapter } | { ok: false; errors: Issue[] };
export type SelectResult = { ok: true; selection: GraphqlSelection } | { ok: false; errors: Issue[] };

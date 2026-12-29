import type { Shape } from "./plan";
import { ADAPTER_LIMITS, type GraphqlFailureCode, type GraphqlResponse, type Outcome } from "./types";
import { isObject } from "./variables";

const L = ADAPTER_LIMITS;
const MEDIA_TYPE = /^application\/(?:json|graphql-response\+json)\s*(?:;\s*charset\s*=\s*"?utf-8"?\s*)?$/i;
const MESSAGES = {
  http_status: "The GraphQL API did not return a successful response.",
  content_type: "The GraphQL API returned an unsupported response type.",
  too_large: "The GraphQL response is larger than allowed.",
  unreadable: "The GraphQL response could not be read.",
  invalid_response: "The GraphQL API returned an invalid response.",
  graphql_errors: "The GraphQL API reported an error. Any partial result was discarded.",
  unexpected_data: "The GraphQL response does not match the reviewed query.",
} satisfies Partial<Record<GraphqlFailureCode, string>>;

class Rejected extends Error {
  constructor(readonly code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
  }
}

export function discard(body: GraphqlResponse["body"]) {
  // Not awaited: a stalled upstream must not delay the failure.
  if (body instanceof ReadableStream) void body.cancel().catch(() => {});
}

async function readBytes(body: GraphqlResponse["body"], limit: number): Promise<Uint8Array> {
  if (!body) throw new Rejected("invalid_response");
  if (body instanceof Uint8Array) {
    if (body.byteLength > limit) throw new Rejected("too_large");
    return body;
  }
  const reader = body.getReader();
  try {
    return await collect(reader, limit);
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
}

async function collect(reader: ReadableStreamDefaultReader<Uint8Array>, limit: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!(value instanceof Uint8Array)) throw new Rejected("unreadable");
    size += value.byteLength;
    if (size > limit) {
      throw new Rejected("too_large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

type Budget = { nodes: number };
function count(budget: Budget) {
  if (++budget.nodes > L.responseNodes) throw new Rejected("too_large");
}

function checkObject(value: unknown, shape: Map<string, Shape>, budget: Budget) {
  if (!isObject(value)) throw new Rejected("unexpected_data");
  for (const key of Object.keys(value)) {
    const field = shape.get(key);
    if (!field) throw new Rejected("unexpected_data");
    checkField(value[key], field, budget, 0);
  }
  for (const [key, field] of shape) {
    if (field.required && !Object.hasOwn(value, key)) throw new Rejected("unexpected_data");
  }
}

function checkField(value: unknown, field: Shape, budget: Budget, lists: number): void {
  count(budget);
  if (field.typename) {
    if (typeof value !== "string") throw new Rejected("unexpected_data");
  } else if (Array.isArray(value)) {
    if (value.length > L.responseItems) throw new Rejected("too_large");
    if (lists >= L.responseListDepth) throw new Rejected("unexpected_data");
    for (const item of value) checkField(item, field, budget, lists + 1);
  } else if (value !== null) {
    if (field.children) checkObject(value, field.children, budget);
    // An object here would hold fields that nobody selected or reviewed.
    else if (typeof value === "object") throw new Rejected("unexpected_data");
  }
}

function checkBody(bytes: Uint8Array, shape: Map<string, Shape>): Record<string, unknown> {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw new Rejected("invalid_response");
  }
  if (!isObject(body)) throw new Rejected("invalid_response");
  if (Object.hasOwn(body, "errors")) {
    // An empty or null list breaks the GraphQL specification, so it is refused too.
    throw new Rejected(Array.isArray(body.errors) && body.errors.length ? "graphql_errors" : "invalid_response");
  }
  // `extensions` is allowed but dropped. It often holds traces.
  if (Object.keys(body).some((key) => key !== "data" && key !== "extensions")) throw new Rejected("invalid_response");
  if (!isObject(body.data)) throw new Rejected("invalid_response");
  checkObject(body.data, shape, { nodes: 0 });
  return body.data;
}

/** Returns the data only when the whole response succeeded and matches the query. */
export async function readResponse(
  response: GraphqlResponse, shape: Map<string, Shape>, maxBytes: number,
): Promise<Outcome<Record<string, unknown>>> {
  try {
    if (response.status !== 200) throw new Rejected("http_status");
    if (!MEDIA_TYPE.test(response.contentType?.trim() ?? "")) throw new Rejected("content_type");
    return { ok: true, value: checkBody(await readBytes(response.body, maxBytes), shape) };
  } catch (error) {
    discard(response.body);
    // Anything else came from the stream, and its message may hold private details.
    const code = error instanceof Rejected ? error.code : "unreadable";
    return { ok: false, error: { code, message: MESSAGES[code], ...(code === "http_status" ? { status: response.status } : {}) } };
  }
}

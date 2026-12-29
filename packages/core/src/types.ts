/** Portable config. Only credential references belong here. */
export type Auth = { mode: "none" }
  | { mode: "static"; header: string; scheme?: string; secretRef: string }
  /** Each person connects their own API key in the browser. The config never holds one. */
  | { mode: "userKey"; header: string; scheme?: string }
  | { mode: "passthrough"; issuer: string };
export type Effect = "read" | "write" | "destructive";
export type Parameter = {
  name: string;
  in: "path" | "query" | "body";
  required: boolean;
  schema: Record<string, unknown>;
  description?: string;
};
export type Tool = {
  id: string;
  name: string;
  title: string;
  description: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  parameters: Parameter[];
  effect: Effect;
  enabled: boolean;
};
/**
 * One reviewed query, sent as fixed text. `variables` is the tool's input schema,
 * with a limit on every value. `digest` covers these fields, the endpoint and the
 * tool's name, title and description. Checked by `./graphql/tool`.
 */
export type GraphqlOperation = {
  operationName: string;
  query: string;
  variables: Record<string, unknown>;
  digest: string;
};
/**
 * A tool with a `graphql` block is always an ordinary POST read without parameters,
 * so code that only knows REST tools reads its method, path and effect correctly.
 * Use `graphqlOf` to reach the block.
 */
export type GraphqlTool = Tool & { graphql: GraphqlOperation };
export type Config = {
  version: 1;
  name: string;
  upstream: { baseUrl: string; auth: Auth };
  tools: (Tool | GraphqlTool)[];
};
export type Issue = { path: string; message: string };
export type Validation = { ok: true; config: Config; warnings: Issue[] }
  | { ok: false; errors: Issue[] };
export type Compiled = {
  openapi: Record<string, unknown>;
  overlay: { operations: Record<string, {
    enabled: boolean;
    title: string;
    description: string;
    annotations: { readOnlyHint: boolean; destructiveHint: boolean };
  }> };
};
export type ToolDiff = {
  added: string[]; removed: string[]; changed: string[];
  requiresApproval: boolean;
};

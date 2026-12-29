import { GRAPHQL_EXTENSION, graphqlOf, type CompiledQuery } from "./graphql/tool";
import type { Compiled, Config, Parameter } from "./types";
import { validateConfig } from "./validate";

type Json = Record<string, unknown>;

/** The Worker prefers a schema's own description, so the parameter's must replace it. */
function describedSchema(parameter: Parameter): Json {
  return parameter.description === undefined
    ? { ...parameter.schema }
    : { ...parameter.schema, description: parameter.description };
}

/**
 * Compiles a config to the OpenAPI document and overlay the runtime already
 * stores. Disabled tools stay in the document and are switched off in the
 * overlay. Throws on an invalid config, so nothing unchecked can be published.
 *
 * GraphQL queries share one address, so they are not operations. They go in an
 * extension list on its path item, which a Worker without GraphQL support ignores.
 */
export function compileConfig(config: Config): Compiled {
  const checked = validateConfig(config);
  if (!checked.ok) {
    const { path, message } = checked.errors[0];
    throw new TypeError(`Cannot compile an invalid config. ${path}: ${message}`);
  }
  const { name, upstream, tools } = checked.config;
  const paths: Record<string, Json> = {};
  const operations: Compiled["overlay"]["operations"] = {};

  for (const tool of tools) {
    // Keyed by tool name, which is what applyOverlayToTools looks up.
    operations[tool.name] = {
      enabled: tool.enabled,
      title: tool.title,
      description: tool.description,
      annotations: {
        readOnlyHint: tool.effect === "read",
        destructiveHint: tool.effect === "destructive",
      },
    };
    const item = paths[tool.path] ??= {};
    const graphql = graphqlOf(tool);
    if (graphql) {
      const { name, title, description } = tool;
      ((item[GRAPHQL_EXTENSION] ??= []) as CompiledQuery[]).push({ name, title, description, ...graphql });
      continue;
    }
    const body = tool.parameters.filter((p) => p.in === "body");
    const required = body.filter((p) => p.required).map((p) => p.name);
    // No `summary`: the Worker would use it in place of the description.
    const operation: Json = {
      operationId: tool.name,
      "x-vayro-id": tool.id,
      description: tool.description,
      parameters: tool.parameters.filter((p) => p.in !== "body").map((p) => ({
        name: p.name,
        in: p.in,
        required: p.required,
        ...(p.description === undefined ? {} : { description: p.description }),
        schema: describedSchema(p),
      })),
      responses: { default: { description: "Upstream response" } },
    };
    if (body.length > 0) {
      operation.requestBody = {
        required: required.length > 0,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: Object.fromEntries(body.map((p) => [p.name, describedSchema(p)])),
              ...(required.length > 0 ? { required } : {}),
              additionalProperties: false,
            },
          },
        },
      };
    }
    item[tool.method.toLowerCase()] = operation;
  }

  return {
    openapi: {
      openapi: "3.1.0",
      info: { title: name, version: "1" },
      servers: [{ url: upstream.baseUrl.replace(/\/+$/, "") }],
      paths,
    },
    overlay: { operations },
  };
}

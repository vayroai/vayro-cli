import type { GraphqlPlan } from "../importers/assisted/graphql";
import type { GraphqlOperation, GraphqlTool, Issue, Tool } from "../types";
import { publicUrlProblem } from "../validate";
import { bindGraphql } from "./adapter";
import { selectionDigest } from "./digest";
import { InconsistentPlan, verifyPlan, verifyQuery } from "./plan";
import type { BindResult, GraphqlBinding } from "./types";

/**
 * How a reviewed query is stored in a config, and in the compiled document the
 * Worker reads. The plan is rebuilt from the stored parts and goes through the
 * same checks each time, so a config cannot carry anything the adapter refuses.
 */

/** Key of the compiled list, on the OpenAPI path item of the endpoint. */
export const GRAPHQL_EXTENSION = "x-vayro-graphql";

/** One entry of that list. The path comes from the path item. */
export type CompiledQuery = GraphqlOperation & { name: string; title: string; description: string };

export const graphqlOf = (tool: Tool | GraphqlTool): GraphqlOperation | undefined =>
  "graphql" in tool ? tool.graphql : undefined;

/** The same join the Worker uses for REST tools. */
export const graphqlEndpoint = (baseUrl: string, path: string) => `${baseUrl.replace(/\/+$/, "")}${path}`;
export const graphqlToolId = (operationName: string) => `graphql.${operationName}`;

function toPlan({ name, title, description, operationName, query, variables }: CompiledQuery): GraphqlPlan {
  const parts = { id: graphqlToolId(operationName), operationName, query, variablesSchema: variables };
  return {
    ...parts, name, title, description,
    kind: "graphql_query_plan", status: "reviewed", effect: "read", enabled: false,
    execution: { available: false, requires: "graphql_adapter", reasons: [] },
    limits: verifyQuery(parts).limits,
    review: [],
  };
}

/** What is wrong with a GraphQL tool in a config whose base URL is valid, or null. */
export function graphqlToolProblem(baseUrl: string, tool: GraphqlTool): Issue | null {
  const endpoint = graphqlEndpoint(baseUrl, tool.path);
  const problem = publicUrlProblem(endpoint);
  if (problem) return { path: "path", message: problem };
  try {
    const { plan } = verifyPlan(toPlan({ ...tool.graphql, name: tool.name, title: tool.title, description: tool.description }));
    return selectionDigest(endpoint, plan) === tool.graphql.digest ? null : {
      path: "graphql.digest",
      message: "The query, its variables, the address or the tool's text changed after it was reviewed. Import and review it again.",
    };
  } catch (error) {
    if (error instanceof InconsistentPlan) return { path: "graphql", message: error.message };
    throw error;
  }
}

/** Binds one stored query to its endpoint. Used by the Worker before it lists or sends anything. */
export async function bindCompiledQuery(baseUrl: string, path: string, stored: CompiledQuery): Promise<BindResult> {
  let plan: GraphqlPlan;
  try {
    plan = toPlan(stored);
  } catch (error) {
    if (error instanceof InconsistentPlan) return { ok: false, errors: [{ path: "graphql", message: error.message }] };
    throw error;
  }
  return bindGraphql({
    endpoint: graphqlEndpoint(baseUrl, path), plans: [plan],
    selections: [{ planId: plan.id, toolName: plan.name, operationName: plan.operationName, digest: stored.digest }],
  });
}

/** Turns a reviewed binding into config tools. Every one is off until the owner turns it on. */
export function graphqlConfigTools(binding: GraphqlBinding, path: string): GraphqlTool[] {
  return binding.selections.map(({ planId, digest }) => {
    const plan = binding.plans.find(({ id }) => id === planId)!;
    return {
      id: plan.id, name: plan.name, title: plan.title, description: plan.description,
      method: "POST", path, parameters: [], effect: "read", enabled: false,
      graphql: { operationName: plan.operationName, query: plan.query, variables: structuredClone(plan.variablesSchema), digest },
    };
  });
}

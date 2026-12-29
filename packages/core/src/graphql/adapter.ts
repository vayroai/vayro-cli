import type { Issue } from "../types";
import { publicUrlProblem } from "../validate";
import type { GraphqlPlan } from "../importers/assisted/graphql";
import { selectionDigest } from "./digest";
import { InconsistentPlan, verifyPlan, type VerifiedPlan } from "./plan";
import { discard, readResponse } from "./response";
import {
  ADAPTER_LIMITS, type BindResult, type GraphqlBinding, type GraphqlFailure, type GraphqlRequest,
  type GraphqlSelection, type Outcome, type SelectResult,
} from "./types";
import { checkValue, InvalidVariable } from "./variables";

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/** Copies first, so later changes to the caller's object cannot take effect. */
function verifyCopy(plan: GraphqlPlan): VerifiedPlan {
  let copy: GraphqlPlan;
  try {
    copy = JSON.parse(JSON.stringify(plan)) as GraphqlPlan;
  } catch {
    throw new InconsistentPlan("This is not a GraphQL query plan.");
  }
  return verifyPlan(copy);
}

function issue(path: string, error: unknown): Issue {
  if (error instanceof InconsistentPlan) return { path, message: error.message };
  throw error;
}

/** Records the owner's choice of one reviewed plan for one endpoint. */
export async function selectGraphql(endpoint: string, plan: GraphqlPlan): Promise<SelectResult> {
  const problem = publicUrlProblem(endpoint);
  if (problem) return { ok: false, errors: [{ path: "endpoint", message: problem }] };
  try {
    const { plan: checked } = verifyCopy(plan);
    return {
      ok: true,
      selection: {
        planId: checked.id, toolName: checked.name, operationName: checked.operationName, digest: selectionDigest(endpoint, checked),
      },
    };
  } catch (error) {
    return { ok: false, errors: [issue("plan", error)] };
  }
}

/**
 * Binds each selection to the exact plan and endpoint it was made for. One bad
 * selection fails the whole binding. No network access.
 */
export async function bindGraphql(binding: GraphqlBinding): Promise<BindResult> {
  const { endpoint, maxResponseBytes = ADAPTER_LIMITS.responseBytes } = binding;
  const fail = (path: string, message: string): BindResult => ({ ok: false, errors: [{ path, message }] });
  const problem = publicUrlProblem(endpoint);
  if (problem) return fail("endpoint", problem);
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > ADAPTER_LIMITS.maxResponseBytes) {
    return fail("maxResponseBytes", `Must be a whole number from 1 to ${ADAPTER_LIMITS.maxResponseBytes}.`);
  }
  if (!Array.isArray(binding.plans)) return fail("plans", "Must be a list.");
  if (!Array.isArray(binding.selections) || !binding.selections.length || binding.selections.length > ADAPTER_LIMITS.operations) {
    return fail("selections", `Select between 1 and ${ADAPTER_LIMITS.operations} operations.`);
  }

  // Copied before the first await, for the same reason as the plans.
  const plans: GraphqlPlan[] = [...binding.plans];
  const selections: GraphqlSelection[] = binding.selections.map((selection) => ({ ...selection }));
  const matched = selections.map((selection) => {
    const found = plans.filter((plan) => plan?.id === selection.planId);
    try {
      if (found.length !== 1) throw new InconsistentPlan(found.length ? "Two plans have this id." : "The selected plan does not exist.");
      return verifyCopy(found[0]);
    } catch (error) {
      return error;
    }
  });

  const errors: Issue[] = [];
  const operations = new Map<string, VerifiedPlan>();
  for (const [i, verified] of matched.entries()) {
    const path = `selections[${i}]`;
    if (verified instanceof Error) {
      errors.push(issue(path, verified));
      continue;
    }
    const { plan } = verified as VerifiedPlan;
    const { toolName, operationName, digest } = selections[i];
    if (toolName !== plan.name || operationName !== plan.operationName) {
      errors.push({ path, message: "The selection names a different operation from its plan." });
    } else if (digest !== selectionDigest(endpoint, plan)) {
      errors.push({ path: `${path}.digest`, message: "The plan or endpoint changed after it was selected. Review it again." });
    } else if (operations.has(toolName)) {
      errors.push({ path, message: "Another selection already uses this name." });
    } else {
      operations.set(toolName, verified as VerifiedPlan);
    }
  }
  if (errors.length) return { ok: false, errors };

  const failure = (error: GraphqlFailure): { ok: false; error: GraphqlFailure } => ({ ok: false, error });
  const unknown = () => failure({ code: "unknown_tool", message: "This GraphQL operation is not available." });
  return {
    ok: true,
    adapter: {
      tools: [...operations.values()].map(({ plan }) => ({
        name: plan.name, title: plan.title, description: plan.description, effect: "read" as const,
        // A copy, so that editing the listing cannot loosen the checks.
        inputSchema: structuredClone(plan.variablesSchema),
      })),

      prepare(toolName, variables): Outcome<GraphqlRequest> {
        const operation = operations.get(toolName);
        if (!operation) return unknown();
        const { query, operationName, variablesSchema } = operation.plan;
        let checked: unknown;
        try {
          checked = checkValue(variables, variablesSchema);
        } catch (error) {
          if (!(error instanceof InvalidVariable)) throw error;
          return failure({ code: "invalid_variables", message: error.message, path: error.path });
        }
        const body = JSON.stringify({ query, operationName, variables: checked });
        if (byteLength(body) > ADAPTER_LIMITS.requestBytes) {
          return failure({ code: "invalid_variables", message: "The request is too large.", path: "variables" });
        }
        return {
          ok: true,
          value: {
            url: endpoint,
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/graphql-response+json, application/json;q=0.9" },
            body,
            redirect: "manual",
          },
        };
      },

      async read(toolName, response) {
        const operation = operations.get(toolName);
        if (operation) return readResponse(response, operation.shape, maxResponseBytes);
        discard(response.body);
        return unknown();
      },
    },
  };
}

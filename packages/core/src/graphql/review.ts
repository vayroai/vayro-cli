import { reviewGraphql, type GraphqlDraft, type GraphqlReview } from "../importers/assisted/graphql";
import type { Issue } from "../types";
import { selectGraphql } from "./adapter";
import { ADAPTER_LIMITS, type GraphqlBinding, type GraphqlSelection } from "./types";

/** Use with a server-owned planner draft after checking the owner's identity.
 * Never accept a separate endpoint from the caller after review. */
export async function reviewGraphqlBinding(
  draft: GraphqlDraft, review: GraphqlReview,
): Promise<{ ok: true; binding: GraphqlBinding } | { ok: false; errors: Issue[] }> {
  // Keep the review digest and selections on the same snapshot across awaits.
  const snapshot = structuredClone(draft);
  const { endpoint } = snapshot;
  if (!endpoint) {
    return { ok: false, errors: [{ path: "endpoint", message: "Add the GraphQL endpoint before reviewing the queries." }] };
  }
  const result = await reviewGraphql(snapshot, structuredClone(review));
  if (!result.ok) return result;
  const { plans } = result;
  if (!plans.length || plans.length > ADAPTER_LIMITS.operations) {
    return { ok: false, errors: [{ path: "plans", message: `Select between 1 and ${ADAPTER_LIMITS.operations} queries.` }] };
  }
  const selections: GraphqlSelection[] = [];
  for (const plan of plans) {
    const selected = await selectGraphql(endpoint, plan);
    if (!selected.ok) return selected;
    selections.push(selected.selection);
  }
  return { ok: true, binding: { endpoint, plans, selections } };
}

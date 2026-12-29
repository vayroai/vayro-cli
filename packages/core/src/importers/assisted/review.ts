import type { Issue, Tool, Validation } from "../../types";
import { validateConfig } from "../../validate";
import { reviewDigest } from "./source";
import type { AssistedDraft, DraftReview } from "./types";

/**
 * Turns a reviewed draft into an ordinary config. It checks that the review is
 * complete and matches this draft. It cannot prove who made the decisions, so
 * the caller must collect them from a person rather than from the agent.
 */
export async function applyReview(draft: AssistedDraft, review: DraftReview): Promise<Validation> {
  if (review.digest !== await reviewDigest(draft)) {
    return { ok: false, errors: [{ path: "digest", message: "The draft changed after it was reviewed. Review it again." }] };
  }
  const errors: Issue[] = [];
  const confirmed = new Set(review.confirmed);
  const decisions = new Map(Object.entries(review.tools));
  for (const id of decisions.keys()) {
    if (!draft.config.tools.some((tool) => tool.id === id)) errors.push({ path: "tools", message: "A decision names an unknown tool." });
  }

  const rejected = new Set<number>();
  const tools: Tool[] = [];
  draft.config.tools.forEach((tool, i) => {
    const decision = decisions.get(tool.id);
    if (typeof decision?.accept !== "boolean") {
      errors.push({ path: `tools[${i}]`, message: "Accept or reject this tool." });
    } else if (!decision.accept) {
      rejected.add(i);
    } else {
      tools.push({ ...tool, ...decision.changes, id: tool.id, enabled: decision.enabled === true });
    }
  });
  for (const field of draft.fields) {
    const index = /^tools\[(\d+)\]/.exec(field.path)?.[1];
    if (index !== undefined && rejected.has(Number(index))) continue;
    if (field.review && !confirmed.has(field.path)) errors.push({ path: field.path, message: "Confirm this field." });
  }
  if (errors.length) return { ok: false, errors };
  return validateConfig({
    ...draft.config,
    upstream: {
      baseUrl: review.baseUrl ?? draft.config.upstream.baseUrl,
      auth: review.auth ?? draft.config.upstream.auth,
    },
    tools,
  });
}

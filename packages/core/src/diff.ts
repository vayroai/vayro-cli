import { canonicalJson } from "./canonical";
import { graphqlOf } from "./graphql/tool";
import type { Config, Tool, ToolDiff } from "./types";

function indexTools(config: Config): Map<string, Tool> {
  const tools = new Map(config.tools.map((tool) => [tool.id, tool]));
  // A repeated id would hide one of the tools from the reviewer.
  if (tools.size !== config.tools.length) throw new TypeError("Tool ids must be unique.");
  return tools;
}

// Anything but an explicit false counts as on, so odd input asks for approval.
const isEnabled = (tool: Tool) => tool.enabled !== false;

/** Everything except enabled, ignoring key and parameter order. */
function contract(tool: Tool): string {
  const { enabled: _enabled, ...rest } = JSON.parse(JSON.stringify(tool)) as Tool;
  void _enabled;
  rest.parameters = [...(rest.parameters ?? [])].sort((a, b) => {
    const [x, y] = [`${a.in}:${a.name}`, `${b.in}:${b.name}`];
    return x < y ? -1 : x > y ? 1 : 0;
  });
  return canonicalJson(rest);
}

/** The fixed request of a GraphQL tool. Undefined for a REST tool. */
function fixedRequest(tool: Tool): string | undefined {
  const graphql = graphqlOf(tool);
  return graphql && canonicalJson({ path: tool.path, ...graphql, digest: null });
}

function destination({ upstream }: Config): string {
  return canonicalJson(JSON.parse(JSON.stringify({
    auth: upstream.auth,
    baseUrl: upstream.baseUrl.replace(/\/+$/, ""),
  })));
}

/**
 * Compares two validated configs by stable tool id.
 *
 * Approval is needed when a tool is switched on or added switched on, when
 * anything about an enabled tool changes, or when the upstream URL or auth
 * changes. An upstream change also lists every enabled tool as changed, since
 * each now calls somewhere else or as someone else. Removing or disabling a
 * tool, and editing one that stays off, only narrow access.
 *
 * A GraphQL tool is stricter: a person reviewed its exact query, so a new query,
 * variable limit or path needs approval even while the tool is off.
 */
export function diffTools(before: Config, after: Config): ToolDiff {
  const previous = indexTools(before);
  const next = indexTools(after);
  const upstreamChanged = destination(before) !== destination(after);
  const added: string[] = [];
  const changed: string[] = [];
  let requiresApproval = upstreamChanged;

  for (const [id, tool] of next) {
    const old = previous.get(id);
    if (!old) {
      added.push(id);
      if (isEnabled(tool)) requiresApproval = true;
    } else if (
      isEnabled(old) !== isEnabled(tool) || contract(old) !== contract(tool) ||
      (upstreamChanged && isEnabled(tool))
    ) {
      changed.push(id);
      if (isEnabled(tool) || fixedRequest(old) !== fixedRequest(tool)) requiresApproval = true;
    }
  }
  const removed = [...previous.keys()].filter((id) => !next.has(id));
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort(), requiresApproval };
}

import { changeLines, MCP_WORDS } from "./agent";
import type { Issue, ToolDiff } from "../../core/src/types";
import type { AssistedDraft } from "../../core/src/importers/assisted";
import { issueText } from "./config";
import type { ActivityEvent } from "./api";
import { source } from "./docs";
import type { Change, Release } from "./history";
import type { Connection } from "./next";
import type { OpenApiFile } from "./openapi";
import type { Output } from "./types";

type ToolLine = { name: string; title: string; request: string; effect: string; enabled: boolean; graphql?: { query: string }; parameters: { name: string; required: boolean }[] };

const HEADLINE: Record<string, string> = {
  scanned: "Offline scan. No files changed.",
  drafted: "Created a local draft. All tools are off.",
  docs_previewed: "Offline preview of the docs. No files changed.",
  graphql_previewed: "Offline preview of the queries. No files changed.",
  initialized: "Created the config file.",
  valid: "The config file is valid.",
  previewed: "Local preview. Nothing was sent.",
  dry_run: "Dry run. Nothing was published.",
  approval_pending: "Waiting for the owner's approval. Nothing is published yet.",
  deployed: "Deployed.",
  releases_listed: "Published versions, newest first.",
  activity_listed: "Recent activity, newest first.",
  not_deployed: "Not deployed yet.",
  checks_passed: "Discovery and an upstream read passed.",
  discovery_passed: "Discovery passed.",
  rolled_back: "Rolled back.",
  logged_out: "Logged out of this project.",
  healthy: "Local setup looks good.",
  problems_found: "Problems found.",
  no_config: "No config here yet.",
  no_tools_enabled: "No tool is on yet, so there is nothing to deploy.",
  tools_not_chosen: "Several tools are on, and nobody has chosen them here.",
  approval_overdue: "The approval link has run out of time.",
  needs_description: "A tool that is on still needs a description.",
  needs_address: "The API address is a placeholder.",
  ready_to_deploy: "Ready to deploy. Nothing was sent.",
  tools_chosen: "Saved the choice of tools.",
  agent_added: "The skill is in place.",
  agent_removed: "Removed what Vayro added.",
  agent_not_added: "Vayro has not added anything here.",
  agent_status: "The Vayro skill in this project.",
  link_missing: "Published, but this directory is not linked to the project yet.",
};

const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const by = ({ actor }: Pick<ActivityEvent, "actor">) =>
  actor === "cli" ? " with a CLI access grant" : actor === "browser" ? " by an owner in the browser" : "";

function changes(diff: ToolDiff | undefined): string {
  if (!diff) return "";
  const parts = ([["added", diff.added], ["changed", diff.changed], ["removed", diff.removed]] as const).filter(([, ids]) => ids.length)
    .map(([verb, ids]) => `${verb} ${ids.slice(0, 3).join(", ")}${ids.length > 3 ? ` and ${ids.length - 3} more` : ""}`);
  return `. ${parts.length ? `Tools: ${parts.join("; ")}` : "No tool changes"}`;
}

function eventText(event: ActivityEvent): string {
  const release = `version ${event.version ?? "?"}${event.revision === undefined ? "" : ` as revision ${event.revision}`}${by(event)}${changes(event.diff)}`;
  switch (event.type) {
    case "release.published": return `Published ${release}`;
    case "release.rolled_back": return `Rolled back to ${release}`;
    case "checks.completed":
      return `Checked version ${event.version ?? "?"}: ${(event.checks ?? []).map(({ name, status }) => `${name} ${status}`).join(", ") || "no results"}`;
    case "tool.called":
      return `Called ${event.tool ?? "a tool"}${event.statusCode === undefined ? "" : `, HTTP ${event.statusCode}`}${event.latencyMs === undefined ? "" : `, ${event.latencyMs} ms`}${event.client ? `, from ${event.client}` : ""}`;
    case "descriptions.suggested": return `Asked for suggested tool descriptions${by(event)}`;
    default: return event.type;
  }
}

/** Text for people. The input has already been redacted and stripped of control characters. */
export function render(output: Output): string {
  const lines: string[] = [];
  const data = output.data ?? {};
  if (output.error && output.state !== "problems_found") lines.push(`Error: ${output.error.message} (${output.error.code})`);
  else lines.push(HEADLINE[output.state] ?? output.state);
  if (typeof data.root === "string") lines.push(`Project folder: ${data.root}`);
  if (typeof data.file === "string") lines.push(`File: ${data.file}`);
  if (typeof data.upstream === "string") lines.push(`Upstream: ${data.upstream} (auth: ${data.auth})`);
  if (data.userKey) lines.push(`Each person adds their own key in the browser, sent as ${(data.userKey as { header: string }).header}. There is no shared key to enter.`);
  for (const binding of (data.bindings as { secretRef: string; header: string }[] | undefined) ?? []) {
    lines.push(`Needed at approval: ${binding.secretRef}, sent as ${binding.header}. Enter it in the browser, never here.`);
  }
  if (output.command === "discover" && data.routes) {
    const scan = data as unknown as import("./discovery").Discovery;
    lines.push(`${scan.filesScanned} files scanned, ${scan.skipped.length} skipped`);
    for (const route of scan.routes) {
      const location = route.evidence[0];
      lines.push(`  [${route.app}] ${route.method} ${route.path}  ${location.file}:${location.line}`);
      for (const issue of route.ambiguities) lines.push(`    ${issue.severity}: ${issue.message}`);
    }
    for (const hint of scan.authHints) lines.push(`  Sign-in hint: ${hint.what} (${hint.file}:${hint.line})`);
  }
  for (const { file, operations, address } of (data.openapi as OpenApiFile[] | undefined) ?? []) {
    lines.push(`  OpenAPI file: ${file} (${operations} operations${address ? `, ${address}` : ", no public address"})`);
  }
  if (output.state === "no_config") {
    for (const app of data.apps as { id: string; routes: number }[]) lines.push(`  App: ${app.id} (${app.routes} routes)`);
  }
  for (const change of (data.changes as Parameters<typeof changeLines>[0][] | undefined) ?? []) lines.push(...changeLines(change));
  for (const item of (data.assistants as { label: string; folder: string; skill: string; mcp?: string; mcpConfig?: string }[] | undefined) ?? []) {
    lines.push(`  ${item.label}: skill ${item.skill} (${item.folder})${item.mcp ? `, management MCP ${MCP_WORDS[item.mcp] ?? item.mcp} (${item.mcpConfig})` : ""}`);
  }
  for (const step of (data.manual as string[] | undefined) ?? []) lines.push(step);
  const tools = data.tools as ToolLine[] | undefined;
  if (tools) {
    lines.push("", `Tools (${tools.filter((tool) => tool.enabled).length} of ${tools.length} on)`);
    for (const tool of tools) {
      const inputs = tool.parameters.map((parameter) => `${parameter.name}${parameter.required ? "" : "?"}`).join(", ");
      lines.push(`  ${tool.enabled ? "on " : "off"}  ${tool.name}(${inputs})  ${tool.effect}  ${tool.request}`);
      if (tool.graphql) lines.push(`       ${tool.graphql.query.replace(/\s+/g, " ")}`);
    }
  }
  if (output.command === "import-docs" && data.fields) {
    const { fields, skipped } = data as unknown as AssistedDraft;
    lines.push("", "A person has to confirm");
    for (const field of fields) {
      if (field.review) lines.push(`  ${field.path}: ${source(field)}${field.note ? `. ${field.note}` : ""}`);
    }
    for (const issue of skipped) lines.push(`Skipped: ${issueText(issue)}`);
  }
  if (output.command === "import-graphql") {
    for (const issue of (data.skipped as Issue[] | undefined) ?? []) lines.push(`Skipped: ${issueText(issue)}`);
  }
  const diff = data.diff as ToolDiff | null | undefined;
  if (diff) {
    lines.push("", "Changes");
    for (const [sign, ids] of [["+", diff.added], ["-", diff.removed], ["~", diff.changed]] as const) for (const id of ids) lines.push(`  ${sign} ${id}`);
    if (diff.added.length + diff.removed.length + diff.changed.length === 0) lines.push("  No tool changes");
    if (output.state === "dry_run") lines.push(diff.requiresApproval ? "  The owner has to approve this." : "  No new approval needed.");
  }
  if (output.state === "releases_listed") {
    const line = (label: string, change: Change | null) => { if (change) lines.push(`    ${label} ${when(change.at)}${by(change)}${changes(change.diff)}`); };
    const releases = data.releases as Release[];
    if (!releases.length) lines.push("  Nothing has been published yet.");
    for (const release of releases) {
      lines.push(`  version ${release.version}${release.live ? "  LIVE" : ""}`);
      line("Published", release.published);
      line("Restored by rollback", release.restored);
    }
  }
  if (output.state === "activity_listed") {
    const events = data.events as ActivityEvent[];
    if (!events.length) lines.push("  Nothing has happened yet.");
    for (const event of events) lines.push(`  ${when(event.createdAt)}  ${eventText(event)}`);
  }
  if (output.projectId) lines.push(`Project: ${output.projectId}${output.revision === null ? "" : `, revision ${output.revision}`}${typeof data.version === "number" ? `, version ${data.version}` : ""}`);
  if (output.endpoint) lines.push(`Endpoint: ${output.endpoint}`);
  for (const check of output.checks) lines.push(`  ${check.name}: ${check.status}${check.message ? ` (${check.message})` : ""}`);
  for (const item of (data.diagnostics as { name: string; status: string; message: string }[] | undefined) ?? []) {
    lines.push(`  ${item.status.padEnd(7)}  ${item.name}: ${item.message}`);
  }
  const connect = data.connect as Connection | undefined;
  if (connect) lines.push("", "Connect a customer", ...connect.steps.map((step) => `  ${step}`), `  To verify: ${connect.verify}`, "");
  for (const warning of output.warnings) lines.push(`Warning: ${warning}`);
  if (output.next) {
    const { action, message, ask, url, resume, expiresAt } = output.next;
    // The connection steps above say this already.
    if (action !== "connect_client" || !connect) lines.push(message);
    if (ask) lines.push(`Question: ${ask}`);
    if (url) lines.push(`Open: ${url}${typeof data.userCode === "string" ? ` (code ${data.userCode})` : ""}${expiresAt ? `, expires ${expiresAt}` : ""}`);
    if (resume) lines.push(`Next: ${resume}`);
  }
  return `${lines.join("\n")}\n`;
}

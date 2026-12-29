import { canonicalJson } from "../../../packages/core/src/canonical";
import { diffTools } from "../../../packages/core/src/diff";
import type { Config, Issue, Tool } from "../../../packages/core/src/types";
import { validateConfig } from "../../../packages/core/src/validate";
import { InvalidSyntax, parseText } from "../../../packages/cli/src/structured";

export type Report = { ok: boolean; changed: boolean; requiresApproval: boolean; notice: string; markdown: string };

/** GitHub drops a step summary over 1 MiB. */
const MAX_DIFF_CHARACTERS = 200_000;
const LIMIT_NOTE = "This compares files with the base branch. It does not check the live project or publish anything.";

type Side = { state: "missing" } | { state: "valid"; config: Config } | { state: "invalid"; errors: Issue[] };

function parse(bytes: Uint8Array | null, path: string): Side {
  if (!bytes) return { state: "missing" };
  let value: unknown;
  try {
    value = parseText(new TextDecoder("utf-8", { fatal: true }).decode(bytes), path);
  } catch (error) {
    const problem = error instanceof InvalidSyntax ? error.message : "is not valid UTF-8 text";
    return { state: "invalid", errors: [{ path: "", message: `The file ${problem}.` }] };
  }
  const result = validateConfig(value);
  return result.ok ? { state: "valid", config: result.config } : { state: "invalid", errors: result.errors };
}

/** Shows control, invisible and text-direction characters as escapes instead of letting them act. */
const visible = (text: string) => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (character) =>
  [...Array(character.length).keys()].map((i) => `\\u${character.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""));

/** Nothing inside a code fence is interpreted. The fence is longer than any run of backticks in the content. */
function fence(lines: string[], language: string): string {
  const text = lines.join("\n");
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const mark = "`".repeat(longest + 1);
  return `${mark}${language}\n${text}\n${mark}`;
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function toolFields(tool: Tool): Record<string, unknown> {
  const { id: _id, parameters, ...fields } = tool;
  void _id;
  return { ...fields, ...Object.fromEntries(parameters.map((parameter) => {
    const { name, in: location, ...rest } = parameter;
    return [`${location} parameter ${JSON.stringify(name)}`, rest];
  })) };
}

function changedFields(before: Record<string, unknown>, after: Record<string, unknown>, indent = ""): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
    const [old, next] = [before[key], after[key]].map((value) => (value === undefined ? undefined : canonicalJson(value)));
    if (old === next) return [];
    return [...(old === undefined ? [] : [`- ${indent}${key}: ${old}`]), ...(next === undefined ? [] : [`+ ${indent}${key}: ${next}`])];
  });
}

const upstreamFields = ({ name, upstream }: Config) => ({ "server name": name, "API address": upstream.baseUrl, auth: upstream.auth });

function diffLines(before: Config, after: Config, isNew: boolean): { lines: string[]; notice: string; requiresApproval: boolean } {
  const diff = diffTools(before, after);
  const [old, next] = [before, after].map(({ tools }) => new Map(tools.map((tool) => [tool.id, tool])));
  const upstream = changedFields(isNew ? {} : upstreamFields(before), upstreamFields(after));
  const enabled = (id: string) => next.get(id)?.enabled === true;
  const enabledFirst = (ids: string[]) => [...ids].sort((a, b) => Number(enabled(b)) - Number(enabled(a)));

  // Tools people can call come first, so a long diff is cut where it matters least.
  const blocks: string[][] = upstream.length ? [["  Server", ...upstream]] : [];
  const entries = enabledFirst([...diff.added, ...diff.changed]).map((id) => {
    const [was, now] = [old.get(id), next.get(id)!];
    const fields = changedFields(was ? toolFields(was) : {}, toolFields(now), "  ");
    const label = `${now.method} ${now.path}, ${now.effect}, ${now.enabled ? "ON" : "off"}`;
    return [`${was ? "!" : "+"} ${was ? "Changed" : "Added"} tool ${id} (${label})`, ...(fields.length ? fields : ["    Same definition, but the API address or auth changed."])];
  });
  blocks.push(...entries);
  for (const id of diff.removed) {
    const tool = old.get(id)!;
    blocks.push([`- Removed tool ${id} (${tool.method} ${tool.path}, ${tool.effect}, was ${tool.enabled ? "ON" : "off"})`]);
  }
  const turnedOn = [...diff.added, ...diff.changed].filter((id) => enabled(id) && !old.get(id)?.enabled).length;
  const notice = [
    `${diff.added.length} added`, `${diff.changed.length} changed`, `${diff.removed.length} removed`, `${count(turnedOn, "tool")} turned on`,
    ...(upstream.length && !isNew ? ["server settings changed"] : []),
  ].join(", ");
  return { lines: blocks.flatMap((block, i) => (i ? ["", ...block] : block)), notice, requiresApproval: diff.requiresApproval };
}

/** The file name decides between JSON and YAML, as in the CLI. */
export function report(baseBytes: Uint8Array | null, headBytes: Uint8Array | null, path: string): Report {
  const [base, head] = [parse(baseBytes, path), parse(headBytes, path)];
  const page = (...parts: string[]) => `${["## Vayro config", ...parts].join("\n\n")}\n`;
  const quiet = { ok: true, changed: false, requiresApproval: false };

  if (head.state === "missing") {
    if (base.state === "missing") {
      const notice = "No Vayro config was found at this path, before or after the change.";
      return { ...quiet, notice, markdown: page(notice) };
    }
    const notice = "This pull request deletes the Vayro config. A deployed project keeps running.";
    return { ...quiet, changed: true, notice, markdown: page(notice, LIMIT_NOTE) };
  }
  if (head.state === "invalid") {
    const shown = head.errors.slice(0, 20).map(({ path, message }) => (path ? `${path}: ${message}` : message));
    if (head.errors.length > shown.length) shown.push(`and ${head.errors.length - shown.length} more`);
    const notice = `The Vayro config is not valid (${count(head.errors.length, "problem")}).`;
    return { ok: false, changed: true, requiresApproval: true, notice, markdown: page(`**${notice}** No diff can be shown.`, fence(shown.map(visible), "text")) };
  }

  const isNew = base.state !== "valid";
  const before: Config = isNew ? { ...head.config, tools: [] } : base.config;
  const compared = diffLines(before, head.config, isNew);
  if (!compared.lines.length) {
    const notice = "No change to the Vayro config.";
    return { ...quiet, notice, markdown: page(notice) };
  }
  // Anything without a valid earlier config is a first deploy as far as this diff can tell.
  const requiresApproval = isNew || compared.requiresApproval;
  const verdict = requiresApproval ? "Adds or widens access" : "No new access";

  let size = 0;
  const kept = compared.lines.map(visible).filter((line) => (size += line.length + 1) <= MAX_DIFF_CHARACTERS);
  const hidden = compared.lines.length - kept.length;
  return {
    ok: true, changed: true, requiresApproval, notice: `${verdict}: ${compared.notice}.`,
    markdown: page(
      `**${verdict}.** ${compared.notice[0].toUpperCase()}${compared.notice.slice(1)}.`,
      ...(base.state === "missing" ? ["The base branch has no config, so everything is new."] : []),
      ...(base.state === "invalid" ? ["The config on the base branch is not valid, so everything is shown as new."] : []),
      ...(hidden ? [`**The diff is too long. ${count(hidden, "line")} not shown. Review the file itself.**`] : []),
      fence(kept, "diff"),
      ...(requiresApproval ? ["Vayro asks the project owner to approve this kind of change in the browser when it is deployed."] : []),
      LIMIT_NOTE,
    ),
  };
}

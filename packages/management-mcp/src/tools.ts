import type { Output } from "../../cli/src/types";

type Arguments = Record<string, unknown>;
type Tool = {
  title: string;
  description: string;
  properties: Record<string, unknown>;
  /** Contacts the Vayro API. The other tools only read local files. */
  online: boolean;
  /** The whole CLI invocation. Arguments are checked here and never add an option of their own. */
  command(args: Arguments): string[];
};

export class InvalidArguments extends Error {}

/** Every CLI command this server can run. None publishes, rolls back, revokes or writes project files. */
const TOOLS: Record<string, Tool> = {
  vayro_doctor: {
    title: "Check local Vayro setup",
    description: "Check the config, project link and saved access on this machine. Offline. Reports whether access exists, never its value.",
    properties: {}, online: false, command: () => ["doctor"],
  },
  vayro_discover: {
    title: "Find API routes",
    description: "Scan the project's source for Next.js, FastAPI and Express routes without running it. Offline. Returns file and line evidence, and creates no config.",
    properties: {}, online: false, command: () => ["discover"],
  },
  vayro_preview: {
    title: "Preview the Vayro config",
    description: "Validate the local config and list its tools, API address and the credentials the owner still has to enter. Offline.",
    properties: {}, online: false, command: () => ["preview"],
  },
  vayro_status: {
    title: "Read the live release",
    description: "Read the live revision, version and endpoint of the linked project. Needs access the owner has already approved through the Vayro CLI.",
    properties: {}, online: true, command: () => ["status"],
  },
  vayro_releases: {
    title: "List releases",
    description: "List published versions of the linked project, newest first, with the live one marked, whether a CLI grant or an owner in the browser published each, and which tools changed. Needs access the owner has already approved.",
    properties: {}, online: true, command: () => ["releases"],
  },
  vayro_activity: {
    title: "Read recent activity",
    description: "List the linked project's recent releases, checks and tool calls, newest first. Tool calls show the tool, status and duration, never their arguments or results. Needs access the owner has already approved.",
    properties: {}, online: true, command: () => ["activity"],
  },
  vayro_dry_run: {
    title: "Dry-run a deploy",
    description: "Compare the local config with the live release and report added, removed and changed tools and whether the owner has to approve. Sends the config to Vayro if the project is linked. Never publishes.",
    properties: {
      expectedRevision: {
        description: "Live revision this change is based on, or \"latest\". Defaults to the last revision deployed from this directory.",
        anyOf: [{ type: "integer", minimum: 0 }, { type: "string", const: "latest" }],
      },
    },
    online: true,
    command: ({ expectedRevision: revision }) => {
      if (revision === undefined) return ["deploy", "--dry-run"];
      if (revision !== "latest" && !(Number.isSafeInteger(revision) && (revision as number) >= 0 && (revision as number) < 1e15)) {
        throw new InvalidArguments("expectedRevision must be a whole number or \"latest\".");
      }
      return ["deploy", "--dry-run", `--expected-revision=${revision}`];
    },
  },
};

export const listTools = () => Object.entries(TOOLS).map(([name, tool]) => ({
  name,
  title: tool.title,
  description: tool.description,
  inputSchema: { type: "object", properties: tool.properties, additionalProperties: false },
  annotations: { title: tool.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: tool.online },
}));

export const isTool = (name: unknown): name is string => typeof name === "string" && Object.hasOwn(TOOLS, name);

export function commandFor(name: string, args: Arguments): string[] {
  const tool = TOOLS[name];
  if (Object.keys(args).some((key) => !Object.hasOwn(tool.properties, key))) {
    const allowed = Object.keys(tool.properties);
    throw new InvalidArguments(allowed.length ? `${name} accepts only ${allowed.join(", ")}.` : `${name} takes no arguments.`);
  }
  return tool.command(args);
}

export type ManagementResult = {
  schema: "vayro.management/1"; tool: string; ok: boolean; state: string;
  projectId: string | null; revision: number | null; endpoint: string | null;
  warnings: string[]; error: Output["error"]; data: Record<string, unknown>;
  /** What the person should do next, a question for them, and a command for them to run. The command may publish or ask for approval, so this server never runs it. */
  forOwner: { action: string; message: string; ask?: string; command?: string; url?: string; expiresAt?: string } | null;
};

export function failure(tool: string, code: string, message: string): ManagementResult {
  return {
    schema: "vayro.management/1", tool, ok: false, state: "failed", projectId: null, revision: null, endpoint: null,
    warnings: [], error: { code, message }, data: {}, forOwner: null,
  };
}

export function fromCli(tool: string, result: Output): ManagementResult {
  const { ok, state, projectId, revision, endpoint, warnings, error, data = {}, next } = result;
  return {
    schema: "vayro.management/1", tool, ok, state, projectId, revision, endpoint, warnings, error, data,
    forOwner: next && {
      action: next.action,
      message: next.message,
      ...(next.ask ? { ask: next.ask } : {}),
      ...(next.resume ? { command: next.resume } : {}),
      ...(next.url ? { url: next.url } : {}),
      ...(next.expiresAt ? { expiresAt: next.expiresAt } : {}),
    },
  };
}

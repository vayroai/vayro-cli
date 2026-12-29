import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, type Stats } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { canonicalJson, sha256Hex } from "../../core/src/canonical";
import { command, type Context } from "./context";
import { readInput, writeAtomic } from "./files";
import { isExact, parseObject, removeMember, setMember } from "./jsonText";
import { terminal } from "./review";
import { isObject, shellQuote } from "./safe";
import { CliError, EXIT, type Io, type Next, type Outcome } from "./types";

/**
 * Puts the Vayro skill where each assistant looks for project skills, and takes it out again. Works offline
 * and only inside the project. A manifest records the hash of everything written, so a file someone else
 * wrote or edited is never replaced or deleted without a person agreeing to that file.
 */

type Client = "claude" | "cursor" | "codex";
type ClientInfo = {
  label: string;
  /** Project folder the assistant reads the skill from. */
  skill: string;
  /** Present when the assistant is used in this project. */
  marks: string[];
  home: string;
  /** Set by the assistant for the commands it runs. */
  env?: string[];
  /** Project MCP config, and what the assistant replaces with the project's path. */
  mcp?: { file: string; root: string };
};
// Checked on 2026-12-29. Sources: code.claude.com/docs/en/skills and /mcp, cursor.com/docs/skills and /mcp,
// learn.chatgpt.com/docs/build-skills (Codex).
const CLIENTS: Record<Client, ClientInfo> = {
  claude: {
    label: "Claude Code", skill: ".claude/skills/vayro", marks: [".claude"], home: ".claude", env: ["CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION"],
    mcp: { file: ".mcp.json", root: "${CLAUDE_PROJECT_DIR:-.}" },
  },
  cursor: {
    label: "Cursor", skill: ".cursor/skills/vayro", marks: [".cursor"], home: ".cursor", env: ["CURSOR_AGENT"],
    mcp: { file: ".cursor/mcp.json", root: "${workspaceFolder}" },
  },
  codex: { label: "Codex", skill: ".agents/skills/vayro", marks: [".codex", ".agents"], home: ".codex" },
};
const NAMES = Object.keys(CLIENTS) as Client[];

/** True for a command an assistant runs. It gets JSON and is never prompted. */
export const inAgent = (env: Io["env"]) => [...NAMES.flatMap((name) => CLIENTS[name].env ?? []), "AI_AGENT"].some((name) => !!env[name]);

const MANIFEST = ".vayro/agent.json";
const SERVER = "vayro-management";
const SERVER_FILE = "node_modules/vayro-management-mcp/dist/server.js";
const DOCS_PAGE = "https://vayro.ai/docs/cli";

type Manifest = {
  version: 1;
  /** Path to the SHA-256 of what was written there. */
  files: Record<string, string>;
  /** MCP config file to the entry written into it. `created` means the whole file is ours. */
  mcp: Record<string, { entry: string; created: boolean }>;
  /** Folders that did not exist before. Removed again when empty. */
  dirs: string[];
};

export type AgentOptions = { action: string; client?: string; mcp: boolean; yes: boolean };

const usage = (message: string) => new CliError("usage", `${message} See vayro --help.`, EXIT.invalid);

export async function agent(context: Context, options: AgentOptions): Promise<Outcome> {
  const { action } = options;
  if (options.mcp && action !== "add") throw usage("--mcp goes with agent add. agent remove takes the server out as well.");
  if (action === "status") {
    if (options.yes) throw usage("agent status changes nothing, so it does not take --yes.");
    return status(context, options);
  }
  if (action === "add") return add(context, options);
  if (action === "remove") return remove(context, options);
  throw usage("Use vayro agent add, vayro agent remove or vayro agent status.");
}

/**
 * The project these commands write to: the repository around the current folder, or that folder when there is
 * none. Never the folder of a config named with --file, and never one that covers more than a project.
 */
export function assistantRoot({ cwd, home }: Pick<Io, "cwd" | "home">, retry: string): string {
  const start = realpathSync(cwd);
  const tooWide = (dir: string) => dirname(dir) === dir || sameFolder(dir, home);
  if (tooWide(start)) {
    throw new CliError("not_a_project", `${start} is ${dirname(start) === start ? "the top of the file system" : "your home folder"}, not a project. The skill would apply far beyond one project, so nothing was changed.`, EXIT.invalid, {
      next: { action: "ask_person", message: "Run this inside a project. Change to the folder the person opens in their assistant, then run the same command.", ask: "Which project folder should have the skill?", resume: retry },
    });
  }
  for (let dir = start; !tooWide(dir); dir = dirname(dir)) if (existsSync(join(dir, ".git"))) return dir;
  return start;
}

/** By identity, because one folder can be spelled in several ways. */
function sameFolder(a: string, b: string): boolean {
  try {
    const x = statSync(a, { bigint: true }), y = statSync(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

function parseClients(value: string): Client[] {
  const names = value.split(",").map((name) => name.trim());
  if (names.includes("all")) return NAMES;
  if (!names.every((name): name is Client => Object.hasOwn(CLIENTS, name))) throw usage("--client must be claude, cursor, codex or all.");
  return NAMES.filter((name) => names.includes(name));
}

/** Assistants with settings in this project or running this command. Failing that, those set up on this machine. */
function detect(context: Context): Client[] {
  const { env, home } = context.io;
  const here = NAMES.filter((name) => CLIENTS[name].marks.some((mark) => existsSync(join(context.root, mark))) || CLIENTS[name].env?.some((item) => !!env[item]));
  return here.length ? here : NAMES.filter((name) => existsSync(join(home, CLIENTS[name].home)));
}

// ---------------------------------------------------------------- files

const unsafe = (path: string) => new CliError("unsafe_path", `${path} is, or is inside, a symbolic link or something that is not an ordinary file. Nothing was changed.`, EXIT.invalid, {
  next: { action: "ask_person", message: `Do not follow or replace it. The person can remove ${path}, or the link above it, and run this again.` },
});

/** Every part of the path must be a real folder in the project, or not exist yet. */
function statInside(root: string, path: string): Stats | undefined {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const stat = lstatSync(join(root, ...parts.slice(0, i)), { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isDirectory()) throw unsafe(path);
  }
  const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw unsafe(path);
  return stat;
}
const readInside = (root: string, path: string) => (statInside(root, path) ? readInput(join(root, path)) : null);

function writeInside(root: string, path: string, text: string, manifest: Manifest): void {
  const mode = statInside(root, path)?.mode ?? 0o644;
  const parts = dirname(path).split("/").filter((part) => part !== ".");
  parts.forEach((_, i) => {
    const dir = parts.slice(0, i + 1).join("/");
    if (existsSync(join(root, dir))) return;
    mkdirSync(join(root, dir));
    if (!manifest.dirs.includes(dir)) manifest.dirs.push(dir);
  });
  writeAtomic(join(root, path), text, mode & 0o777);
  // The mode given to open() is narrowed by the umask, and an existing file keeps the mode it had.
  if (process.platform !== "win32") chmodSync(join(root, path), mode & 0o777);
}

const skillPath = (path: string) => NAMES.some((name) => path.startsWith(`${CLIENTS[name].skill}/`)) &&
  path.split("/").every((part) => /^[\w.-]+$/.test(part) && !/^\.+$/.test(part));
const parentOf = (dir: string) => NAMES.some((name) => `${CLIENTS[name].skill}/references`.startsWith(`${dir}/`) || CLIENTS[name].skill === dir || dir === `${CLIENTS[name].skill}/references`);
const isHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** It may come from someone else's repository, so it can only name paths this command writes. */
function readManifest(root: string): Manifest {
  const text = readInside(root, MANIFEST);
  if (text === null) return { version: 1, files: {}, mcp: {}, dirs: [] };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const mcpFiles = NAMES.flatMap((name) => CLIENTS[name].mcp?.file ?? []);
  if (!isObject(value) || value.version !== 1 || !isObject(value.files) || !isObject(value.mcp) || !Array.isArray(value.dirs) ||
      !Object.entries(value.files).every(([path, hash]) => skillPath(path) && isHash(hash)) ||
      !Object.entries(value.mcp).every(([path, item]) => mcpFiles.includes(path) && isObject(item) && isHash(item.entry) && typeof item.created === "boolean") ||
      !value.dirs.every((dir) => typeof dir === "string" && (dir === ".vayro" || parentOf(dir)))) {
    throw new CliError("invalid_agent_manifest", `${MANIFEST} is not a valid record of what was added. Delete it, then run agent status.`, EXIT.invalid);
  }
  return value as Manifest;
}

function saveManifest(root: string, manifest: Manifest): void {
  if (Object.keys(manifest.files).length || Object.keys(manifest.mcp).length) {
    writeInside(root, MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`, manifest);
    return;
  }
  if (statInside(root, MANIFEST)) rmSync(join(root, MANIFEST));
}

/** The skill shipped with this CLI, by path inside the skill folder. */
function packagedSkill(dist: string): Map<string, string> {
  const root = join(dist, "skill", "vayro");
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else files.set(path, readInput(join(root, path)));
    }
  };
  try {
    walk("");
  } catch { /* reported below */ }
  const empty = [...files].find(([, text]) => !text.trim())?.[0];
  if (!files.has("SKILL.md") || empty) {
    throw new CliError("skill_missing", `This copy of the CLI ${empty ? `has an empty skill file, ${empty}` : "does not contain the skill"}. Nothing was changed. Install the CLI again from where it came from.`);
  }
  return files;
}

// ---------------------------------------------------------------- diff

/** Changed lines only, marked + and -, with where they are. */
export function lineDiff(before: string, after: string): string[] {
  const a = before.split("\n"), b = after.split("\n");
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const x = a.slice(start, endA), y = b.slice(start, endB);
  if (x.length * y.length > 4_000_000) return [`@@ line ${start + 1}`, ...x.map((line) => `-${line}`), ...y.map((line) => `+${line}`)];
  const width = y.length + 1;
  const common = new Uint32Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) {
    common[i * width + j] = x[i] === y[j] ? common[(i + 1) * width + j + 1] + 1 : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
  }
  const out: string[] = [];
  let i = 0, j = 0, same = true;
  const mark = (line: string) => {
    if (same) out.push(`@@ line ${start + i + 1}`);
    same = false;
    out.push(line);
  };
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { i++; j++; same = true; }
    else if (i < x.length && (j === y.length || common[(i + 1) * width + j] >= common[i * width + j + 1])) { mark(`-${x[i]}`); i++; }
    else { mark(`+${y[j]}`); j++; }
  }
  return out;
}

// ---------------------------------------------------------------- plan

type Action = "create" | "update" | "delete" | "replace" | "unchanged" | "keep";
/** `text` is what the file will hold, or null to delete it. `conflict` needs a yes for this very file. */
type Change = { path: string; action: Action; text?: string | null; conflict?: boolean; diff?: string[]; adds?: string[]; note?: string };
const isWrite = ({ action }: Change) => action !== "unchanged" && action !== "keep";

async function planSkill(context: Context, clients: Client[], manifest: Manifest): Promise<Change[]> {
  const skill = packagedSkill(context.io.dist);
  const changes: Change[] = [];
  for (const { skill: dir } of clients.map((name) => CLIENTS[name])) {
    for (const [name, text] of skill) {
      const path = `${dir}/${name}`;
      const current = readInside(context.root, path);
      if (current === null) changes.push({ path, action: "create", text });
      else if (current === text) changes.push({ path, action: "unchanged" });
      else {
        const ours = manifest.files[path] === await sha256Hex(current);
        changes.push({
          path, action: ours ? "update" : "replace", text, diff: lineDiff(current, text),
          ...(ours ? {} : { conflict: true, note: "Vayro did not write this version of the file" }),
        });
      }
    }
    // A file an older version of the skill had.
    for (const path of Object.keys(manifest.files).filter((path) => path.startsWith(`${dir}/`) && !skill.has(path.slice(dir.length + 1)))) {
      changes.push(await planDelete(context, manifest, path));
    }
  }
  return changes;
}

async function planDelete(context: Context, manifest: Manifest, path: string): Promise<Change> {
  const current = readInside(context.root, path);
  if (current === null) return { path, action: "unchanged", note: "already gone" };
  return manifest.files[path] === await sha256Hex(current) ? { path, action: "delete", text: null }
    : { path, action: "keep", note: "edited since it was added, so it is left alone" };
}

type McpFile = { text: string | null; input: Record<string, unknown>; servers: Record<string, unknown> };

/** The file as it is now, or null when it is not plain JSON with an object of servers. */
function readMcp(root: string, file: string): McpFile | null {
  const text = readInside(root, file);
  const input = text === null ? {} : parseObject(text);
  const servers = input && Object.hasOwn(input, "mcpServers") ? input.mcpServers : {};
  return input && isObject(servers) ? { text, input, servers } : null;
}
/** Someone else's file is changed only when nothing in it can get lost on the way. */
const isSafe = ({ text, input }: McpFile) => text === null || isExact(text, input);

const entryLines = (entry: unknown) => JSON.stringify({ [SERVER]: entry }, null, 2).split("\n");
const byHand = (context: Context, clients: Client[], file: string, entry: unknown) =>
  new CliError("mcp_config_unreadable", `${file} cannot be changed safely, so nothing was changed. It is not plain JSON, or it has something that would be lost, such as a comment, a repeated key or a very long number. Add the server by hand.`, EXIT.invalid, {
    data: { root: context.root, clients, manual: [`Add this to "mcpServers" in ${file} yourself:`, ...entryLines(entry).slice(1, -1)] },
    next: {
      action: "ask_person", message: `Show the person data.manual. They add it to ${file} themselves. Do not rewrite that file for them. The command below adds the skill on its own.`,
      ask: "Will you add the server to that file yourself? Shall I add the skill without it?", resume: `vayro agent add --client ${clients.join(",")}`,
    },
  });

/** The management server that came with this copy of the CLI. */
const besideCli = (context: Context) => join(context.io.dist, "..", "..", "vayro-management-mcp", "dist", "server.js");

/** The folder that holds the config, seen from where the command was run. The project itself when there is none. */
function configFolder(context: Context): string {
  const { root } = context;
  for (let dir = realpathSync(context.io.cwd); dir !== root && dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, "vayro.json"))) return `/${relative(root, dir).split(sep).join("/")}`;
  }
  return "";
}

function serverPath(context: Context, clients: Client[], root: string): { command: string; args: string[]; shared: boolean } {
  const installed = existsSync(join(context.root, SERVER_FILE));
  const beside = besideCli(context);
  if (!installed && !existsSync(beside)) {
    throw new CliError("management_mcp_missing", "--mcp needs Vayro's management server, which is not here. It is installed together with this package, so installing the package again brings it back. Nothing was changed.", EXIT.invalid, {
      next: {
        action: "ask_person", message: "Installing the vayro-cli package again brings the server with it. Do not guess another package name. The skill works without it.",
        ask: "Shall I add the skill on its own?", url: DOCS_PAGE, resume: `vayro agent add --client ${clients.join(",")}`,
      },
    });
  }
  return { command: "node", args: [installed ? `${root}/${SERVER_FILE}` : beside, "--project-dir", root + configFolder(context)], shared: installed };
}

/** True for an entry this CLI could have written. A record is not proof, because it can come with the repository. */
function isOurs(context: Context, root: string, entry: unknown): boolean {
  if (!isObject(entry) || !Array.isArray(entry.args)) return false;
  const [server, , dir] = entry.args;
  if (typeof dir !== "string" || (dir !== root && !dir.startsWith(`${root}/`)) || dir.split("/").includes("..")) return false;
  return [`${root}/${SERVER_FILE}`, besideCli(context)].includes(server) &&
    canonicalJson(entry) === canonicalJson({ command: "node", args: [server, "--project-dir", dir] });
}

async function planMcp(context: Context, clients: Client[], manifest: Manifest): Promise<{ changes: Change[]; entries: Record<string, string>; manual: string[] }> {
  const changes: Change[] = [], manual: string[] = [], entries: Record<string, string> = {};
  for (const name of clients) {
    const { mcp } = CLIENTS[name];
    if (!mcp) {
      const { command, args } = serverPath(context, clients, context.root);
      manual.push(`Codex keeps MCP servers in its own settings, so add this one yourself: codex mcp add ${SERVER} -- ${[command, ...args].map(shellQuote).join(" ")}`);
      continue;
    }
    const { shared, ...entry } = serverPath(context, clients, mcp.root);
    const file = readMcp(context.root, mcp.file);
    if (!file || !isSafe(file)) throw byHand(context, clients, mcp.file, entry);
    const existing = Object.hasOwn(file.servers, SERVER) ? file.servers[SERVER] : undefined;
    const hash = await sha256Hex(canonicalJson(entry));
    if (existing !== undefined && canonicalJson(existing) === canonicalJson(entry)) {
      changes.push({ path: mcp.file, action: "unchanged" });
      continue;
    }
    if (existing !== undefined && manifest.mcp[mcp.file]?.entry !== await sha256Hex(canonicalJson(existing))) {
      throw new CliError("agent_conflict", `${mcp.file} already has a server called ${SERVER} that this command did not write. Nothing was changed. Rename or remove it first.`, EXIT.invalid);
    }
    entries[mcp.file] = hash;
    const { text } = file;
    const notes = [text === null ? "" : "nothing else in the file changes", shared ? "" : "it has a path from this machine, so do not commit it"].filter(Boolean);
    // Other servers in the file can hold credentials, so only our own entry is ever shown.
    const shown = existing === undefined ? { adds: entryLines(entry) } : { diff: lineDiff(entryLines(existing).join("\n"), entryLines(entry).join("\n")) };
    changes.push({
      path: mcp.file, action: text === null ? "create" : "update", ...shown, ...(notes.length ? { note: notes.join("; ") } : {}),
      text: text === null ? `${JSON.stringify({ mcpServers: { [SERVER]: entry } }, null, 2)}\n`
        : Object.hasOwn(file.input, "mcpServers") ? setMember(text, ["mcpServers"], SERVER, entry) : setMember(text, [], "mcpServers", { [SERVER]: entry }),
    });
  }
  return { changes, entries, manual };
}

// ---------------------------------------------------------------- commands

const WORDS: Record<Action, string> = {
  create: "create", update: "change", delete: "delete", replace: "replace", unchanged: "no change", keep: "keep",
};
/** For people. Diffs are lists of lines, because control characters are stripped from every string. */
export const changeLines = ({ path, action, diff, adds, note }: Pick<Change, "path" | "action" | "diff" | "adds" | "note">): string[] => [
  `  ${WORDS[action].padEnd(9)}  ${path}${note ? ` (${note})` : ""}`,
  ...(diff ?? []).map((line) => `      ${line}`), ...(adds ?? []).map((line) => `      + ${line}`),
];
const publicChange = ({ text: _text, ...change }: Change) => change;

/** Asks about the plan, or refuses it. Returns the changes to make, or an outcome that ends the command. */
async function agree(context: Context, options: AgentOptions, clients: Client[], changes: Change[], data: Record<string, unknown>): Promise<Change[] | Outcome> {
  const conflicts = changes.filter(({ conflict }) => conflict);
  const again = `vayro agent ${options.action} --client ${clients.join(",")}${options.mcp ? " --mcp" : ""}`;
  if (conflicts.length && (options.yes || !context.interactive)) {
    return {
      ok: false, exit: EXIT.invalid, state: "agent_conflict", data,
      error: { code: "agent_conflict", message: `${conflicts.map(({ path }) => path).join(", ")} already exists and Vayro did not write it. Nothing was changed.` },
      next: {
        action: "ask_person", message: "Show the person data.changes. --yes never replaces someone else's file. They can move the file, or run the command in their own terminal and answer for each one.",
        ask: "This skill file is already here with different text. Do you want to keep it or replace it?", resume: again,
      },
    };
  }
  if (options.yes || !changes.some(isWrite)) return changes.filter(isWrite);
  if (!context.interactive) {
    return {
      ok: false, exit: EXIT.approval, state: "confirmation_required", data,
      error: { code: "confirmation_required", message: "Nothing was changed. These files need a yes first." },
      next: {
        action: "ask_person", message: "Show the person every file in data.changes. Run the command below only if they agree.",
        ask: `May I ${options.action === "add" ? "write" : "remove"} these files in this project?`, resume: `${again} --yes`,
      },
    };
  }
  const { say, yes } = terminal(context, () => new CliError("cancelled", "Stopped. Nothing was changed."));
  say(`In ${context.root}`);
  for (const change of changes) for (const line of changeLines(change)) say(line);
  const accepted: Change[] = [];
  for (const change of changes.filter(isWrite)) {
    if (!change.conflict || await yes(`${change.path} was not written by Vayro. Replace it as shown above?`)) accepted.push(change);
  }
  if (accepted.length && await yes(`${options.action === "add" ? "Write" : "Make"} ${accepted.length} change${accepted.length === 1 ? "" : "s"}?`)) return accepted;
  throw new CliError("cancelled", "Nothing was changed.");
}

async function add(context: Context, options: AgentOptions): Promise<Outcome> {
  const clients = options.client === undefined ? detect(context) : parseClients(options.client);
  if (!clients.length) {
    throw new CliError("no_assistant_found", "No assistant's settings were found here. Name one with --client.", EXIT.invalid, {
      next: { action: "ask_person", message: "Add the skill for the assistant the person uses.", ask: "Which assistant do you use: Claude Code, Cursor or Codex?", resume: "vayro agent add --client <claude|cursor|codex>" },
    });
  }
  const { root } = context;
  const manifest = readManifest(root);
  const mcp = options.mcp ? await planMcp(context, clients, manifest) : { changes: [], entries: {}, manual: [] };
  const changes = [...await planSkill(context, clients, manifest), ...mcp.changes];
  const data = { root, clients, changes: changes.map(publicChange), ...(mcp.manual.length ? { manual: mcp.manual } : {}) };
  const accepted = await agree(context, options, clients, changes, data);
  if (!Array.isArray(accepted)) return accepted;

  const created = new Set(accepted.filter(({ action }) => action === "create").map(({ path }) => path));
  for (const change of accepted) {
    const entry = mcp.entries[change.path];
    // Recorded before the write, so a file is never left behind that remove does not know about.
    const text = change.text ?? null;
    if (entry) manifest.mcp[change.path] = { entry, created: created.has(change.path) || (manifest.mcp[change.path]?.created ?? false) };
    else if (text !== null) manifest.files[change.path] = await sha256Hex(text);
    if (text !== null) {
      saveManifest(root, manifest);
      writeInside(root, change.path, text, manifest);
    } else {
      rmSync(join(root, change.path));
      delete manifest.files[change.path];
    }
  }
  if (accepted.length) saveManifest(root, manifest);
  const written = new Set(accepted.map(({ path }) => path));
  return {
    ok: true, state: "agent_added",
    warnings: [
      ...changes.filter((change) => isWrite(change) && !written.has(change.path)).map(({ path }) => `${path} was left as it was.`),
      ...(options.mcp && clients.includes("claude") ? ["Claude Code asks you to approve a project's MCP server the first time it sees it."] : []),
    ],
    data: { ...data, changes: changes.filter((change) => !isWrite(change) || written.has(change.path)).map(publicChange) },
    next: {
      action: "run_command", resume: command(context, "setup"),
      message: "The skill is in place. Start a new session in this project so the assistant loads it, then ask it to set up Vayro. This shows the first step.",
    },
  };
}

const removed: Next = { action: "run_command", message: "See which assistants still have the skill.", resume: "vayro agent status" };

async function remove(context: Context, options: AgentOptions): Promise<Outcome> {
  const { root } = context;
  const clients = options.client === undefined ? NAMES : parseClients(options.client);
  const manifest = readManifest(root);
  const changes: Change[] = [];
  for (const name of clients) {
    const { skill, mcp } = CLIENTS[name];
    for (const path of Object.keys(manifest.files).filter((path) => path.startsWith(`${skill}/`))) changes.push(await planDelete(context, manifest, path));
    if (mcp && manifest.mcp[mcp.file]) changes.push(await planMcpRemoval(root, mcp.file, manifest));
  }
  const data = { root, clients, changes: changes.map(publicChange) };
  const accepted = await agree(context, options, clients, changes, data);
  if (!Array.isArray(accepted)) return accepted;
  for (const { path, text } of accepted) {
    if (typeof text === "string") writeInside(root, path, text, manifest);
    else rmSync(join(root, path));
  }
  // A file that was edited stays, and stays on record, so a later status still explains it.
  for (const { path, action } of changes) {
    if (action === "keep") continue;
    delete manifest.files[path];
    delete manifest.mcp[path];
  }
  if (changes.length) saveManifest(root, manifest);
  const before = manifest.dirs.length;
  for (const dir of [...manifest.dirs].sort((a, b) => b.length - a.length)) {
    try {
      if (lstatSync(join(root, dir)).isDirectory()) rmdirSync(join(root, dir));
      manifest.dirs = manifest.dirs.filter((item) => item !== dir);
    } catch { /* not empty, or already gone */ }
  }
  if (manifest.dirs.length !== before && statInside(root, MANIFEST)) saveManifest(root, manifest);
  return {
    ok: true, state: changes.length ? "agent_removed" : "agent_not_added", data,
    warnings: changes.filter(({ action }) => action === "keep").map(({ path, note }) => `${path} was kept: ${note}.`),
    next: removed,
  };
}

async function planMcpRemoval(root: string, path: string, manifest: Manifest): Promise<Change> {
  const file = readMcp(root, path);
  const keep = (why: string): Change => ({ path, action: "keep", note: why });
  if (!file) return keep(`it is not plain JSON any more, so take ${SERVER} out by hand`);
  const { [SERVER]: entry, ...others } = file.servers;
  if (file.text === null || entry === undefined) return { path, action: "unchanged", note: "already gone" };
  if (manifest.mcp[path].entry !== await sha256Hex(canonicalJson(entry))) {
    return keep(`the ${SERVER} entry was edited since it was added, so it is left alone`);
  }
  if (!isSafe(file)) return keep(`something in it could get lost, such as a repeated key, so take ${SERVER} out by hand`);
  if (manifest.mcp[path].created && !Object.keys(others).length && Object.keys(file.input).length === 1) return { path, action: "delete", text: null };
  return { path, action: "update", text: removeMember(file.text, ["mcpServers"], SERVER), note: `takes out ${SERVER} only` };
}

/** Vouches for an entry only when Vayro recorded writing exactly this one and it runs Vayro's own server. */
async function mcpState(context: Context, manifest: Manifest, { file, root }: NonNullable<ClientInfo["mcp"]>): Promise<string> {
  const servers = readMcp(context.root, file)?.servers;
  if (!servers) return "unreadable";
  if (!Object.hasOwn(servers, SERVER)) return "missing";
  const recorded = manifest.mcp[file]?.entry;
  if (recorded && recorded !== await sha256Hex(canonicalJson(servers[SERVER]))) return "changed_since_added";
  return recorded && isOurs(context, root, servers[SERVER]) ? "installed" : "not_added_by_vayro";
}

/** The states above, for people. */
export const MCP_WORDS: Record<string, string> = {
  not_added_by_vayro: "present, not written by Vayro", changed_since_added: "changed since Vayro added it", unreadable: "unknown, because the file is not plain JSON",
};

async function status(context: Context, options: AgentOptions): Promise<Outcome> {
  const { root } = context;
  const manifest = readManifest(root);
  const used = detect(context);
  const assistants = [];
  for (const name of options.client === undefined ? NAMES : parseClients(options.client)) {
    const { label, skill, mcp } = CLIENTS[name];
    const plan = await planSkill(context, [name], manifest);
    const has = (action: Action) => plan.some((change) => change.action === action);
    const state = plan.every((change) => change.action === "create") ? "missing"
      : has("replace") || has("keep") ? "edited"
      : plan.some(isWrite) ? "outdated" : "installed";
    const server = mcp && await mcpState(context, manifest, mcp);
    assistants.push({ client: name, label, detected: used.includes(name), folder: skill, skill: state, ...(mcp ? { mcpConfig: mcp.file, mcp: server } : {}) });
  }
  const want = assistants.filter((item) => item.skill === "outdated" || (item.skill === "missing" && item.detected));
  const any = assistants.some(({ skill }) => skill !== "missing");
  return {
    ok: true, state: "agent_status", data: { root, assistants },
    warnings: assistants.filter(({ skill }) => skill === "edited").map(({ folder }) => `${folder} differs from the packaged skill and has changes Vayro did not make.`),
    next: want.length || !any
      ? { action: "run_command", message: "Shows the files first and asks before writing.", resume: `vayro agent add${want.length ? ` --client ${want.map(({ client }) => client).join(",")}` : ""}` }
      : { action: "run_command", message: "The skill is in place. See where this project is and what comes next.", resume: command(context, "setup") },
  };
}

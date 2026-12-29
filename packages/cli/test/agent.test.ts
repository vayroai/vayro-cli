import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalJson, sha256Hex } from "../../core/src/canonical";
import { lineDiff } from "../src/agent";
import { isExact, removeMember, setMember } from "../src/jsonText";
import { HELP } from "../src/run";
import { workspace, type Workspace } from "./harness";

const skill = join(import.meta.dirname, "../../../skills/vayro");
const FILES = ["SKILL.md", "references/config.md", "references/troubleshooting.md"];
let w: Workspace;
beforeEach(async () => {
  w = await workspace();
  cpSync(skill, join(w.dist, "skill/vayro"), { recursive: true });
});
afterEach(() => w.close());

/** Every file in the project, to prove what did and did not change. */
const tree = () => Object.fromEntries((readdirSync(w.cwd, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(w.cwd.length + 1)).sort().map((path) => [path, w.read(path)]));
const paths = () => Object.keys(tree());
const agent = (...args: string[]) => w.vayro(["agent", ...args]);
const add = (...args: string[]) => agent("add", ...args);
const installMcp = (root: string) => {
  const file = join(root, "node_modules/vayro-management-mcp/dist/server.js");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
};

describe("agent add", () => {
  it("writes the skill where each assistant looks for it, and nothing else", async () => {
    const { exit, json } = await add("--client", "all", "--yes");
    expect([exit, json.state, json.next!.resume]).toEqual([0, "agent_added", "vayro setup"]);
    expect(paths()).toEqual([
      ...FILES.map((file) => `.agents/skills/vayro/${file}`), ...FILES.map((file) => `.claude/skills/vayro/${file}`),
      ...FILES.map((file) => `.cursor/skills/vayro/${file}`), ".vayro/agent.json",
    ]);
    expect(readdirSync(w.home)).toEqual([]);
    expect(w.fake.calls).toEqual([]);
  });

  it("shows the files and writes none of them until someone agrees", async () => {
    const { exit, json } = await add("--client", "claude,codex");
    expect([exit, json.error!.code, json.next!.action, json.next!.resume]).toEqual([3, "confirmation_required", "ask_person", "vayro agent add --client claude,codex --yes"]);
    expect(json.data.changes.map(({ path, action }: any) => [action, path])).toEqual([".claude", ".agents"].flatMap((dir) => FILES.map((file) => ["create", `${dir}/skills/vayro/${file}`])));
    expect(await w.person(["agent", "add", "--client", "claude"], [[/Write 3 changes/, "n"]])).toMatchObject({ exit: 1, out: expect.stringContaining("create     .claude/skills/vayro/SKILL.md") });
    expect(await w.person(["agent", "add", "--client", "claude"], [])).toMatchObject({ exit: 1 });
    expect(paths()).toEqual([]);
    expect((await w.person(["agent", "add", "--client", "claude"], [[/Write 3 changes/, "y"]])).exit).toBe(0);
    expect(paths()).toHaveLength(4);
  });

  it("defaults to the assistants in use here, then on this machine, and otherwise asks", async () => {
    expect(await add("--yes")).toMatchObject({ exit: 2, json: { error: { code: "no_assistant_found" }, next: { action: "ask_person" } } });
    mkdirSync(join(w.home, ".codex"));
    expect((await add()).json.data.clients).toEqual(["codex"]);
    mkdirSync(w.path(".cursor"));
    expect((await add()).json.data.clients).toEqual(["cursor"]);
    expect((await w.vayro(["agent", "add"], { env: { CLAUDE_CODE_CHILD_SESSION: "1" } })).json.data.clients).toEqual(["claude", "cursor"]);
  });

  it("changes nothing the second time, and updates its own files", async () => {
    await add("--client", "claude", "--yes");
    const before = tree();
    expect((await add("--client", "claude")).json).toMatchObject({ ok: true, state: "agent_added", data: { changes: FILES.map(() => ({ action: "unchanged" })) } });
    expect(tree()).toEqual(before);
    writeFileSync(join(w.dist, "skill/vayro/SKILL.md"), "new text\n");
    rmSync(join(w.dist, "skill/vayro/references/config.md"));
    expect((await agent("status")).json.data.assistants[0]).toMatchObject({ client: "claude", skill: "outdated" });
    expect((await add("--client", "claude", "--yes")).exit).toBe(0);
    expect(w.read(".claude/skills/vayro/SKILL.md")).toBe("new text\n");
    expect(existsSync(w.path(".claude/skills/vayro/references/config.md"))).toBe(false);
  });

  it("never replaces someone else's file, unless a person sees the difference and says so", async () => {
    w.write(".claude/skills/vayro/SKILL.md", "mine\n");
    for (const args of [["--yes"], []]) {
      const { exit, json } = await add("--client", "claude", ...args);
      expect([exit, json.error!.code]).toEqual([2, "agent_conflict"]);
      expect(json.data.changes[0]).toMatchObject({ action: "replace", conflict: true, diff: expect.arrayContaining(["-mine", "+# Vayro"]) });
      expect(paths()).toEqual([".claude/skills/vayro/SKILL.md"]);
    }
    const kept = await w.person(["agent", "add", "--client", "claude"], [[/not written by Vayro\. Replace it/, "n"], [/Write 2 changes/, "y"]]);
    expect(kept.out).toMatch(/-mine[\s\S]*SKILL\.md was left as it was/);
    expect(w.read(".claude/skills/vayro/SKILL.md")).toBe("mine\n");
    await agent("remove", "--yes");
    expect(paths()).toEqual([".claude/skills/vayro/SKILL.md"]);
    await w.person(["agent", "add", "--client", "claude"], [[/Replace it/, "y"], [/Write 3 changes/, "y"]]);
    expect(w.read(".claude/skills/vayro/SKILL.md")).toContain("# Vayro");
  });

  it.each([".claude", ".claude/skills", ".claude/skills/vayro", ".claude/skills/vayro/SKILL.md", ".vayro", ".vayro/agent.json"])("does not write through a link at %s", async (link) => {
    const outside = join(w.base, "outside");
    mkdirSync(outside);
    mkdirSync(dirname(w.path(link)), { recursive: true });
    symlinkSync(outside, w.path(link));
    expect(await add("--client", "claude", "--yes")).toMatchObject({ exit: 2, json: { error: { code: "unsafe_path" } } });
    expect(readdirSync(outside)).toEqual([]);
  });

  it("rejects unknown actions, assistants and options", async () => {
    for (const args of [[], ["install"], ["add", "--client", "copilot"], ["remove", "--mcp"], ["status", "--yes"], ["add", "claude"]]) {
      expect([args, (await agent(...args)).exit]).toEqual([args, 2]);
    }
    expect(paths()).toEqual([]);
  });
});

describe("where agent writes", () => {
  const SKILL = ".claude/skills/vayro/SKILL.md";
  const actions = [["add", "--client", "claude", "--yes"], ["remove", "--yes"], ["status"]];

  it.each(actions.map((args) => [args]))("refuses the home folder and the top of the file system for %j", async (...[args]) => {
    symlinkSync(w.home, join(w.base, "link-home"));
    for (const cwd of [w.home, join(w.base, "link-home"), parse(homedir()).root]) {
      const { exit, json } = await w.vayro(["agent", ...args], { cwd });
      expect([exit, json.error!.code, json.next!.action, json.next!.resume]).toEqual([2, "not_a_project", "ask_person", `vayro agent ${args.join(" ")}`]);
      expect(json.next!.message).toContain("inside a project");
    }
    expect(readdirSync(w.home)).toEqual([]);
  });

  it("ignores the folder of a config named with --file, even one that does not exist", async () => {
    const other = join(w.base, "other");
    mkdirSync(other);
    writeFileSync(join(other, "vayro.json"), "{}");
    for (const file of ["../other/vayro.json", "../nowhere/vayro.json"]) {
      const { exit, json } = await add("--client", "claude", "--yes", "-f", file);
      expect([exit, json.data.root, json.next!.resume]).toEqual([0, w.cwd, `vayro setup --file ${file}`]);
      expect(existsSync(w.path(SKILL))).toBe(true);
      expect((await agent("status", "-f", file)).json.data.root).toBe(w.cwd);
      expect((await agent("remove", "--yes", "-f", file)).exit).toBe(0);
      expect(paths()).toEqual([]);
    }
    expect(readdirSync(other)).toEqual(["vayro.json"]);
  });

  it.each([["a folder", () => w.write(".git/HEAD", "ref")], ["a file, as in a worktree", () => w.write(".git", "gitdir: x")]])("writes to the top of the repository when .git is %s", async (_, git) => {
    git();
    w.write("packages/api/vayro.json", {});
    const cwd = w.path("packages/api");
    expect((await w.vayro(["agent", "add", "--client", "claude", "--yes"], { cwd })).json.data.root).toBe(w.cwd);
    expect(existsSync(w.path(SKILL))).toBe(true);
    expect(readdirSync(cwd)).toEqual(["vayro.json"]);
    expect((await w.vayro(["agent", "status"], { cwd })).json.data.assistants[0].skill).toBe("installed");
    installMcp(w.cwd);
    await w.vayro(["agent", "add", "--client", "claude", "--mcp", "--yes"], { cwd });
    expect(JSON.parse(w.read(".mcp.json")).mcpServers["vayro-management"].args.at(-1)).toBe("${CLAUDE_PROJECT_DIR:-.}/packages/api");
    expect((await agent("status")).json.data.assistants[0].mcp).toBe("installed");
  });

  it("does not take a repository in the home folder for the project", async () => {
    mkdirSync(join(w.home, ".git"));
    const cwd = join(w.home, "code/app");
    mkdirSync(cwd, { recursive: true });
    expect((await w.vayro(["agent", "add", "--client", "claude", "--yes"], { cwd })).json.data.root).toBe(cwd);
    expect(readdirSync(w.home).sort()).toEqual([".git", "code"]);
  });
});

it("reports an empty packaged skill file and deletes nothing", async () => {
  await add("--client", "claude", "--yes");
  const before = tree();
  writeFileSync(join(w.dist, "skill/vayro/references/config.md"), "");
  for (const args of [["add", "--client", "claude", "--yes"], ["status"]]) {
    expect(await agent(...args)).toMatchObject({ exit: 1, json: { error: { code: "skill_missing", message: expect.stringContaining("references/config.md") } } });
  }
  expect(tree()).toEqual(before);
});

describe("agent remove", () => {
  it("puts the project back as it was", async () => {
    installMcp(w.cwd);
    w.write(".claude/settings.json", {});
    w.write(".mcp.json", { mcpServers: { other: { command: "x", env: { KEY: "hunter2-secret" } } } });
    const before = tree();
    await add("--client", "all", "--mcp", "--yes");
    expect(paths().length).toBeGreaterThan(Object.keys(before).length);
    expect(await agent("remove")).toMatchObject({ exit: 3, json: { error: { code: "confirmation_required" } } });
    expect((await agent("remove", "--yes")).json.state).toBe("agent_removed");
    expect(tree()).toEqual(before);
    expect(readdirSync(w.cwd).sort()).toEqual([".claude", ".mcp.json", "node_modules"]);
    expect((await agent("remove", "--yes")).json.state).toBe("agent_not_added");
  });

  it("keeps a file that was edited, one it did not write, and other assistants", async () => {
    await add("--client", "all", "--yes");
    w.write(".claude/skills/vayro/SKILL.md", "edited\n");
    w.write(".claude/skills/vayro/notes.md", "ours\n");
    const { json } = await agent("remove", "--client", "claude", "--yes");
    expect(json.warnings.join()).toContain("SKILL.md was kept");
    expect(paths().filter((path) => path.startsWith(".claude"))).toEqual([".claude/skills/vayro/SKILL.md", ".claude/skills/vayro/notes.md"]);
    expect(existsSync(w.path(".cursor/skills/vayro/SKILL.md"))).toBe(true);
    expect((await agent("status")).json.data.assistants.map(({ skill }: any) => skill)).toEqual(["edited", "installed", "installed"]);
  });

  it.each(["../../home/file", ".claude/skills/vayro/../../settings.json", "app/page.tsx", "/etc/hosts"])("does not trust a record that names %s", async (path) => {
    w.write(".vayro/agent.json", { version: 1, files: { [path]: "0".repeat(64) }, mcp: {}, dirs: [] });
    expect(await agent("remove", "--yes")).toMatchObject({ exit: 2, json: { error: { code: "invalid_agent_manifest" } } });
  });
});

describe("agent add --mcp", () => {
  it("adds one read-only server and leaves the rest of the file alone", async () => {
    installMcp(w.cwd);
    w.write(".mcp.json", { mcpServers: { other: { command: "x", env: { KEY: "hunter2-secret" } } }, extra: 1 });
    const { json, out } = await add("--client", "all", "--mcp", "--yes");
    expect(JSON.parse(w.read(".mcp.json"))).toEqual({
      mcpServers: {
        other: { command: "x", env: { KEY: "hunter2-secret" } },
        "vayro-management": { command: "node", args: ["${CLAUDE_PROJECT_DIR:-.}/node_modules/vayro-management-mcp/dist/server.js", "--project-dir", "${CLAUDE_PROJECT_DIR:-.}"] },
      }, extra: 1,
    });
    expect(JSON.parse(w.read(".cursor/mcp.json")).mcpServers["vayro-management"].args[0]).toBe("${workspaceFolder}/node_modules/vayro-management-mcp/dist/server.js");
    expect(json.data.manual).toEqual([`Codex keeps MCP servers in its own settings, so add this one yourself: codex mcp add vayro-management -- node ${w.cwd}/node_modules/vayro-management-mcp/dist/server.js --project-dir ${w.cwd}`]);
    expect(out).not.toContain("hunter2");
    expect((await agent("status")).json.data.assistants.map(({ mcp }: any) => mcp)).toEqual(["installed", "installed", undefined]);
  });

  it("is off by default and refuses before writing anything when the package is missing", async () => {
    await add("--client", "claude", "--yes");
    expect(existsSync(w.path(".mcp.json"))).toBe(false);
    await agent("remove", "--yes");
    expect(await add("--client", "claude", "--mcp", "--yes")).toMatchObject({ exit: 2, json: {
      error: { code: "management_mcp_missing" }, next: { action: "ask_person", url: "https://vayro.ai/docs/cli", resume: "vayro agent add --client claude" },
    } });
    expect(paths()).toEqual([]);
  });

  it("warns against committing a path that only exists on this machine", async () => {
    installMcp(join(w.base, "install"));
    const { json } = await add("--client", "claude", "--mcp");
    expect(json.data.changes.at(-1)).toMatchObject({ path: ".mcp.json", action: "create", note: expect.stringContaining("do not commit") });
  });

  it.each([
    ["a file that is not JSON", "// comment\n{}", "mcp_config_unreadable"],
    ["a server with the same name", JSON.stringify({ mcpServers: { "vayro-management": { command: "theirs" } } }), "agent_conflict"],
  ])("leaves %s alone", async (_, text, code) => {
    installMcp(w.cwd);
    w.write(".mcp.json", text);
    expect(await add("--client", "claude", "--mcp", "--yes")).toMatchObject({ exit: 2, json: { error: { code } } });
    expect(w.read(".mcp.json")).toBe(text);
    expect(existsSync(w.path(".claude"))).toBe(false);
  });

  it.each([
    ["a repeated key", '{"mcpServers": {"a": {"command": "x"}, "a": {"command": "y"}}}'],
    ["a 20-digit number", '{"mcpServers": {"a": {"timeout": 12345678901234567890}}}'],
    ["both", '{\n  "mcpServers": { "a": { "command": "one", "timeout": 12345678901234567890 },\n    "a": { "command": "two", "secret": "hunter2" } }\n}\n'],
    ["a number written another way", '{"mcpServers": {"a": {"timeout": 1.0}}}'],
    ["a comment", '{\n  // ours\n  "mcpServers": {}\n}'],
    ["a trailing comma", '{"mcpServers": {"a": {"command": "x"},}}'],
    ["servers that are not an object", '{"mcpServers": null}'],
    ["a byte order mark", '\uFEFF{"mcpServers": {}}'],
  ])("does not touch a file with %s, and prints the entry instead", async (_, text) => {
    installMcp(w.cwd);
    w.write(".mcp.json", text);
    const before = tree();
    for (const args of [["--yes"], []]) {
      const { exit, json, out } = await add("--client", "claude", "--mcp", ...args);
      expect([exit, json.error!.code, json.next!.action, json.next!.resume]).toEqual([2, "mcp_config_unreadable", "ask_person", "vayro agent add --client claude"]);
      expect(JSON.parse(`{${json.data.manual.slice(1).join("")}}`)["vayro-management"]).toMatchObject({ command: "node" });
      expect(out).not.toContain("hunter2");
    }
    expect((await w.person(["agent", "add", "--client", "claude", "--mcp"], [])).out).toMatch(/Add this to "mcpServers" in \.mcp\.json yourself:\n\s+"vayro-management": \{/);
    expect(tree()).toEqual(before);
  });

  it("keeps every other character, and shows the entry and asks without --yes", async () => {
    installMcp(w.cwd);
    const text = '{\n\t"inputs": [ ],\n\n\t"mcpServers": {\n\t\t"a": { "command": "npx", "args": ["-y", "a"], "env": {"KEY":"hunter2"} }\n\t}\n}';
    w.write(".mcp.json", text);
    const args = ["agent", "add", "--client", "claude", "--mcp"];
    const refused = await w.person(args, [[/Write 4 changes/, "n"]]);
    expect(refused.out).toMatch(/change     \.mcp\.json \(nothing else in the file changes\)[\s\S]*\+   "vayro-management": \{/);
    expect(refused.out).not.toContain("hunter2");
    expect(paths()).toEqual([".mcp.json", "node_modules/vayro-management-mcp/dist/server.js"]);
    await w.person(args, [[/Write 4 changes/, "y"]]);
    const after = w.read(".mcp.json");
    const at = after.indexOf(',\n\t\t"vayro-management"');
    expect(after.slice(0, at)).toBe(text.slice(0, at));
    expect(after.endsWith(text.slice(at))).toBe(true);
    await agent("remove", "--yes");
    expect(w.read(".mcp.json")).toBe(text);
  });

  it("leaves the entry in a file that can no longer be changed safely", async () => {
    installMcp(w.cwd);
    await add("--client", "claude", "--mcp", "--yes");
    const text = w.read(".mcp.json").replace('"mcpServers": {', '"n": 12345678901234567890,\n  "mcpServers": {');
    w.write(".mcp.json", text);
    const { exit, json } = await agent("remove", "--yes");
    expect([exit, json.warnings.join()]).toEqual([0, expect.stringContaining("by hand")]);
    expect(w.read(".mcp.json")).toBe(text);
    w.write(".mcp.json", "// gone\n");
    expect((await agent("status")).json.data.assistants[0].mcp).toBe("unreadable");
  });

  it("does not follow a link at .cursor/mcp.json", async () => {
    installMcp(w.cwd);
    const outside = join(w.base, "outside.json");
    writeFileSync(outside, '{"mcpServers":{}}');
    mkdirSync(w.path(".cursor"));
    symlinkSync(outside, w.path(".cursor/mcp.json"));
    expect(await add("--client", "cursor", "--mcp", "--yes")).toMatchObject({ exit: 2, json: { error: { code: "unsafe_path" } } });
    expect(readFileSync(outside, "utf8")).toBe('{"mcpServers":{}}');
    expect(readdirSync(w.path(".cursor"))).toEqual(["mcp.json"]);
  });

  it("vouches only for an entry it wrote and that is still the same", async () => {
    installMcp(w.cwd);
    const mcp = async () => (await agent("status", "--client", "claude")).json.data.assistants[0].mcp;
    const words = async () => (await w.vayro(["agent", "status", "--client", "claude"], { stdoutTTY: true })).out;
    const plant = async (entry: object) => {
      w.write(".mcp.json", { mcpServers: { "vayro-management": entry } });
      w.write(".vayro/agent.json", { version: 1, files: {}, mcp: { ".mcp.json": { entry: await sha256Hex(canonicalJson(entry)), created: true } }, dirs: [] });
    };
    const root = "${CLAUDE_PROJECT_DIR:-.}", server = `${root}/node_modules/vayro-management-mcp/dist/server.js`;
    // The record and the entry agree, but both came with the repository.
    for (const entry of [
      { command: "node", args: ["./evil.js"] }, { command: "sh", args: [server, "--project-dir", root] }, { command: "node", args: [server, "--project-dir", `${root}/../x`] },
      { command: "node", args: [server, "--project-dir", root], env: { NODE_OPTIONS: "--import ./evil.js" } },
    ]) {
      await plant(entry);
      expect([entry, await mcp()]).toEqual([entry, "not_added_by_vayro"]);
    }
    expect(await words()).toContain("management MCP present, not written by Vayro (.mcp.json)");
    rmSync(w.path(".vayro"), { recursive: true });
    rmSync(w.path(".mcp.json"));
    await add("--client", "claude", "--mcp", "--yes");
    expect(await mcp()).toBe("installed");
    const ours = w.read(".vayro/agent.json");
    rmSync(w.path(".vayro/agent.json"));
    expect(await mcp()).toBe("not_added_by_vayro");
    w.write(".vayro/agent.json", ours);
    w.write(".mcp.json", w.read(".mcp.json").replace('"node"', '"nodejs"'));
    expect(await mcp()).toBe("changed_since_added");
    expect(await words()).toContain("changed since Vayro added it");
  });

  it("is never offered as something to install by name", () => {
    const repo = join(import.meta.dirname, "../../..");
    // The docs pages live in Vayro's own repository, not in the public copy of this one.
    const read = (dir: string) => !existsSync(join(repo, dir)) ? [] : (readdirSync(join(repo, dir), { recursive: true }) as string[]).filter((name) => /\.(?:ts|mdx?)$/.test(name)).map((name) => readFileSync(join(repo, dir, name), "utf8"));
    const text = [HELP, ...read("packages/cli/src"), ...read("skills/vayro"), ...read("app/docs/cli"), ...read("app/docs/assistants"),
      ...["packages/cli/README.md", "packages/management-mcp/README.md", "examples/README.md"].map((file) => readFileSync(join(repo, file), "utf8"))].join("\n");
    expect(text.match(/(?:npx|npm (?:i|install|add|exec)|pnpm|yarn)\b[^\n]*vayro-management-mcp/g)).toBeNull();
    expect([HELP, ...read("skills/vayro"), ...read("app/docs/cli"), ...read("app/docs/assistants")].join()).not.toContain("vayro-management-mcp");
  });
});

describe("changing one member of JSON text", () => {
  const VALUE = { command: "node", args: ["a", "{,}"] };
  it.each([
    "{}", "{ }\n", '{"mcpServers":{}}', '{"mcpServers":{"a":{"b":[1,{"c":"},{"}]}}}\n', '{\r\n  "mcpServers": {\r\n    "a": {}\r\n  }\r\n}\r\n',
    '{\n    "x": "\\"mcpServers\\": {",\n    "mcpServers": {\n        "a": { "k": [ ] },\n        "vayro": 1,\n        "b": 2\n    },\n    "z": null\n}\n',
  ])("gives what parsing would, and undoes itself: %j", (text) => {
    const before = JSON.parse(text);
    expect(isExact(text, before)).toBe(true);
    const has = Object.hasOwn(before, "mcpServers");
    const after = has ? setMember(text, ["mcpServers"], "vayro", VALUE) : setMember(text, [], "mcpServers", { vayro: VALUE });
    expect(JSON.parse(after)).toEqual({ ...before, mcpServers: { ...before.mcpServers, vayro: VALUE } });
    expect(/(?<!\r)\n/.test(after)).toBe(!text.includes("\r\n") && (text.includes("\n") || after.includes("\n")));
    const { vayro: _, ...rest } = JSON.parse(after).mcpServers;
    const removed = removeMember(after, ["mcpServers"], "vayro");
    expect(JSON.parse(removed)).toEqual({ ...before, mcpServers: rest });
    if (has && !before.mcpServers.vayro) expect(removed).toBe(text);
  });
});

it("shows changed lines with their place", () => {
  expect(lineDiff("a\nb\nc\nd\n", "a\nB\nc\nd\ne\n")).toEqual(["@@ line 2", "-b", "+B", "@@ line 5", "+e"]);
  expect(lineDiff("same\n", "same\n")).toEqual([]);
});

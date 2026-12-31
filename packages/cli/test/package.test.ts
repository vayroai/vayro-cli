import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { DEVICE_CODE, startFake, TOKEN, type Fake } from "./fakeServer";

const root = join(import.meta.dirname, "..");
type Result = { exit: number; stdout: string; stderr: string };
const exec = (file: string, args: string[], cwd: string, env = process.env) => new Promise<Result>((done) => {
  execFile(file, args, { cwd, env, timeout: 50_000 }, (error, stdout, stderr) =>
    done({ exit: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr }));
});

let base: string, install: string, fake: Fake, packed: string[];
beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "vayro-pack-"));
  install = join(base, "install");
  mkdirSync(install);
  mkdirSync(join(base, "home"));
  fake = await startFake();
  const pack = await exec("npm", ["pack", "--json", "--pack-destination", base], root);
  expect(pack.exit, pack.stderr).toBe(0);
  const [info] = JSON.parse(pack.stdout.slice(pack.stdout.indexOf("[")));
  packed = info.files.map((file: { path: string }) => file.path).sort();
  // The management server is the CLI's one dependency. Install it from this repository too, so nothing comes from the registry.
  const server = await exec("npm", ["pack", "--json", "--pack-destination", base], join(root, "../management-mcp"));
  expect(server.exit, server.stderr).toBe(0);
  const [serverInfo] = JSON.parse(server.stdout.slice(server.stdout.indexOf("[")));
  const added = await exec("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", install,
    join(base, serverInfo.filename), join(base, info.filename)], install);
  expect(added.exit, added.stderr).toBe(0);
});
afterAll(async () => {
  await fake?.close();
  rmSync(base, { recursive: true, force: true });
});

const SKILL = ["SKILL.md", "references/config.md", "references/troubleshooting.md"];
it("contains only the bundle, its notices and the skill", () => {
  expect(packed).toEqual(["LICENSE", "README.md", "dist/LICENSE-yaml.txt", ...SKILL.map((file) => `dist/skill/vayro/${file}`), "dist/vayro.js", "package.json"]);
});

it("depends on nothing but its own management server, at the same version", () => {
  const read = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
  const cli = read("package.json");
  expect(cli.dependencies).toEqual({ "vayro-management-mcp": read("../management-mcp/package.json").version });
  expect(cli.private).toBeUndefined();
  expect(existsSync(join(install, "node_modules/vayro-management-mcp/dist/server.js"))).toBe(true);
});

it("packages the skill exactly as it is in skills/vayro", () => {
  const source = join(root, "../../skills/vayro");
  const files = (readdirSync(source, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => relative(source, join(entry.parentPath, entry.name)));
  expect(files.sort()).toEqual(SKILL);
  for (const file of files) expect(readFileSync(join(install, "node_modules/vayro-cli/dist/skill/vayro", file), "utf8")).toBe(readFileSync(join(source, file), "utf8"));
});

it("adds the packaged skill to a project and takes it out again", async () => {
  const cwd = join(base, "app");
  mkdirSync(cwd);
  const env = { PATH: process.env.PATH, HOME: join(base, "home") } as unknown as NodeJS.ProcessEnv;
  const agent = (...args: string[]) => exec(join(install, "node_modules/.bin/vayro"), ["agent", ...args], cwd, env);
  expect((await agent("add", "--client", "all")).exit).toBe(3);
  expect(readdirSync(cwd)).toEqual([]);
  expect((await agent("add", "--client", "all", "--yes")).exit).toBe(0);
  expect(readFileSync(join(cwd, ".claude/skills/vayro/SKILL.md"), "utf8")).toBe(readFileSync(join(root, "../../skills/vayro/SKILL.md"), "utf8"));
  expect((await agent("remove", "--yes")).exit).toBe(0);
  expect(readdirSync(cwd)).toEqual([]);
});

it("runs the whole first deploy from a clean install", async () => {
  const cwd = join(base, "project");
  mkdirSync(cwd);
  const env = { PATH: process.env.PATH, HOME: join(base, "home"), VAYRO_API_ORIGIN: fake.origin };
  let everything = "";
  const vayro = async (...args: string[]) => {
    const result = await exec(join(install, "node_modules/.bin/vayro"), args, cwd, env as unknown as NodeJS.ProcessEnv);
    everything += result.stdout + result.stderr;
    return result;
  };
  const json = (result: Result) => {
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
    return JSON.parse(result.stdout);
  };

  expect((await vayro("--help")).stdout).toContain("Usage: vayro");
  expect(json(await vayro("init", "--openapi", join(root, "test/fixtures/api.yaml"), "-f", "imported.json"))).toMatchObject({ ok: true });
  expect(json(await vayro("init", "--sample"))).toMatchObject({ state: "initialized" });
  expect(json(await vayro("preview"))).toMatchObject({ state: "previewed" });
  writeFileSync(join(cwd, "guide.md"), "Base URL: https://api.example.com\n\nGET /rooms\nLists rooms.\n");
  expect(json(await vayro("import-docs", "guide.md"))).toMatchObject({ state: "docs_previewed", data: { tools: [{ request: "GET /rooms" }] } });
  const refused = await vayro("import-docs", "guide.md", "--create", "-f", "docs.json");
  expect(refused.exit).toBe(3);
  expect(json(refused)).toMatchObject({ error: { code: "human_review_required" } });
  expect(existsSync(join(cwd, "docs.json"))).toBe(false);
  copyFileSync(join(root, "../core/fixtures/bookings.graphql"), join(cwd, "schema.graphql"));
  const graphql = ["import-graphql", "schema.graphql", "--endpoint", "https://api.example.com/graphql", "--auth", "none"];
  expect(json(await vayro(...graphql))).toMatchObject({ state: "graphql_previewed", data: { tools: [{ name: "me" }, { name: "booking" }] } });
  expect((await vayro(...graphql, "--create", "-f", "graphql.json")).exit).toBe(3);
  expect(existsSync(join(cwd, "graphql.json"))).toBe(false);
  copyFileSync(join(root, "../core/fixtures/bookings-graphql.json"), join(cwd, "graphql.json"));
  expect(json(await vayro("preview", "-f", "graphql.json"))).toMatchObject({ state: "previewed", data: { tools: [{ parameters: [{ name: "count" }, { name: "status" }] }, {}] } });
  expect(fake.calls).toEqual([]);

  const deploy = await vayro("deploy");
  expect(deploy.exit).toBe(3);
  expect(json(deploy)).toMatchObject({ schema: "vayro.cli/1", ok: false, state: "approval_pending" });
  expect((await vayro("deploy", "--resume", "--timeout", "0")).exit).toBe(3);
  fake.state.approved = true;
  const resumed = await vayro("deploy", "--resume");
  expect(resumed.exit).toBe(0);
  expect(json(resumed)).toMatchObject({ state: "deployed", revision: 1 });
  expect(json(await vayro("status"))).toMatchObject({ state: "deployed" });
  expect(json(await vayro("releases"))).toMatchObject({ state: "releases_listed", data: { releases: [{ version: 1, live: true, published: { actor: "browser" } }] } });
  expect(json(await vayro("activity"))).toMatchObject({ state: "activity_listed", data: { events: [{ type: "tool.called" }, { type: "release.published" }] } });
  expect(json(await vayro("logout"))).toMatchObject({ state: "logged_out" });

  expect(everything).not.toContain(TOKEN);
  expect(everything).not.toContain(DEVICE_CODE);
  expect(existsSync(join(cwd, ".vayro/project.json"))).toBe(true);
  expect(readFileSync(join(cwd, ".vayro/project.json"), "utf8")).not.toContain("vmg_");
}, 50_000);

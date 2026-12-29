import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

const action = join(import.meta.dirname, "..");
const bundle = join(action, "dist/index.mjs");
const config = (enabled: boolean, description = "Cancel a booking.") => JSON.stringify({
  version: 1, name: "Bookings", upstream: { baseUrl: "https://api.example.com", auth: { mode: "none" } },
  tools: [{ id: "cancel", name: "cancel", title: "Cancel", description, method: "POST", path: "/cancel", effect: "destructive", enabled }],
});

let base: string, count = 0;
beforeAll(() => { base = realpathSync(mkdtempSync(join(tmpdir(), "vayro-diff-"))); });
afterAll(() => rmSync(base, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args], {
  cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: "1" } as unknown as NodeJS.ProcessEnv,
}).trim();

/** A pull request merge commit, checked out as actions/checkout does it. `change` edits the branch. */
function pullRequest(change: (dir: string) => void, depth = 2, initial: string | null = config(false)) {
  const root = join(base, String(++count));
  const [origin, workspace] = [join(root, "origin"), join(root, "workspace")];
  mkdirSync(origin, { recursive: true });
  const commit = () => { git(origin, "add", "-A"); git(origin, "commit", "-q", "--allow-empty", "-m", "x"); };
  git(origin, "init", "-q");
  git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
  writeFileSync(join(origin, "README.md"), "x");
  if (initial) writeFileSync(join(origin, "vayro.json"), initial);
  commit();
  git(origin, "checkout", "-q", "-b", "feature");
  change(origin);
  commit();
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "checkout", "-q", "main");
  // The base branch moved on. That must not show up as part of the pull request.
  writeFileSync(join(origin, "README.md"), "y");
  commit();
  git(origin, "merge", "-q", "--no-ff", "-m", "merge", "feature");
  git(root, "clone", "-q", `--depth=${depth}`, `file://${origin}`, "workspace");
  return { root, workspace, head, sha: git(workspace, "rev-parse", "HEAD") };
}

function run(pr: ReturnType<typeof pullRequest>, env: Record<string, string> = {}, script = bundle) {
  const [event, summary, output] = ["event.json", "summary.md", "output.txt"].map((name) => join(pr.root, name));
  writeFileSync(event, JSON.stringify({ pull_request: { head: { sha: pr.head } } }));
  for (const file of [summary, output]) rmSync(file, { force: true });
  const result = spawnSync(process.execPath, [script], { cwd: pr.workspace, encoding: "utf8", env: {
    PATH: process.env.PATH, HOME: base, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event, GITHUB_WORKSPACE: pr.workspace,
    GITHUB_SHA: pr.sha, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, ...env,
  } as unknown as NodeJS.ProcessEnv });
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  return { exit: result.status, stdout: result.stdout, summary: read(summary), output: read(output) };
}

it("is built from the current source", () => {
  const fresh = join(base, "index.mjs");
  execFileSync(process.execPath, [join(action, "build.mjs"), fresh]);
  expect(readFileSync(bundle, "utf8") === readFileSync(fresh, "utf8"), "Run npm run build and commit dist").toBe(true);
});

it("reports what the pull request changes", () => {
  const result = run(pullRequest((dir) => writeFileSync(join(dir, "vayro.json"), config(true))));
  expect(result.exit, result.stdout).toBe(0);
  expect(result.stdout).toBe("::warning title=Vayro config::Adds or widens access: 0 added, 1 changed, 0 removed, 1 tool turned on. See the job summary.\n");
  expect(result.output).toBe("changed=true\nrequires-approval=true\n");
  expect(result.summary).toContain("+   enabled: true");
  expect(result.summary).not.toContain("README");
});

it("is quiet when the config is untouched", () => {
  const result = run(pullRequest((dir) => writeFileSync(join(dir, "other.txt"), "x")));
  expect(result).toMatchObject({ exit: 0, output: "changed=false\nrequires-approval=false\n" });
});

it("runs nothing from the pull request and keeps its text out of the log", () => {
  const marker = join(base, "ran");
  const pr = pullRequest((dir) => {
    writeFileSync(join(dir, "vayro.json"), config(true, "x\n::set-output name=a::b\n::error::pwned"));
    writeFileSync(join(dir, ".gitattributes"), "vayro.json filter=evil diff=evil\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "commonjs", scripts: { preinstall: `touch ${marker}` } }));
    writeFileSync(join(dir, "git"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  });
  // Even with a driver configured, blobs are read raw.
  for (const key of ["filter.evil.smudge", "diff.evil.textconv", "diff.evil.command"]) git(pr.workspace, "config", key, `touch ${marker}`);
  const result = run(pr);
  expect(result.exit).toBe(0);
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  expect(result.stdout).not.toContain("pwned");
  expect(result.output.split("\n")).toHaveLength(3);
  expect(existsSync(marker)).toBe(false);
});

it("reads the commit, not the working tree", () => {
  const pr = pullRequest((dir) => writeFileSync(join(dir, "vayro.json"), config(true)));
  writeFileSync(join(pr.workspace, "vayro.json"), config(false));
  expect(run(pr).output).toContain("changed=true");
});

it("fails an invalid config and refuses a link", () => {
  const invalid = run(pullRequest((dir) => writeFileSync(join(dir, "vayro.json"), "{")));
  expect(invalid.exit).toBe(1);
  expect(invalid.summary).toContain("not valid");
  const linked = run(pullRequest((dir) => { rmSync(join(dir, "vayro.json")); symlinkSync("/etc/passwd", join(dir, "vayro.json")); }));
  expect(linked.exit).toBe(1);
  expect(linked.stdout).toContain("regular file");
  expect(linked.summary).toBe("");
});

it("reports a new config in a subdirectory", () => {
  const pr = pullRequest((dir) => { mkdirSync(join(dir, "api")); writeFileSync(join(dir, "api/vayro.json"), config(false)); }, 2, null);
  const result = run(pr, { INPUT_CONFIG: "api/vayro.json" });
  expect(result.exit).toBe(0);
  expect(result.summary).toContain("everything is new");
});

it("reads a YAML config and keeps its text out of the log", () => {
  const yaml = (enabled: boolean) => `version: 1\nname: "::error::pwned"\nupstream: { baseUrl: "https://api.example.com", auth: { mode: none } }\ntools:\n  - { id: a, name: a, title: A, description: Read A., method: GET, path: /a, enabled: ${enabled} }\n`;
  const pr = pullRequest((dir) => { writeFileSync(join(dir, "vayro.yaml"), yaml(true)); });
  const result = run(pr, { INPUT_CONFIG: "vayro.yaml" });
  expect(result.exit, result.stdout).toBe(0);
  expect(result.output).toBe("changed=true\nrequires-approval=true\n");
  expect(result.summary).toContain("Added tool a (GET /a, read, ON)");
  expect(result.stdout).not.toContain("pwned");
  const broken = run(pullRequest((dir) => writeFileSync(join(dir, "vayro.yaml"), "a: [")), { INPUT_CONFIG: "vayro.yaml" });
  expect(broken.exit).toBe(1);
  expect(broken.stdout.trim().split("\n")).toHaveLength(1);
});

it.each(["pull_request_target", "push", "workflow_run", ""])("refuses the %s event", (name) => {
  const result = run(pullRequest(() => {}), { GITHUB_EVENT_NAME: name });
  expect(result.exit).toBe(1);
  expect(result.stdout).toContain("only with the pull_request event");
});

it("refuses unsafe paths, a shallow checkout and a commit that is not the merge", () => {
  const pr = pullRequest(() => {});
  for (const path of ["../vayro.json", "/etc/vayro.json", "a//b.json", "vayro.toml", "../vayro.yaml", "a\n::error::b.json"]) {
    const result = run(pr, { INPUT_CONFIG: path });
    expect(result.exit, path).toBe(1);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
  }
  expect(run({ ...pr, sha: git(pr.workspace, "rev-parse", "HEAD^2") }).stdout).toContain("not the merge commit");
  expect(run(pullRequest(() => {}, 1)).stdout).toContain("fetch-depth: 2");
});

it("refuses to run from the checked-out pull request", () => {
  const pr = pullRequest(() => {});
  cpSync(bundle, join(pr.workspace, "actions/vayro-diff/dist/index.mjs"));
  const result = run(pr, {}, join(pr.workspace, "actions/vayro-diff/dist/index.mjs"));
  expect(result.exit).toBe(1);
  expect(result.stdout).toContain("loaded from the checked-out pull request");
});

it("contains no network client and loads only Node built-ins", () => {
  const text = readFileSync(bundle, "utf8");
  const imports = [...text.matchAll(/^import .* from "([^"]+)";$/gm)].map(([, name]) => name);
  expect(new Set(imports)).toEqual(new Set(["node:fs", "node:path", "node:url", "node:child_process"]));
  expect(text).not.toMatch(/\bfetch\(|\bimport\(|\brequire\(|\beval\(/);
});

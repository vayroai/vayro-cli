import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compileConfig } from "../../core/src/compile";
import { importOpenApi } from "../../core/src/importers/openapi";
import { validateConfig } from "../../core/src/validate";
import { run } from "../src/run";
import type { Io, Output } from "../src/types";
import { DEVICE_CODE, startFake, TOKEN, type Fake } from "./fakeServer";

let fake: Fake, base: string, cwd: string, home: string, everything: string;
beforeEach(async () => {
  fake = await startFake();
  base = realpathSync(mkdtempSync(join(tmpdir(), "vayro-cli-")));
  cwd = join(base, "project");
  home = join(base, "home");
  mkdirSync(cwd);
  mkdirSync(home);
  everything = "";
});
afterEach(async () => {
  await fake.close();
  rmSync(base, { recursive: true, force: true });
});

type Result = { exit: number; out: string; err: string; json: Output };
async function vayro(args: string[], overrides: Partial<Io> = {}): Promise<Result> {
  let out = "", err = "";
  const exit = await run(args, {
    core: { validateConfig, compileConfig, importOpenApi }, version: "0.0.0", cwd, home, dist: join(import.meta.dirname, "../dist"),
    env: { VAYRO_API_ORIGIN: fake.origin }, stdinTTY: false, stdoutTTY: false,
    stdout: (text) => { out += text; }, stderr: (text) => { err += text; },
    fetch, now: Date.now, sleep: async () => {}, openBrowser: () => { throw new Error("browser opened"); },
    ask: async () => { throw new Error("prompted"); }, ...overrides,
  });
  everything += out + err;
  let json: any = null;
  try { json = JSON.parse(out); } catch { /* text output */ }
  return { exit, out, err, json };
}
const project = (path: string) => join(cwd, path);
const readJson = (path: string) => JSON.parse(readFileSync(project(path), "utf8"));
const edit = (change: (config: any) => void) => {
  const config = readJson("vayro.json");
  change(config);
  writeFileSync(project("vayro.json"), JSON.stringify(config));
};
async function deployed() {
  await vayro(["init", "--sample"]);
  await vayro(["deploy"]);
  fake.state.approved = true;
  const result = await vayro(["deploy", "--resume"]);
  expect(result.json).toMatchObject({ ok: true, state: "deployed" });
  fake.calls.length = 0;
}
const privateFiles = (kind: string) => {
  const dir = join(home, ".config/vayro", kind);
  return existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
};

describe("local commands", () => {
  it("creates the sample, previews and dry-runs it without a request", async () => {
    expect(await vayro(["init", "--sample"])).toMatchObject({ exit: 0, json: { schema: "vayro.cli/1", command: "init", ok: true, state: "initialized" } });
    const preview = await vayro(["preview"]);
    expect(preview).toMatchObject({ exit: 0, json: { state: "previewed", data: { tools: [{ name: "list_upcoming_bookings" }] } } });
    expect(await vayro(["deploy", "--dry-run"])).toMatchObject({ exit: 0, json: { state: "dry_run", data: { newProject: true, diff: { requiresApproval: true } } } });
    expect(fake.calls).toEqual([]);
    expect(existsSync(project(".vayro"))).toBe(false);
  });

  it("validates an existing file, refuses to overwrite it and replaces it with --force", async () => {
    await vayro(["init", "--sample"]);
    edit((config) => { config.name = "Mine"; });
    expect((await vayro(["init"])).json).toMatchObject({ state: "valid", data: { name: "Mine" } });
    expect(await vayro(["init", "--sample"])).toMatchObject({ exit: 2, json: { error: { code: "file_exists" } } });
    expect(readJson("vayro.json").name).toBe("Mine");
    expect((await vayro(["init", "--sample", "--force"])).exit).toBe(0);
    expect(readJson("vayro.json").name).toBe("Bookings");
  });

  it("imports YAML OpenAPI with every tool off", async () => {
    const result = await vayro(["init", "--openapi", join(import.meta.dirname, "fixtures/api.yaml")]);
    expect(result.exit).toBe(0);
    const tools = readJson("vayro.json").tools;
    expect(tools.map((tool: any) => [tool.method, tool.enabled]).sort()).toEqual([["GET", false], ["POST", false]]);
  });

  it("accepts a config file and rejects URLs and conflicting sources", async () => {
    await vayro(["init", "--sample"]);
    expect((await vayro(["init", "--config", "vayro.json", "-f", "copy.json"])).exit).toBe(0);
    expect(readJson("copy.json")).toEqual(readJson("vayro.json"));
    expect(await vayro(["init", "--openapi", "https://example.com/a.json", "-f", "b.json"])).toMatchObject({ exit: 2, json: { error: { code: "usage" } } });
    expect(await vayro(["init", "--sample", "--config", "vayro.json", "-f", "b.json"])).toMatchObject({ exit: 2 });
  });

  it.each(["json", "yaml"])("does not quote an unparseable %s file", async (extension) => {
    writeFileSync(project(`secret.${extension}`), "password: hunter2: [supersecret");
    const result = await vayro(["preview", "-f", `secret.${extension}`]);
    expect(result).toMatchObject({ exit: 2, json: { error: { code: "invalid_input" } } });
    expect(result.out).not.toMatch(/hunter2|supersecret/);
  });

  it("previews a config where each person brings their own key without asking for a shared one", async () => {
    await vayro(["init", "--sample"]);
    edit((config) => { config.upstream.auth = { mode: "userKey", header: "X-Api-Key" }; });
    expect((await vayro(["preview"])).json.data).toMatchObject({ auth: "userKey", bindings: [], userKey: { header: "X-Api-Key" } });
    const { out } = await vayro(["preview"], { stdoutTTY: true });
    expect(out).toContain("Each person adds their own key in the browser, sent as X-Api-Key.");
    expect(out).not.toMatch(/Needed at approval|undefined/);
    await vayro(["deploy"]);
    expect(fake.calls[0].body.config.upstream.auth).toEqual({ mode: "userKey", header: "X-Api-Key" });
    expect(await vayro(["discover", "--draft", "--name", "A", "--base-url", "https://api.example.com", "--auth", "userKey", "-f", "b.json"])).toMatchObject({ exit: 2 });
  });

  it("warns when an enabled tool still has the placeholder description", async () => {
    await vayro(["init", "--sample"]);
    edit((config) => { config.tools[0].description = "GET /bookings"; });
    expect((await vayro(["preview"])).json.warnings.join()).toContain("list_upcoming_bookings is on, but its description is only the request line or its name");
    edit((config) => { config.tools[0].enabled = false; });
    expect((await vayro(["preview"])).json.warnings.join()).not.toContain("request line");
  });

  it("points a directory without a config at setup, not the sample", async () => {
    expect(await vayro(["preview"])).toMatchObject({ exit: 2, json: { error: { code: "file_not_found" }, next: { resume: "vayro setup" } } });
    expect(await vayro(["init"])).toMatchObject({ exit: 2, json: { error: { code: "no_source" }, next: { resume: "vayro setup" } } });
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("previews a YAML config", async () => {
    writeFileSync(project("vayro.yaml"), "version: 1\nname: Rooms\nupstream: { baseUrl: 'https://api.example.com', auth: { mode: none } }\ntools:\n  - { id: a, name: a, title: A, description: Read A., method: GET, path: /a }\n");
    expect(await vayro(["preview", "-f", "vayro.yaml"])).toMatchObject({ exit: 0, json: { data: { name: "Rooms" }, next: { action: "ask_person", ask: expect.stringContaining("address"), resume: "vayro preview --file vayro.yaml" } } });
  });

  it("reports config issues with paths", async () => {
    await vayro(["init", "--sample"]);
    edit((config) => { config.tools[0].method = "TRACE"; });
    const result = await vayro(["preview"]);
    expect(result).toMatchObject({ exit: 2, json: { ok: false, error: { code: "invalid_config" } } });
    expect((result.json.data!.issues as any[])[0].path).toContain("tools");
  });

  it.each([[["nope"]], [[]], [["deploy", "--wat"]], [["rollback"]], [["rollback", "0"]], [["deploy", "--timeout", "-1"]], [["deploy", "--dry-run", "--resume"]]])("exits 2 for usage %j", async (args) => {
    expect(await vayro(args)).toMatchObject({ exit: 2, json: { ok: false, error: { code: "usage" } } });
  });
});

describe("approval", () => {
  it("returns pending at once, reuses the same link, then resumes", async () => {
    await vayro(["init", "--sample"]);
    const first = await vayro(["deploy"]);
    expect(first).toMatchObject({ exit: 3, json: {
      ok: false, state: "approval_pending", projectId: null, error: null,
      next: { action: "open_url", url: `${fake.origin}/activate?code=WDJB-MJHT`, resume: "vayro deploy --resume" },
    } });
    expect((await vayro(["deploy"])).exit).toBe(3);
    expect(fake.calls.map((call) => call.path)).toEqual(["device/authorizations"]);
    expect(await vayro(["status"])).toMatchObject({ exit: 3, json: { state: "approval_pending" } });
    expect(await vayro(["deploy", "--resume", "--timeout", "0"])).toMatchObject({ exit: 3, json: { state: "approval_pending" } });

    fake.state.approved = true;
    expect(await vayro(["deploy", "--resume"])).toMatchObject({ exit: 0, json: { ok: true, state: "deployed", projectId: "proj_1", revision: 1 } });
    expect(readJson(".vayro/project.json")).toEqual({
      projectId: "proj_1", workspaceId: "ws_1", apiOrigin: fake.origin, endpoint: "https://mcp.vayro.ai/mcp/proj_1", revision: 1,
    });
    expect(privateFiles("pending")).toEqual([]);
    expect(privateFiles("grants")).toHaveLength(1);
    expect(statSync(privateFiles("grants")[0]).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".config/vayro")).mode & 0o777).toBe(0o700);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(DEVICE_CODE);
    expect(await vayro(["deploy", "--resume"])).toMatchObject({ exit: 2, json: { error: { code: "nothing_to_resume" } } });
  });

  it("waits and opens the browser only for a person at a terminal", async () => {
    await vayro(["init", "--sample"]);
    const opened: string[] = [];
    let sleeps = 0;
    const result = await vayro(["deploy"], {
      stdinTTY: true, stdoutTTY: true, openBrowser: (url) => { opened.push(url); },
      sleep: async () => { if (++sleeps === 2) fake.state.approved = true; },
    });
    expect(result.exit).toBe(0);
    expect(result.out).toContain("Deployed.");
    expect(result.err).toContain("WDJB-MJHT");
    expect(opened).toEqual([`${fake.origin}/activate?code=WDJB-MJHT`]);
  });

  it("leaves a resumable approval when interrupted", async () => {
    await vayro(["init", "--sample"]);
    const controller = new AbortController();
    const result = await vayro(["deploy", "--no-open"], { stdinTTY: true, stdoutTTY: true, signal: controller.signal, sleep: async () => controller.abort() });
    expect(result.exit).toBe(3);
    fake.state.approved = true;
    expect((await vayro(["deploy", "--resume"])).exit).toBe(0);
  });

  it("slows down when asked", async () => {
    await vayro(["init", "--sample"]);
    await vayro(["deploy"]);
    fake.state.approved = true;
    fake.replies["POST device/token"] = [fake.fail(400, "slow_down")];
    const waits: number[] = [];
    expect((await vayro(["deploy", "--resume"], { sleep: async (ms) => { waits.push(ms); } })).exit).toBe(0);
    expect(waits).toEqual([10_000]);
  });

  it.each([["access_denied", "denied"], ["expired_token", "expired"]])("maps %s to exit 4", async (code, state) => {
    await vayro(["init", "--sample"]);
    await vayro(["deploy"]);
    fake.replies["POST device/token"] = [fake.fail(400, code)];
    expect(await vayro(["deploy", "--resume"])).toMatchObject({ exit: 4, json: { ok: false, state, error: { code } } });
    expect(privateFiles("grants")).toEqual([]);
    expect(await vayro(["deploy", "--resume"])).toMatchObject({ exit: 2, json: { error: { code: "nothing_to_resume" } } });

    // An expired approval may have published, so its key is reused. A declined one gets a new key.
    expect((await vayro(["deploy"])).exit).toBe(3);
    const keys = fake.calls.filter((call) => call.path === "device/authorizations").map((call) => call.body.idempotencyKey);
    expect(new Set(keys).size).toBe(code === "expired_token" ? 1 : 2);
  });

  it("retries a lost authorization with the same idempotency key", async () => {
    await vayro(["init", "--sample"]);
    fake.replies["POST device/authorizations"] = [{ drop: true }];
    expect(await vayro(["deploy"])).toMatchObject({ exit: 1, json: { error: { code: "network_error" } } });
    expect((await vayro(["deploy"])).exit).toBe(3);
    const [first, second] = fake.calls;
    expect(second.body).toEqual(first.body);
  });

  it("collects an approval that finished before the config changed, instead of making a second project", async () => {
    await vayro(["init", "--sample"]);
    await vayro(["deploy"]);
    fake.state.approved = true;
    edit((config) => { config.name = "Renamed"; });
    expect(await vayro(["deploy"])).toMatchObject({ exit: 0, json: { projectId: "proj_1", revision: 2 } });
    expect(fake.calls.filter((call) => call.path === "device/authorizations")).toHaveLength(1);
  });

  it("does not republish when the collected approval is for this exact config", async () => {
    await vayro(["init", "--sample"]);
    await vayro(["deploy"]);
    fake.state.approved = true;
    const later = Date.now() + 3_600_000;
    expect(await vayro(["deploy"], { now: () => later })).toMatchObject({ exit: 0, json: { revision: 1 } });
    expect(fake.calls.map((call) => call.path)).toEqual(["device/authorizations", "device/token"]);
  });

  it("warns when the replaced approval is still open", async () => {
    await vayro(["init", "--sample"]);
    await vayro(["deploy"]);
    edit((config) => { config.name = "Renamed"; });
    const result = await vayro(["deploy"]);
    expect(result.exit).toBe(3);
    expect(result.json.warnings.join()).toContain("Do not approve it");
    const keys = fake.calls.filter((call) => call.path === "device/authorizations").map((call) => call.body.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
  });

  it("rejects and revokes a grant for another project", async () => {
    await deployed();
    fake.state.approved = true;
    fake.state.issued = false;
    fake.replies["POST projects/proj_1/deployments"] = [fake.fail(403, "approval_required")];
    expect((await vayro(["deploy"])).exit).toBe(3);
    fake.replies["POST device/token"] = [{ body: {
      token: TOKEN, grantId: "grant_1", expiresAt: new Date(Date.now() + 1e7).toISOString(), deployment: fake.deployment({ projectId: "proj_other" }),
    } }];
    expect(await vayro(["deploy", "--resume"])).toMatchObject({ exit: 1, json: { error: { code: "wrong_project" } } });
    expect(fake.calls.at(-1)).toMatchObject({ method: "DELETE", path: "grants/grant_1" });
    expect(privateFiles("grants")).toHaveLength(1);
    expect(readJson(".vayro/project.json").projectId).toBe("proj_1");
  });
});

describe("existing project", () => {
  it("dry-runs, deploys, checks, rolls back and logs out", async () => {
    await deployed();
    expect(await vayro(["deploy", "--dry-run"])).toMatchObject({ exit: 0, json: { state: "dry_run", revision: 1, data: { diff: { changed: ["bookings.upcoming"] } } } });
    expect(await vayro(["deploy"])).toMatchObject({ exit: 0, json: { state: "deployed", revision: 2 } });
    expect(await vayro(["status"])).toMatchObject({ exit: 0, json: { state: "deployed", revision: 2, data: { drifted: false } } });
    expect(await vayro(["test"])).toMatchObject({ exit: 0, json: { state: "discovery_passed" } });
    expect(await vayro(["test", "--tool", "list_upcoming_bookings", "--arguments", "{\"a\":1}"])).toMatchObject({ exit: 0, json: { state: "checks_passed" } });
    expect(fake.calls.at(-1)!.body).toEqual({ tool: "list_upcoming_bookings", arguments: { a: 1 } });
    expect(await vayro(["rollback", "1"])).toMatchObject({ exit: 0, json: { state: "rolled_back", revision: 3 } });
    expect(readJson(".vayro/project.json").revision).toBe(3);
    expect(await vayro(["logout"])).toMatchObject({ exit: 0, json: { state: "logged_out", data: { revoked: true } } });
    expect(privateFiles("grants")).toEqual([]);
    expect(await vayro(["status"])).toMatchObject({ exit: 6, json: { error: { code: "grant_missing" } } });
    expect(everything).not.toContain(TOKEN);
  });

  it.each([[403, "approval_required"], [400, "secret_required"]])("starts approval on %i %s with the same config and key", async (status, code) => {
    await deployed();
    fake.replies["POST projects/proj_1/deployments"] = [fake.fail(status, code)];
    expect(await vayro(["deploy"])).toMatchObject({ exit: 3, json: { state: "approval_pending", projectId: "proj_1" } });
    const [publish, authorize] = fake.calls;
    expect(authorize.body).toEqual({ projectId: "proj_1", expectedRevision: 1, config: publish.body.config, idempotencyKey: publish.body.idempotencyKey });
    expect(authorize.auth).toBeUndefined();
  });

  it("adopts a dashboard project only when its revision is named", async () => {
    await vayro(["init", "--sample"]);
    expect(await vayro(["deploy", "--project", "proj_1"])).toMatchObject({ exit: 2, json: { error: { code: "revision_unknown" } } });
    expect(fake.calls).toEqual([]);
    expect(await vayro(["deploy", "--project", "proj_1", "--expected-revision", "0"])).toMatchObject({ exit: 3, json: { projectId: "proj_1" } });
    expect(fake.calls[0].body).toMatchObject({ projectId: "proj_1", expectedRevision: 0 });
    fake.state.approved = true;
    expect((await vayro(["deploy", "--resume"])).exit).toBe(0);
    expect(readJson(".vayro/project.json")).toMatchObject({ projectId: "proj_1", workspaceId: "ws_1" });
    expect(await vayro(["deploy", "--project", "proj_2"])).toMatchObject({ exit: 2, json: { error: { code: "project_mismatch" } } });
  });

  it("reuses the key after a lost publish reply", async () => {
    await deployed();
    fake.replies["POST projects/proj_1/deployments"] = [{ drop: true }];
    expect((await vayro(["deploy"])).exit).toBe(1);
    expect((await vayro(["deploy"])).exit).toBe(0);
    expect(fake.calls[1].body).toEqual(fake.calls[0].body);
  });

  it("stops on a dashboard change until the caller names the new revision", async () => {
    await deployed();
    fake.state.revision = 7;
    expect(await vayro(["status"])).toMatchObject({ exit: 0, json: { data: { drifted: true } } });
    expect(await vayro(["deploy"])).toMatchObject({ exit: 5, json: { state: "revision_conflict", revision: 7, next: { resume: "vayro deploy --dry-run --expected-revision 7" } } });
    expect(await vayro(["rollback", "1"])).toMatchObject({ exit: 5, json: { next: { resume: "vayro rollback 1 --expected-revision 7" } } });
    expect(await vayro(["deploy", "--expected-revision", "latest"])).toMatchObject({ exit: 0, json: { revision: 8 } });
  });

  const LATEST = "GET projects/proj_1/deployments/latest";

  it.each([
    [["status"], LATEST], [["releases"], "GET projects/proj_1/deployments"], [["releases"], "GET projects/proj_1/activity"], [["activity"], "GET projects/proj_1/activity"],
    [["test"], "POST projects/proj_1/checks"], [["deploy", "--dry-run"], "POST projects/proj_1/deployments"],
  ])("deletes a refused grant during %j and says what happened", async (args, route) => {
    await deployed();
    const files = [readFileSync(project("vayro.json"), "utf8"), readFileSync(project(".vayro/project.json"), "utf8")];
    fake.replies[route] = [fake.fail(401, "unauthorized")];
    const result = await vayro(args);
    expect(result).toMatchObject({ exit: 6, json: {
      error: { code: "grant_revoked" }, projectId: "proj_1", endpoint: "https://mcp.vayro.ai/mcp/proj_1", next: { action: "ask_person", resume: "vayro deploy" },
    } });
    for (const part of ["it expired, was revoked", "saved copy was deleted", "endpoint is not affected", "run vayro deploy", "also publishes the local config"]) {
      expect(result.json.error!.message).toContain(part);
    }
    expect(privateFiles("grants")).toEqual([]);
    expect([readFileSync(project("vayro.json"), "utf8"), readFileSync(project(".vayro/project.json"), "utf8")]).toEqual(files);
    expect(await vayro(args)).toMatchObject({ exit: 6, json: { error: { code: "grant_missing" } } });
    expect(everything).not.toContain(TOKEN);
  });

  it("keeps the grant when the 401 did not come from Vayro", async () => {
    await deployed();
    fake.replies[LATEST] = [{ status: 401, body: { message: "Proxy sign-in required" } }];
    expect(await vayro(["status"])).toMatchObject({ exit: 1, json: { error: { code: "unexpected_response" } } });
    fake.replies["DELETE grants/grant_1"] = [{ status: 401 }];
    expect((await vayro(["logout"])).exit).toBe(1);
    expect(privateFiles("grants")).toHaveLength(1);
  });

  it("keeps newer access that was saved while the refused request was running", async () => {
    await deployed();
    const [grant] = privateFiles("grants");
    const newer = JSON.stringify({ ...JSON.parse(readFileSync(grant, "utf8")), token: "vmg_newer-token-0123456789" });
    const result = await vayro(["status"], { fetch: (async (...args: Parameters<typeof fetch>) => {
      writeFileSync(grant, newer);
      void args;
      return Response.json({ error: { code: "unauthorized", message: "No" } }, { status: 401 });
    }) as typeof fetch });
    expect(result).toMatchObject({ exit: 6, json: { error: { code: "grant_revoked", message: expect.stringContaining("Run the same command again") }, next: { action: "run_command", resume: "vayro status" } } });
    expect(readFileSync(grant, "utf8")).toBe(newer);
  });

  it("does not touch saved access when VAYRO_TOKEN is refused", async () => {
    await deployed();
    fake.replies[LATEST] = [fake.fail(401, "unauthorized")];
    expect(await vayro(["status"], { env: { VAYRO_API_ORIGIN: fake.origin, VAYRO_TOKEN: TOKEN } })).toMatchObject({ exit: 6, json: { next: { action: "replace_token" } } });
    expect(privateFiles("grants")).toHaveLength(1);
  });

  it("says when access expired, sends nothing and keeps the file in case the clock is wrong", async () => {
    await deployed();
    const result = await vayro(["releases"], { now: () => Date.now() + 40 * 86_400_000 });
    expect(result).toMatchObject({ exit: 6, json: { error: { code: "grant_expired" }, next: { resume: "vayro deploy" } } });
    expect(result.json.error!.message).toMatch(/expired on \d{4}-\d\d-\d\d\..*run vayro deploy/);
    expect(fake.calls).toEqual([]);
    expect(privateFiles("grants")).toHaveLength(1);
  });

  it("lists releases with the live one, who published them and what changed", async () => {
    await deployed();
    fake.state.revision = 4;
    const event = (type: string, version: number, actor: string, changed: string[]) => ({
      id: `${type}${version}`, type, createdAt: "2026-12-29T08:40:12.000Z", actor, version, revision: version, userEmail: "ana@example.com",
      diff: { added: [], removed: [], changed, requiresApproval: false },
    });
    fake.replies[LATEST] = [2, 2].map((version) => ({ body: fake.deployment({ version }) }));
    fake.replies["GET projects/proj_1/activity"] = [1, 2].map(() => ({ body: { events: [
      event("release.rolled_back", 2, "browser", []), event("release.published", 4, "cli", ["a", "b", "c", "d"]),
      event("release.published", 3, "browser", []), event("release.published", 2, "cli", ["a"]),
    ] } }));
    const result = await vayro(["releases"]);
    expect(result).toMatchObject({ exit: 0, json: { ok: true, state: "releases_listed", revision: 4, endpoint: "https://mcp.vayro.ai/mcp/proj_1" } });
    const list = result.json.data!.releases as any[];
    expect(list.map(({ version, live }) => [version, live])).toEqual([[4, false], [3, false], [2, true], [1, false]]);
    expect(list[0].published).toMatchObject({ at: "2026-12-29T08:40:12.000Z", actor: "cli", diff: { changed: ["a", "b", "c", "d"] } });
    expect(list[2]).toMatchObject({ published: { actor: "cli" }, restored: { actor: "browser" } });
    expect(list[3]).toMatchObject({ published: null, restored: null });
    expect(result.json.warnings.join()).toContain("recent activity only");
    expect(result.out).not.toContain("ana@example.com");
    expect(fake.calls.every(({ method, auth }) => method === "GET" && auth === `Bearer ${TOKEN}`)).toBe(true);

    const { out } = await vayro(["releases"], { stdoutTTY: true });
    expect(out).toContain("  version 2  LIVE\n    Published 2026-12-29 08:40 UTC with a CLI access grant. Tools: changed a\n    Restored by rollback 2026-12-29 08:40 UTC by an owner in the browser. No tool changes\n");
    expect(out).toContain("Tools: changed a, b, c and 1 more");
  });

  it("takes release history from the list itself when the server sends it", async () => {
    await deployed();
    const change = (actor: string, changed: string[]) => ({ at: "2026-12-01T10:00:00.000Z", actor, diff: { added: [], removed: [], changed, requiresApproval: false } });
    fake.replies["GET projects/proj_1/deployments"] = [{ body: { deployments: [
      fake.deployment({ version: 2, published: change("cli", ["a"]) }),
      fake.deployment({ version: 1, published: change("browser", []), restored: change("cli", ["a"]) }),
    ] } }];
    // Activity has rolled past both releases, as it does on a busy project.
    fake.replies["GET projects/proj_1/activity"] = [{ body: { events: [] } }];
    const result = await vayro(["releases"]);
    expect(result.json.data).toMatchObject({ releases: [
      { version: 2, published: { actor: "cli", diff: { changed: ["a"] } }, restored: null },
      { version: 1, published: { actor: "browser" }, restored: { actor: "cli" } },
    ] });
    expect(result.json.warnings).toEqual([]);

    fake.replies["GET projects/proj_1/deployments"] = [{ body: { deployments: [fake.deployment({ version: 2, published: { at: "soon", actor: "root" } })] } }];
    expect(await vayro(["releases"])).toMatchObject({ json: { ok: false } });
  });

  it("still lists releases when activity or a live release is missing", async () => {
    await deployed();
    fake.replies["GET projects/proj_1/activity"] = [fake.fail(500, "internal_error")];
    fake.replies[LATEST] = [fake.fail(404, "not_found")];
    const result = await vayro(["releases"]);
    expect(result).toMatchObject({ exit: 0, json: { data: { releases: [{ version: 1, live: false, published: null }] } } });
    expect(result.json.warnings.join()).toContain("could not be read");
    // A live version older than the listed ones is still shown.
    fake.replies["GET projects/proj_1/deployments"] = [{ body: { deployments: [fake.deployment({ version: 9 })] } }];
    expect((await vayro(["releases"])).json.data).toMatchObject({ releases: [{ version: 9, live: false }, { version: 1, live: true }] });
  });

  it("lists activity, including types it does not know, without unknown fields or control characters", async () => {
    await deployed();
    const createdAt = "2026-12-29T08:41:00.000Z";
    const reply = { body: { events: [
      { id: "4", type: "end_user.connected", createdAt, secret: "do-not-show" },
      { id: "3", type: "tool.called", createdAt, tool: `get\u001b[2J ${TOKEN}`, statusCode: null, latencyMs: 12, client: null },
      { id: "2", type: "checks.completed", createdAt, actor: "cli", version: 1, revision: 1, checks: [{ name: "discovery", status: "passed" }, { name: "client", status: "not_run" }] },
    ] } };
    fake.replies["GET projects/proj_1/activity"] = [reply, reply, { body: { events: [] } }, { body: { events: [{ id: "1" }] } }];
    const result = await vayro(["activity", "--json"]);
    expect(result).toMatchObject({ exit: 0, json: { ok: true, state: "activity_listed", projectId: "proj_1", data: { events: [{ id: "4", type: "end_user.connected", createdAt }, { latencyMs: 12 }, { checks: [{}, {}] }] } } });
    expect((result.json.data!.events as any[])[1]).not.toHaveProperty("statusCode");
    const { out } = await vayro(["activity"], { stdoutTTY: true });
    expect(out).toContain("2026-12-29 08:41 UTC  end_user.connected\n");
    expect(out).toContain("Checked version 1: discovery passed, client not_run");
    expect(result.out + out).not.toMatch(/do-not-show|vmg_|\u001b/);
    expect((await vayro(["activity"], { stdoutTTY: true })).out).toContain("Nothing has happened yet.");
    expect(await vayro(["activity"])).toMatchObject({ exit: 1, json: { error: { code: "unexpected_response" } } });
    expect(fake.calls.map(({ method }) => method)).toEqual(["GET", "GET", "GET", "GET"]);
  });

  it("names a run of suggested descriptions in words", async () => {
    await deployed();
    fake.replies["GET projects/proj_1/activity"] = [{ body: { events: [{ id: "5", type: "descriptions.suggested", createdAt: "2026-12-29T08:41:00.000Z", actor: "browser" }] } }];
    const { out } = await vayro(["activity"], { stdoutTTY: true });
    expect(out).toContain("Asked for suggested tool descriptions by an owner in the browser");
    expect(out).not.toContain("descriptions.suggested");
  });

  it.each(["releases", "activity"])("%s needs a linked project and takes no arguments", async (name) => {
    expect(await vayro([name])).toMatchObject({ exit: 1, json: { state: "not_deployed", error: { code: "not_deployed" } } });
    expect(await vayro([name, "extra"])).toMatchObject({ exit: 2, json: { error: { code: "usage" } } });
    expect(fake.calls).toEqual([]);
  });

  it("keeps the grant when revocation could not be confirmed", async () => {
    await deployed();
    fake.replies["DELETE grants/grant_1"] = [fake.fail(500, "internal")];
    expect((await vayro(["logout"])).exit).toBe(1);
    expect(privateFiles("grants")).toHaveLength(1);
  });

  it("fails checks that fail or did not run", async () => {
    await deployed();
    const path = "POST projects/proj_1/checks";
    fake.replies[path] = [
      { body: { checks: [{ name: "discovery", status: "passed" }, { name: "upstreamRead", status: "failed", message: "HTTP 403" }] } },
      { body: { checks: [{ name: "discovery", status: "passed" }, { name: "upstreamRead", status: "not_run" }] } },
      { body: { checks: [] } },
    ];
    for (const args of [["test"], ["test", "--tool", "x"], ["test"]]) expect(await vayro(args)).toMatchObject({ exit: 1, json: { ok: false, state: "checks_failed" } });
  });

  it("sends a wider rollback to the dashboard", async () => {
    await deployed();
    fake.replies["POST projects/proj_1/rollback"] = [fake.fail(403, "approval_required")];
    expect(await vayro(["rollback", "1"])).toMatchObject({ exit: 3, json: { state: "approval_required", next: { url: `${fake.origin}/projects/proj_1/releases` } } });
  });
});

describe("credential boundaries", () => {
  it("never contacts an API origin that only the project names", async () => {
    await deployed();
    const link = readJson(".vayro/project.json");
    const requests: string[] = [];
    const spy = (async (url: any) => { requests.push(String(url)); throw new Error("blocked"); }) as typeof fetch;
    for (const args of [["deploy"], ["deploy", "--dry-run"], ["status"], ["releases"], ["activity"], ["test"], ["rollback", "1"], ["logout"]]) {
      expect(await vayro(args, { env: { VAYRO_TOKEN: TOKEN }, fetch: spy })).toMatchObject({ exit: 2, json: { error: { code: "untrusted_api_origin" } } });
    }
    expect(requests).toEqual([]);
    writeFileSync(project(".vayro/project.json"), JSON.stringify({ ...link, apiOrigin: "https://app.vayro.ai" }));
    // The stored grant belongs to the other origin, so production sees no credential either.
    expect(await vayro(["status"], { env: {}, fetch: spy })).toMatchObject({ exit: 6 });
    expect(requests).toEqual([]);
  });

  it.each(["http://app.vayro.ai", "https://user:pass@app.vayro.ai", "https://app.vayro.ai/path", "file:///etc", "http://localhost.evil.test"])("rejects API origin %s", async (origin) => {
    expect(await vayro(["doctor"], { env: { VAYRO_API_ORIGIN: origin } })).toMatchObject({ exit: 2, json: { error: { code: "invalid_api_origin" } } });
  });

  it("rejects a project id that would change the request path", async () => {
    await deployed();
    writeFileSync(project(".vayro/project.json"), JSON.stringify({ ...readJson(".vayro/project.json"), projectId: "../grants/x" }));
    expect(await vayro(["status"])).toMatchObject({ exit: 2, json: { error: { code: "invalid_project_link" } } });
    expect(fake.calls).toEqual([]);
  });

  it("does not follow redirects", async () => {
    await deployed();
    const other = await startFake();
    fake.replies["GET projects/proj_1/deployments/latest"] = [{ status: 307, headers: { location: `${other.origin}/steal` } }];
    expect((await vayro(["status"])).exit).toBe(1);
    expect(other.calls).toEqual([]);
    await other.close();
  });

  it.each([
    "https://evil.test/activate?code=A", "javascript:alert(1)", "ORIGIN/other?code=A", "file:///Applications", `ORIGIN/activate?code=${DEVICE_CODE}`,
  ])("refuses approval link %s", async (link) => {
    await vayro(["init", "--sample"]);
    fake.replies["POST device/authorizations"] = [{ body: {
      deviceCode: DEVICE_CODE, userCode: "WDJB-MJHT", interval: 5, expiresAt: new Date(Date.now() + 1e6).toISOString(), verificationUriComplete: link.replace("ORIGIN", fake.origin),
    } }];
    const result = await vayro(["deploy"], { stdinTTY: true, stdoutTTY: true });
    expect(result.exit).toBe(1);
    expect(result.out).toContain("unsafe_approval_url");
    expect(everything).not.toContain(DEVICE_CODE);
  });

  it("sends only management tokens from VAYRO_TOKEN", async () => {
    await deployed();
    const env = { VAYRO_API_ORIGIN: fake.origin };
    expect(await vayro(["status"], { env: { ...env, VAYRO_TOKEN: "atk_not-a-management-token" } })).toMatchObject({ exit: 6, json: { error: { code: "invalid_token" } } });
    expect(fake.calls).toEqual([]);
    expect((await vayro(["status"], { env: { ...env, VAYRO_TOKEN: TOKEN }, home: join(base, "elsewhere") })).exit).toBe(0);
    expect(everything).not.toContain("not-a-management");
  });

  it("redacts secrets and control characters in server messages", async () => {
    await deployed();
    const nasty = fake.fail(400, "bad", `\u001b[2J${TOKEN} vyr_abc123 \u202eoops`);
    fake.replies["GET projects/proj_1/deployments/latest"] = [nasty, nasty];
    for (const stdoutTTY of [true, false]) {
      const { out } = await vayro(["status"], { stdoutTTY });
      expect(out).toContain("[redacted]");
      expect(out).not.toMatch(/vmg_|vyr_|\u001b|\\u001b|\u202e/);
    }
  });

  it("refuses readable or linked private files and linked directories", async () => {
    await deployed();
    const [grant] = privateFiles("grants");
    chmodSync(grant, 0o644);
    expect(await vayro(["status"])).toMatchObject({ exit: 1, json: { error: { code: "unsafe_state" } } });
    chmodSync(grant, 0o600);
    const copy = join(base, "copy.json");
    writeFileSync(copy, readFileSync(grant), { mode: 0o600 });
    rmSync(grant);
    symlinkSync(copy, grant);
    expect(await vayro(["status"])).toMatchObject({ exit: 1, json: { error: { code: "unsafe_state" } } });
    expect(fake.calls).toEqual([]);

    rmSync(project(".vayro"), { recursive: true });
    mkdirSync(join(base, "outside"));
    symlinkSync(join(base, "outside"), project(".vayro"));
    expect(await vayro(["deploy"])).toMatchObject({ exit: 1, json: { error: { code: "project_link_unwritable" } } });
    expect(readdirSync(join(base, "outside"))).toEqual([]);
  });

  it("reports local setup without values", async () => {
    await deployed();
    const result = await vayro(["doctor"]);
    expect(result).toMatchObject({ exit: 0, json: { state: "healthy" } });
    expect(result.out).toContain("Stored, expires");
    expect(fake.calls).toEqual([]);
    writeFileSync(project("vayro.json"), "{");
    expect(await vayro(["doctor"])).toMatchObject({ exit: 1, json: { state: "problems_found" } });
    expect(everything).not.toContain(TOKEN);
  });
});

it("discovers offline, drafts only by request and never overwrites an existing file", async () => {
  writeFileSync(project("app.js"), "const express = require('express'); const app = express(); app.get('/orders', (req, res) => res.json([]));");
  const scan = await vayro(["discover"]);
  expect(scan.json.data).toMatchObject({ complete: true, routes: [{ method: "GET", path: "/orders" }] });
  expect(existsSync(project("vayro.json"))).toBe(false);
  expect((await vayro(["discover"], { stdoutTTY: true })).out).toContain("GET /orders");
  expect((await vayro(["discover", "--draft"])).exit).toBe(2);
  const args = ["discover", "--draft", "--name", "Orders", "--base-url", "https://orders.example.com", "--auth", "bearer"];
  expect((await vayro(args)).json).toMatchObject({ state: "drafted", data: { drafted: 1 } });
  expect(readJson("vayro.json")).toMatchObject({ upstream: { auth: { secretRef: "API_TOKEN" } }, tools: [{ enabled: false }] });
  expect(await vayro(args)).toMatchObject({ exit: 2, json: { error: { code: "file_exists" } } });
  expect((await vayro(["preview"])).exit).toBe(0);
  expect(fake.calls).toHaveLength(0);
});

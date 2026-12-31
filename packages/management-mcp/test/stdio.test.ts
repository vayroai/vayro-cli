/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC answers are checked by the assertions */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

const TOKEN = "vmg_test-token-0123456789";
const ENV_TOKEN = "vmg_environment-token-987654321";
const CONFIG = {
  version: 1, name: "Bookings", upstream: { baseUrl: "https://api.example.com", auth: { mode: "none" } },
  tools: [{ id: "bookings.upcoming", name: "list_bookings", title: "List bookings", description: "Read bookings.", method: "GET", path: "/bookings" }],
};

let base: string, dist: string, home: string, project: string, origin: string;
let api: HttpServer, child: ChildProcess, output: string, nextId: number;
let calls: { route: string; auth?: string; body: any }[];
let waiting: Map<number, (value: any) => void>;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "vayro-mcp-")));
  dist = join(base, "dist");
  execFileSync(process.execPath, [join(import.meta.dirname, "../build.mjs"), dist]);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

beforeEach(async () => {
  calls = [];
  output = "";
  nextId = 0;
  waiting = new Map();
  api = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const call = { route: `${request.method} ${request.url}`, auth: request.headers.authorization, body: text ? JSON.parse(text) : undefined };
    calls.push(call);
    const deployment = { projectId: "proj_1", workspaceId: "ws_1", revision: 3, version: 2, endpoint: "https://mcp.vayro.ai/mcp/proj_1" };
    let [status, body]: [number, unknown] = [500, {}];
    if (call.auth !== `Bearer ${TOKEN}`) [status, body] = [401, { error: { code: "unauthorized", message: "No" } }];
    else if (call.route === "GET /api/v1/projects/proj_1/deployments/latest") [status, body] = [200, deployment];
    else if (call.route === "GET /api/v1/projects/proj_1/deployments") [status, body] = [200, { deployments: [deployment, { ...deployment, version: 1, revision: 1 }] }];
    else if (call.route === "GET /api/v1/projects/proj_1/activity") {
      [status, body] = [200, { events: [{ id: "1", type: "release.published", createdAt: "2026-12-29T08:40:00.000Z", actor: "cli", version: 2, revision: 3 }] }];
    } else if (call.route === "POST /api/v1/projects/proj_1/deployments" && call.body.dryRun === true) {
      [status, body] = call.body.expectedRevision === 3
        ? [200, { ...deployment, diff: { added: ["bookings.upcoming"], removed: [], changed: [], requiresApproval: true } }]
        : [409, { error: { code: "revision_conflict", message: "Changed" } }];
    }
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const root = mkdtempSync(join(base, "case-"));
  home = join(root, "home");
  project = join(root, "project");
  for (const dir of [home, project]) mkdirSync(dir);
  writeFileSync(join(project, "vayro.json"), JSON.stringify(CONFIG));
  child = spawn(process.execPath, [join(dist, "server.js"), "--project-dir", project], {
    env: { PATH: process.env.PATH, HOME: home, VAYRO_API_ORIGIN: origin, VAYRO_TOKEN: ENV_TOKEN } as unknown as NodeJS.ProcessEnv,
  });
  child.stderr!.on("data", (chunk) => { output += chunk; });
  createInterface({ input: child.stdout! }).on("line", (line) => {
    output += line;
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
});
afterEach(async () => {
  child.kill("SIGKILL");
  await new Promise((done) => { api.closeAllConnections(); api.close(done); });
});

const request = (method: string, params: unknown = {}) => new Promise<any>((done) => {
  const id = ++nextId;
  waiting.set(id, done);
  child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
});
const call = async (name: string, args = {}) => (await request("tools/call", { name, arguments: args })).result.structuredContent;
const files = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
  try { return [name, readFileSync(join(dir, name), "utf8")]; } catch { return [name]; }
});

function link() {
  mkdirSync(join(project, ".vayro"));
  writeFileSync(join(project, ".vayro/project.json"), JSON.stringify({
    projectId: "proj_1", workspaceId: "ws_1", apiOrigin: origin, endpoint: "https://mcp.vayro.ai/mcp/proj_1", revision: 3,
  }));
}
function grant() {
  const dir = join(home, ".config/vayro/grants");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = createHash("sha256").update(JSON.stringify([origin, "proj_1"])).digest("hex");
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({
    origin, projectId: "proj_1", grantId: "grant_1", token: TOKEN, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  }), { mode: 0o600 });
}

it("works offline before a project is linked and writes nothing", async () => {
  mkdirSync(join(project, "app/api/rooms"), { recursive: true });
  writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { next: "16.0.0" } }));
  writeFileSync(join(project, "app/api/rooms/route.ts"), "export async function GET() { return Response.json([]); }\n");
  const before = [files(project), files(home)];
  expect((await request("initialize", { protocolVersion: "2025-11-25" })).result.serverInfo.version).toBe("0.1.1");
  expect(await call("vayro_preview")).toMatchObject({ ok: true, state: "previewed", data: { tools: [{ name: "list_bookings" }] } });
  expect(await call("vayro_discover")).toMatchObject({ ok: true, state: "scanned", data: { routes: [{ method: "GET", path: "/api/rooms" }] } });
  expect(await call("vayro_doctor")).toMatchObject({ ok: true, state: "healthy" });
  expect(await call("vayro_status")).toMatchObject({ ok: true, state: "not_deployed" });
  expect(await call("vayro_dry_run")).toMatchObject({ ok: true, state: "dry_run", data: { newProject: true, diff: { requiresApproval: true } } });
  expect(calls).toEqual([]);
  expect([files(project), files(home)]).toEqual(before);
});

it("reads and dry-runs a linked project with the saved grant only", async () => {
  link();
  grant();
  const before = [files(project), files(home)];
  expect(await call("vayro_status")).toMatchObject({ ok: true, state: "deployed", revision: 3, data: { version: 2 } });
  expect(await call("vayro_dry_run")).toMatchObject({
    ok: true, state: "dry_run", data: { diff: { added: ["bookings.upcoming"], requiresApproval: true } }, forOwner: { command: "vayro deploy" },
  });
  expect(await call("vayro_dry_run", { expectedRevision: 1 })).toMatchObject({ ok: false, error: { code: "revision_conflict" } });
  expect(await call("vayro_releases")).toMatchObject({
    ok: true, state: "releases_listed", data: { releases: [{ version: 2, live: true, published: { actor: "cli" } }, { version: 1, live: false }] }, forOwner: null,
  });
  expect(await call("vayro_activity")).toMatchObject({ ok: true, state: "activity_listed", data: { events: [{ type: "release.published", version: 2 }] } });
  expect(calls.filter(({ route }) => !route.startsWith("GET")).map(({ body }) => body.dryRun)).toEqual([true, true]);
  expect(new Set(calls.map(({ auth }) => auth))).toEqual(new Set([`Bearer ${TOKEN}`]));
  expect([files(project), files(home)]).toEqual(before);
  expect(output).not.toContain(TOKEN);
  expect(output).not.toContain(ENV_TOKEN);
});

it("deletes a grant Vayro refuses and tells the owner what to run", async () => {
  link();
  grant();
  const saved = join(home, ".config/vayro/grants", readdirSync(join(home, ".config/vayro/grants"))[0]);
  writeFileSync(saved, readFileSync(saved, "utf8").replace(TOKEN, "vmg_revoked-token-0123456789"));
  const before = files(project);
  expect(await call("vayro_activity")).toMatchObject({
    ok: false, error: { code: "grant_revoked", message: expect.stringContaining("saved copy was deleted") }, forOwner: { command: "vayro deploy" },
  });
  expect(existsSync(saved)).toBe(false);
  expect(files(project)).toEqual(before);
  expect(output).not.toContain("vmg_revoked");
});

it("does not fall back to VAYRO_TOKEN", async () => {
  link();
  expect(await call("vayro_status")).toMatchObject({ ok: false, error: { code: "grant_missing" } });
  expect(calls).toEqual([]);
});

it("sends nothing to an origin named only by the project", async () => {
  mkdirSync(join(project, ".vayro"));
  writeFileSync(join(project, ".vayro/project.json"), JSON.stringify({
    projectId: "proj_1", workspaceId: "ws_1", apiOrigin: "https://evil.example", endpoint: "https://mcp.vayro.ai/mcp/proj_1",
  }));
  expect(await call("vayro_dry_run")).toMatchObject({ ok: false, error: { code: "untrusted_api_origin" } });
  expect(calls).toEqual([]);
});

it("exits when the client disconnects or sends an endless message", async () => {
  const exited = new Promise((done) => child.once("exit", done));
  child.stdin!.on("error", () => {});
  child.stdin!.write("x".repeat(1024 * 1024 + 1));
  expect(await exited).toBe(1);
  const closed = spawnSync(process.execPath, [join(dist, "server.js"), "--project-dir", project], { input: "" });
  expect(closed.status).toBe(0);
});

it("needs an explicit project and refuses a config outside it", () => {
  const start = (...args: string[]) => spawnSync(process.execPath, [join(dist, "server.js"), ...args], { input: "", encoding: "utf8" });
  expect(start().status).toBe(2);
  expect(start("--project-dir", project, "--file", "../vayro.json").status).toBe(2);
  expect(start("--project-dir", join(project, "missing")).status).toBe(2);
  expect(start("--version").stdout).toBe("0.1.1\n");
});

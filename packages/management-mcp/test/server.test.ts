/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC answers are checked by the assertions */
import { expect, it, vi } from "vitest";
import type { Output } from "../../cli/src/types";
import { cliEnvironment, CliUnavailable, type RunCli } from "../src/cli";
import { Server } from "../src/server";

const result = (extra: Partial<Output> = {}): Output => ({
  schema: "vayro.cli/1", command: "status", ok: true, state: "deployed", projectId: "proj_1", revision: 3,
  endpoint: "https://mcp.vayro.ai/mcp/proj_1", checks: [], warnings: [], error: null, next: null, ...extra,
});
const start = (run: RunCli = async () => result()) => {
  const spy = vi.fn(run);
  const server = new Server(spy, "0.1.0");
  const send = async (method: string, params?: unknown, id: unknown = 1) =>
    (await server.receive(JSON.stringify({ jsonrpc: "2.0", id, method, params }))) as any;
  return { spy, server, send, call: (name: string, args?: unknown, id?: unknown) => send("tools/call", { name, arguments: args }, id) };
};

it("negotiates a protocol version", async () => {
  const { send } = start();
  expect((await send("initialize", { protocolVersion: "2025-06-18" })).result).toMatchObject({
    protocolVersion: "2025-06-18", serverInfo: { name: "vayro-management", version: "0.1.0" },
  });
  expect((await send("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion).toBe("2025-11-25");
  expect((await send("ping")).result).toEqual({});
  // Newer clients probe with this, then fall back to initialize.
  expect((await send("server/discover")).error.code).toBe(-32601);
});

it("lists only read-only tools", async () => {
  const { tools } = (await start().send("tools/list")).result;
  expect(tools.map((tool: any) => tool.name)).toEqual(["vayro_doctor", "vayro_discover", "vayro_preview", "vayro_status", "vayro_releases", "vayro_activity", "vayro_dry_run"]);
  for (const tool of tools) {
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
  }
});

it("runs one fixed command per tool", async () => {
  const { spy, call } = start();
  for (const name of ["vayro_doctor", "vayro_discover", "vayro_preview", "vayro_status", "vayro_releases", "vayro_activity", "vayro_dry_run"]) await call(name);
  await call("vayro_dry_run", { expectedRevision: 4 });
  await call("vayro_dry_run", { expectedRevision: "latest" });
  expect(spy.mock.calls.map(([command]) => command)).toEqual([
    ["doctor"], ["discover"], ["preview"], ["status"], ["releases"], ["activity"], ["deploy", "--dry-run"],
    ["deploy", "--dry-run", "--expected-revision=4"], ["deploy", "--dry-run", "--expected-revision=latest"],
  ]);
});

it.each([
  ["vayro_dry_run", { expectedRevision: "1 --resume" }], ["vayro_dry_run", { expectedRevision: -1 }],
  ["vayro_dry_run", { expectedRevision: 1.5 }], ["vayro_dry_run", { expectedRevision: null }],
  ["vayro_dry_run", { dryRun: false }], ["vayro_releases", { version: 1 }], ["vayro_activity", { limit: 5 }], ["vayro_preview", { file: "/etc/passwd" }],
])("refuses unexpected arguments: %s %j", async (name, args) => {
  const { spy, call } = start();
  expect((await call(name, args)).result).toMatchObject({ isError: true, structuredContent: { error: { code: "invalid_arguments" } } });
  expect(spy).not.toHaveBeenCalled();
});

it("refuses tools it does not have", async () => {
  const { spy, call } = start();
  for (const name of ["vayro_deploy", "vayro_rollback", "vayro_approve", "vayro_logout", "logout", "constructor", "__proto__"]) {
    expect((await call(name)).error.code).toBe(-32602);
  }
  expect((await call("vayro_status", [])).error.code).toBe(-32602);
  expect(spy).not.toHaveBeenCalled();
});

it("hands next steps to the owner", async () => {
  const { call } = start(async () => result({
    ok: false, state: "approval_pending", next: { action: "open_url", message: "Give the owner this link.", ask: "Is it approved?", url: "https://app.vayro.ai/activate?code=WDJB-MJHT", resume: "vayro deploy --resume" },
  }));
  const { structuredContent, content, isError } = (await call("vayro_status")).result;
  expect(isError).toBe(false);
  expect(structuredContent).toMatchObject({
    schema: "vayro.management/1", tool: "vayro_status", ok: false,
    forOwner: { action: "open_url", message: "Give the owner this link.", ask: "Is it approved?", url: "https://app.vayro.ai/activate?code=WDJB-MJHT", command: "vayro deploy --resume" },
  });
  expect(structuredContent).not.toHaveProperty("next");
  expect(JSON.parse(content[0].text)).toEqual(structuredContent);
});

it("reports failures without internal details", async () => {
  const failed = start(async () => result({ ok: false, state: "failed", error: { code: "grant_missing", message: "No grant." } }));
  expect((await failed.call("vayro_status")).result).toMatchObject({ isError: true, structuredContent: { error: { code: "grant_missing" } } });
  const missing = start(async () => { throw new CliUnavailable("stopped"); });
  expect((await missing.call("vayro_status")).result.structuredContent.error.code).toBe("cli_unavailable");
  const broken = start(async () => { throw new Error("secret detail"); });
  expect(JSON.stringify(await broken.call("vayro_status"))).not.toContain("secret detail");
});

it("cancels a running call and stays silent about it", async () => {
  const { server, call } = start((_command, signal) => new Promise((_, fail) => signal.addEventListener("abort", () => fail(new Error("aborted")))));
  const running = call("vayro_status", {}, "a");
  expect((await call("vayro_status", {}, "a")).error.code).toBe(-32600);
  expect(await server.receive(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "a" } }))).toBeNull();
  expect(await running).toBeNull();
});

it("survives malformed messages", async () => {
  const { server } = start();
  expect(await server.receive("{")).toMatchObject({ id: null, error: { code: -32700 } });
  for (const bad of [[], null, 1, {}, { jsonrpc: "2.0", id: 1 }, { jsonrpc: "2.0", id: {}, method: "ping" }]) {
    expect(await server.receive(JSON.stringify(bad))).toMatchObject({ error: { code: -32600 } });
  }
  expect(await server.receive(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).toBeNull();
  expect(await server.receive(JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} }))).toBeNull();
});

it("does not pass credentials from the environment", () => {
  expect(cliEnvironment({ HOME: "/h", VAYRO_TOKEN: "vmg_x", NODE_OPTIONS: "--require x", AWS_SECRET_ACCESS_KEY: "x", VAYRO_API_ORIGIN: "https://app.example.com" }))
    .toEqual({ HOME: "/h", VAYRO_API_ORIGIN: "https://app.example.com" });
});

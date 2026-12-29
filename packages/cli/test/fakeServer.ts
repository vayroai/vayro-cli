import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export type Call = { method: string; path: string; auth: string | undefined; body: any };
type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; drop?: boolean };

export const TOKEN = "vmg_test-token-0123456789";
export const DEVICE_CODE = "device-code-0123456789";

/** A loopback stand-in for app.vayro.ai with the wave 1 routes. `replies` overrides a route, in order. */
export async function startFake() {
  const calls: Call[] = [];
  const replies: Record<string, Reply[]> = {};
  const state = { revision: 0, approved: false, issued: false };
  const read = async (request: IncomingMessage) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    return text ? JSON.parse(text) : undefined;
  };
  const server = createServer(async (request, response) => {
    const path = request.url!.replace(/^\/api\/v1\//, "");
    const call: Call = { method: request.method!, path, auth: request.headers.authorization, body: await read(request) };
    calls.push(call);
    // The real device routes refuse anything that looks like a browser.
    if (["origin", "sec-fetch-site", "cookie"].some((name) => name in request.headers)) {
      response.writeHead(403).end();
      return;
    }
    const reply = replies[`${call.method} ${path}`]?.shift() ?? route(call);
    if (reply.drop) return void request.socket.destroy();
    response.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
    response.end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const deployment = (extra = {}) => ({
    projectId: "proj_1", workspaceId: "ws_1", revision: state.revision, version: state.revision,
    endpoint: "https://mcp.vayro.ai/mcp/proj_1", ...extra,
  });
  const fail = (status: number, code: string, message = code): Reply => ({ status, body: { error: { code, message } } });

  function route(call: Call): Reply {
    if (call.path === "device/authorizations") {
      return { body: {
        deviceCode: DEVICE_CODE, userCode: "WDJB-MJHT", verificationUriComplete: `${origin}/activate?code=WDJB-MJHT`,
        expiresAt: new Date(Date.now() + 600_000).toISOString(), interval: 5,
      } };
    }
    if (call.path === "device/token") {
      if (!state.approved) return fail(400, "authorization_pending");
      if (state.issued) return fail(400, "expired_token");
      state.issued = true;
      state.revision += 1;
      return { body: { token: TOKEN, grantId: "grant_1", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), deployment: deployment() } };
    }
    if (call.auth !== `Bearer ${TOKEN}`) return fail(401, "unauthorized");
    if (call.path === "projects/proj_1/deployments/latest") return { body: deployment() };
    if (call.method === "GET" && call.path === "projects/proj_1/deployments") {
      return { body: { deployments: Array.from({ length: state.revision }, (_, i) => deployment({ version: state.revision - i, revision: state.revision - i })) } };
    }
    if (call.path === "projects/proj_1/activity") {
      return { body: { events: [
        { id: "2", type: "tool.called", createdAt: "2026-12-29T08:41:00.000Z", tool: "list_upcoming_bookings", statusCode: 200, latencyMs: 12, client: "claude" },
        { id: "1", type: "release.published", createdAt: "2026-12-29T08:40:00.000Z", actor: "browser", version: 1, revision: 1,
          diff: { added: ["bookings.upcoming"], removed: [], changed: [], requiresApproval: true } },
      ] } };
    }
    if (call.path === "projects/proj_1/deployments" || call.path === "projects/proj_1/rollback") {
      if (call.body.expectedRevision !== state.revision) return fail(409, "revision_conflict");
      if (!call.body.dryRun) state.revision += 1;
      return { body: deployment({ diff: { added: [], removed: [], changed: ["bookings.upcoming"], requiresApproval: false } }) };
    }
    if (call.path === "projects/proj_1/checks") {
      return { body: { checks: [
        { name: "discovery", status: "passed" }, { name: "upstreamRead", status: call.body.tool ? "passed" : "not_run" }, { name: "client", status: "not_run" },
      ] } };
    }
    if (call.path === "grants/grant_1") return { body: { ok: true } };
    return fail(404, "not_found");
  }
  return { origin, calls, replies, state, deployment, fail, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) };
}
export type Fake = Awaited<ReturnType<typeof startFake>>;

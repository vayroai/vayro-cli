import { chmodSync, existsSync, rmSync, statSync, symlinkSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workspace, type Workspace } from "./harness";

let w: Workspace;
beforeEach(async () => { w = await workspace(); });
afterEach(() => w.close());

const enabled = (file = "vayro.json") => JSON.parse(w.read(file)).tools.filter((tool: any) => tool.enabled).map((tool: any) => tool.name);
const DESCRIPTION = "List rooms with their size and price. Leaves out bookings.";
const describeOn = () => w.edit((config) => { for (const tool of config.tools) if (tool.enabled) tool.description = DESCRIPTION; });
const openapi = (servers?: unknown) => ({
  openapi: "3.1.0", info: { title: "Rooms API", version: "1" }, ...(servers ? { servers } : {}),
  paths: {
    "/rooms": { get: { operationId: "listRooms", description: "List rooms.", responses: {} }, post: { operationId: "createRoom", description: "Create a room.", responses: {} } },
    "/prices": { get: { operationId: "listPrices", description: "List prices.", responses: {} } },
  },
});

describe("a first install", () => {
  it("ends at choosing one read, whichever command is run, and never at deploy", async () => {
    w.app();
    const drafted = await w.draft();
    for (const args of [["discover"], ["init"], ["preview"], ["doctor"], ["status"], ["setup"], ["deploy", "--dry-run"], ["deploy"]]) {
      const { json } = await w.vayro(args);
      expect([args, json.next]).toEqual([args, drafted.json.next]);
    }
    expect(drafted.json.next).toMatchObject({
      action: "ask_person", resume: "vayro setup --tools <name>",
      ask: expect.stringMatching(/^Which read should an assistant have first: .*get_api_rooms \(GET \/api\/rooms\).*No credential is sent, so anyone who connects can read it\./),
    });
    expect(w.fake.calls).toEqual([]);
    expect(existsSync(w.path(".vayro"))).toBe(false);
  });

  it.each([[["deploy"]], [["deploy", "--dry-run"]], [["deploy", "--project", "proj_9"]]])("refuses %j while nothing is on", async (args) => {
    w.app();
    await w.draft();
    expect(await w.vayro(args)).toMatchObject({ exit: 2, json: { ok: false, state: "no_tools_enabled", error: { code: "no_tools_enabled" }, next: { action: "ask_person" } } });
    expect(w.fake.calls).toEqual([]);
  });

  it("is not healthy while nothing is on", async () => {
    w.app();
    await w.draft();
    expect(await w.vayro(["doctor"])).toMatchObject({ exit: 1, json: { ok: false, state: "no_tools_enabled", error: { code: "no_tools_enabled" } } });
    await w.vayro(["setup", "--tools", "get_api_rooms"]);
    describeOn();
    expect(await w.vayro(["doctor"])).toMatchObject({ exit: 0, json: { ok: true, state: "healthy", next: { resume: "vayro preview" } } });
  });

  it("asks for a real description, by tool name, before it suggests a deploy", async () => {
    w.app();
    await w.draft();
    const chosen = await w.vayro(["setup", "--tools", "get_api_rooms"]);
    expect(chosen).toMatchObject({ exit: 0, json: { state: "tools_chosen", next: { action: "edit_config", message: expect.stringContaining("get_api_rooms"), resume: "vayro preview" } } });
    expect((await w.vayro(["preview"])).json.warnings[0]).toContain("get_api_rooms is on, but its description is only the request line");
    expect((await w.vayro(["doctor"])).json.next!.action).toBe("edit_config");
    describeOn();
    expect((await w.vayro(["preview"])).json.next).toMatchObject({ action: "ask_person", ask: expect.stringContaining("https://api.rooms.co"), resume: "vayro deploy" });
  });

  it("asks for the address instead of deploying a placeholder one", async () => {
    await w.vayro(["init", "--sample"]);
    expect((await w.vayro(["preview"])).json.next).toMatchObject({ action: "ask_person", ask: expect.stringContaining("public https:// address") });
  });

  it("sends pass-through to the dashboard first and says when personal keys may be refused", async () => {
    w.app();
    await w.draft();
    await w.vayro(["setup", "--tools", "get_api_rooms"]);
    describeOn();
    w.edit((config) => { config.upstream.auth = { mode: "passthrough", issuer: "https://auth.rooms.co" }; });
    expect((await w.vayro(["preview"])).json.next).toMatchObject({ url: `${w.fake.origin}/projects/new`, resume: "vayro deploy --project <project-id> --expected-revision <revision>" });
    w.edit((config) => { config.upstream.auth = { mode: "userKey", header: "X-Api-Key" }; });
    expect((await w.vayro(["preview"])).json.next!.message).toContain("user_keys_unavailable");
    w.fake.replies["POST device/authorizations"] = [w.fake.fail(400, "user_keys_unavailable")];
    const { json } = await w.vayro(["deploy"]);
    expect(json).toMatchObject({ error: { code: "user_keys_unavailable" }, next: { action: "ask_person", message: expect.stringContaining("Do not switch to a shared credential") } });
  });

  it("still allows every tool to be turned off on a live project", async () => {
    await w.deployed();
    w.edit((config) => { config.upstream.baseUrl = "https://api.rooms.co"; });
    expect((await w.vayro(["doctor"])).json.next!.resume).toBe("vayro status");
    w.edit((config) => { config.tools[0].enabled = false; });
    expect(await w.vayro(["deploy", "--dry-run"])).toMatchObject({ exit: 0, json: { state: "dry_run", next: { ask: expect.stringContaining("Every tool is off") } } });
    expect(await w.vayro(["doctor"])).toMatchObject({ exit: 0, json: { state: "healthy" } });
    const { json } = await w.vayro(["deploy"]);
    expect(json).toMatchObject({ ok: true, state: "deployed", revision: 2 });
    expect(json.warnings.join()).toContain("nothing to offer");
  });
});

describe("where a config comes from", () => {
  it("puts an OpenAPI file first, and asks for its address when the file has none", async () => {
    w.app();
    w.write("docs/openapi.json", openapi());
    const { json } = await w.vayro(["discover"]);
    expect(json.next).toMatchObject({ action: "ask_person", resume: "vayro init --openapi docs/openapi.json --base-url <https-address>" });
    expect(await w.vayro(["init", "--openapi", "docs/openapi.json"])).toMatchObject({ exit: 2, json: { next: { action: "ask_person", resume: json.next!.resume } } });
    const imported = await w.vayro(["init", "--openapi", "docs/openapi.json", "--base-url", "https://api.rooms.co"]);
    expect(imported).toMatchObject({ exit: 0, json: { data: { upstream: "https://api.rooms.co" }, next: { action: "ask_person", resume: "vayro setup --tools <name>", ask: expect.stringMatching(/^Which read should an assistant have first: .*listPrices/) } } });
    expect(enabled()).toEqual([]);
    expect(await w.vayro(["init", "--sample", "--force", "--base-url", "https://api.rooms.co"])).toMatchObject({ exit: 2, json: { error: { code: "usage" } } });
  });

  it("asks which app when there are several", async () => {
    w.app();
    w.write("api/package.json", { dependencies: { express: "5.0.0" } });
    w.write("api/server.js", "const express = require('express');\nconst app = express();\napp.get('/health', (req, res) => res.json({}));\napp.listen(1);\n");
    const { next, data } = (await w.vayro(["discover"])).json;
    expect(data.apps).toHaveLength(2);
    expect(next).toMatchObject({ ask: expect.stringContaining("Which app is it"), resume: expect.stringContaining("--app <id>") });
  });
});

describe("setup without a person at the terminal", () => {
  it.each([
    ["JSON output", { stdinTTY: true, stdoutTTY: true }, ["setup", "--json"]],
    ["no terminal", {}, ["setup"]],
    ["Claude Code", { stdinTTY: true, stdoutTTY: true, env: { CLAUDE_CODE_CHILD_SESSION: "1" } }, ["setup"]],
    ["Claude Code, older name", { stdinTTY: true, stdoutTTY: true, env: { CLAUDECODE: "1" } }, ["setup"]],
    ["Cursor", { stdinTTY: true, stdoutTTY: true, env: { CURSOR_AGENT: "1" } }, ["setup"]],
  ])("never prompts with %s", async (_, io, args) => {
    w.app();
    const { exit, json } = await w.vayro(args, io);
    expect([exit, json.state, json.next!.action]).toEqual([0, "no_config", "ask_person"]);
    expect(existsSync(w.path("vayro.json"))).toBe(false);
  });

  it("gives one state and one next step at every point, without a request", async () => {
    const at = async () => {
      const calls = w.fake.calls.length;
      const { exit, json } = await w.vayro(["setup"]);
      expect(w.fake.calls).toHaveLength(calls);
      return [exit, json.state, json.next!.action, json.next!.resume];
    };
    w.app();
    expect(await at()).toEqual([0, "no_config", "ask_person", "vayro discover --draft --name project --base-url <https-address> --auth <none|bearer>"]);
    await w.draft();
    expect(await at()).toEqual([0, "no_tools_enabled", "ask_person", "vayro setup --tools <name>"]);
    await w.vayro(["setup", "--tools", "get_api_rooms"]);
    expect(await at()).toEqual([0, "needs_description", "edit_config", "vayro preview"]);
    describeOn();
    w.edit((config) => { config.upstream.baseUrl = "https://api.example.com"; });
    expect(await at()).toEqual([0, "needs_address", "ask_person", "vayro preview"]);
    w.edit((config) => { config.upstream.baseUrl = "https://api.rooms.co"; });
    expect(await at()).toEqual([0, "ready_to_deploy", "ask_person", "vayro deploy"]);
    await w.vayro(["deploy"]);
    expect(await at()).toEqual([3, "approval_pending", "open_url", "vayro deploy --resume"]);
    w.edit((config) => { config.name = "Changed"; });
    expect((await w.vayro(["setup"])).json.warnings[0]).toContain("changed since approval was requested");
    w.fake.state.approved = true;
    await w.vayro(["deploy", "--resume"]);
    expect(await at()).toEqual([0, "deployed", "ask_person", undefined]);
    rmSync(w.path("vayro.json"));
    expect(await at()).toEqual([0, "deployed", "ask_person", undefined]);
  });

  it("points a script that types only vayro at setup", async () => {
    for (const argv of [[], ["--json"]]) expect(await w.vayro(argv)).toMatchObject({ exit: 2, json: { error: { code: "usage", message: expect.stringContaining("npx vayro-cli setup --json") }, next: { action: "run_command", resume: "npx vayro-cli setup --json" } } });
  });
});

describe("no spec", () => {
  it("has the assistant read the handler and write one tool, and mentions a file only as the last resort", async () => {
    w.write("main.go", "package main\n");
    for (const command of ["setup", "discover"]) {
      const { exit, json } = await w.vayro([command]);
      expect([exit, json.next!.action, json.next!.resume]).toEqual([0, "edit_config", "vayro preview"]);
      expect(json.next!.message).toMatch(/read the whole handler of one GET route[\s\S]*No OpenAPI file is needed[\s\S]*never invent a route[\s\S]*Import or enter API details/);
      expect(json.next!.ask).not.toMatch(/OpenAPI|Markdown/);
      expect(json.next!.url).toBe(`${w.fake.origin}/projects/new`);
      expect(json.data.template.tools).toHaveLength(1);
      w.write("vayro.json", json.data.template);
      // Nothing left as a placeholder can get through.
      expect(await w.vayro(["preview"])).toMatchObject({ exit: 2, json: { error: { code: "invalid_config" } } });
      expect(await w.vayro(["doctor"])).toMatchObject({ exit: 1, json: { state: "problems_found" } });
      rmSync(w.path("vayro.json"));
    }
  });

  it("accepts the template once it is filled in, and then asks the person about that one read", async () => {
    const { template } = (await w.vayro(["setup"])).json.data;
    const [tool] = template.tools;
    const filled = {
      ...template, name: "Rooms", upstream: { baseUrl: "https://api.rooms.co/v1", auth: { mode: "none" } },
      tools: [{ ...tool, id: "rooms.get", name: "get_room", title: "Get a room", description: DESCRIPTION, path: "/rooms/{id}", parameters: [{ ...tool.parameters[0], name: "id", in: "path", description: "Room ID." }] }],
    };
    w.write("vayro.json", filled);
    expect((await w.vayro(["preview"])).json.next).toMatchObject({ action: "ask_person", ask: expect.stringContaining("get_room (GET /rooms/{id})"), resume: "vayro setup --tools <name>" });
    expect((await w.vayro(["setup", "--tools", "get_room"])).json.next).toMatchObject({ resume: "vayro deploy" });
    // A guessed input, method or address is caught offline.
    for (const [change, path] of [
      [(c: any) => { c.tools[0].parameters = []; }, "tools[0].path"], [(c: any) => { c.tools[0].method = "get"; }, "tools[0].method"],
      [(c: any) => { c.upstream.baseUrl = "http://localhost:3000"; }, "upstream.baseUrl"], [(c: any) => { c.tools[0].headers = {}; }, "tools[0].headers"],
    ] as const) {
      w.write("vayro.json", filled);
      w.edit(change);
      const { exit, json } = await w.vayro(["preview"]);
      expect([exit, json.data.issues.map((issue: any) => issue.path)]).toEqual([2, expect.arrayContaining([path])]);
    }
  });

  it("does not offer the template when there is something better", async () => {
    w.app();
    expect((await w.vayro(["setup"])).json.data.template).toBeUndefined();
  });

  it("does not scan the home folder", async () => {
    w.write("../home/app/api/rooms/route.ts", "export async function GET() { return Response.json([]); }\n");
    for (const command of [["setup"], ["discover"]]) {
      expect(await w.vayro(command, { cwd: w.home })).toMatchObject({ exit: 2, json: { error: { code: "not_a_project" }, next: { action: "ask_person" } } });
    }
  });
});

describe("finding an OpenAPI file", () => {
  it("finds one that is not named as one, and leaves other data files alone", async () => {
    w.write("api.yaml", "# Rooms\nopenapi: 3.0.3\ninfo: { title: Rooms API, version: '1' }\npaths:\n  /rooms:\n    get: { responses: {} }\n");
    w.write("docker-compose.yaml", "services: { api: { image: openapi } }\n");
    w.write("secrets.yaml", "openapi: 3.0.0\npaths: {}\n");
    const { json } = await w.vayro(["setup"]);
    expect(json.data.openapi.map(({ file }: any) => file)).toEqual(["api.yaml"]);
    expect(json.next!.resume).toBe("vayro init --openapi api.yaml --base-url <https-address>");
  });

  it("does not pick one of several by itself", async () => {
    w.write("openapi.json", openapi([{ url: "https://api.payments.co" }]));
    w.write("docs/v1.json", openapi([{ url: "https://api.rooms.co" }]));
    const { next } = (await w.vayro(["setup"])).json;
    expect(next).toMatchObject({ message: expect.stringMatching(/2 OpenAPI files here: openapi\.json.*docs\/v1\.json/), resume: "vayro init --openapi <file> --base-url <https-address>" });
  });
});

describe("a folder that is already in use", () => {
  const creating = [["discover", "--draft", "--name", "Rooms", "--base-url", "https://api.rooms.co", "--auth", "none"], ["init", "--sample"], ["init", "--openapi", "spec/openapi.json", "--base-url", "https://api.rooms.co"]];
  const prepare = async () => {
    w.app();
    w.write("spec/openapi.json", openapi());
  };

  it("shows a live project to the person before anything changes", async () => {
    await w.deployed();
    const { json } = await w.vayro(["setup"]);
    expect(json).toMatchObject({ state: "deployed", next: {
      action: "ask_person", ask: expect.stringContaining("already has a live server at https://mcp.vayro.ai/mcp/proj_1"),
      message: expect.stringMatching(/Stop and tell the person[\s\S]*Change nothing[\s\S]*without another approval/), url: `${w.fake.origin}/projects/proj_1/connect`,
    } });
  });

  it("refuses a new config in a linked folder that lost its own, because it would replace the live tools", async () => {
    await w.deployed();
    await prepare();
    rmSync(w.path("vayro.json"));
    for (const args of creating) {
      expect(await w.vayro(args)).toMatchObject({ exit: 2, json: { error: { code: "already_deployed" }, projectId: "proj_1", next: { action: "ask_person", message: expect.stringContaining("Your API page") } } });
    }
    expect(existsSync(w.path("vayro.json"))).toBe(false);
    // A file to copy tools from is not the project's config.
    expect((await w.vayro([...creating[0], "-f", "more.json"])).exit).toBe(0);
  });

  it("refuses to change the choice of tools, or to start again, while an approval is unfinished", async () => {
    await prepare();
    await w.draft();
    await w.vayro(["setup", "--tools", "get_api_rooms"]);
    await w.vayro(["deploy"]);
    const before = w.read("vayro.json");
    expect(await w.vayro(["setup", "--tools", "get_api_rooms_by_id"])).toMatchObject({ exit: 3, json: { error: { code: "approval_unfinished", message: expect.stringContaining("WDJB-MJHT") }, next: { action: "ask_person" } } });
    expect(w.read("vayro.json")).toBe(before);
    rmSync(w.path("vayro.json"));
    for (const args of creating) expect(await w.vayro(args)).toMatchObject({ exit: 3, json: { error: { code: "approval_unfinished" } } });
    expect(existsSync(w.path("vayro.json"))).toBe(false);
    await w.vayro(["logout"]);
    expect((await w.draft()).exit).toBe(0);
  });
});

describe("the approval", () => {
  const ask = async () => {
    await w.vayro(["init", "--sample"]);
    return w.vayro(["deploy"]);
  };

  it("tells a first request and one that is still waiting apart, and never says to poll", async () => {
    const first = await ask();
    expect(first).toMatchObject({ exit: 3, json: { state: "approval_pending", next: { message: expect.stringMatching(/^This is expected.*Do not poll/) } } });
    expect(first.json.warnings.join()).toContain("api.example.com is a placeholder address");
    const later = await w.vayro(["deploy", "--resume", "--timeout", "0"]);
    expect(later).toMatchObject({ exit: 3, json: { state: "approval_pending", data: { userCode: "WDJB-MJHT" }, next: { message: expect.stringMatching(/^The owner has not approved or denied this yet/) } } });
  });

  it("collects the result first when the time on the link has passed", async () => {
    await ask();
    const now = () => Date.now() + 11 * 60_000;
    for (const command of ["setup", "status"]) expect((await w.vayro([command], { now })).json).toMatchObject({ state: "approval_overdue", next: { resume: "vayro deploy --resume" } });
    w.fake.state.approved = true;
    expect(await w.vayro(["deploy", "--resume"], { now })).toMatchObject({ exit: 0, json: { state: "deployed" } });
  });

  it("asks whether an expired request was approved, and points at the live project before a second one is made", async () => {
    await ask();
    w.fake.replies["POST device/token"] = [w.fake.fail(400, "expired_token")];
    const { exit, json } = await w.vayro(["deploy", "--resume"]);
    expect([exit, json.state]).toEqual([4, "expired"]);
    expect(json.next).toMatchObject({ ask: expect.stringMatching(/^Did you approve this/), message: expect.stringContaining("deploy --project <project-id> --expected-revision <revision>"), resume: "vayro deploy" });
    expect((await w.vayro(["setup"])).json.warnings.join()).toContain("whether the server is already in the dashboard");
    expect((await w.vayro(["deploy"])).json.warnings.join()).toContain("whether the server is already in the dashboard");
    w.fake.state.approved = true;
    expect((await w.vayro(["deploy", "--resume"])).exit).toBe(0);
    expect((await w.vayro(["setup"])).json.warnings).toEqual([]);
  });

  it("sends someone who lost the folder to the dashboard, not to another deploy", async () => {
    const { exit, json } = await w.vayro(["deploy", "--resume"]);
    expect([exit, json.error!.code]).toEqual([2, "nothing_to_resume"]);
    expect(json.next).toMatchObject({ action: "ask_person", url: `${w.fake.origin}/dashboard`, resume: "vayro setup", message: expect.stringMatching(/another folder, run this there[\s\S]*second server[\s\S]*--project <project-id>/) });
  });
});

describe("several tools that are on", () => {
  it("asks for one before a first release, unless the person named them all", async () => {
    w.app();
    await w.draft();
    w.edit((config) => { for (const tool of config.tools) { tool.enabled = tool.effect === "read"; tool.description = DESCRIPTION; } });
    expect((await w.vayro(["setup"])).json).toMatchObject({ state: "tools_not_chosen", next: { action: "ask_person", ask: expect.stringMatching(/^Which one read should an assistant have first/), resume: "vayro preview" } });
    expect((await w.vayro(["preview"])).json.next!.resume).toBe("vayro preview");
    await w.vayro(["setup", "--tools", "get_api_rooms,get_api_rooms_by_id"]);
    expect((await w.vayro(["preview"])).json.next).toMatchObject({ ask: expect.stringMatching(/^Publish /), resume: "vayro deploy" });
  });

  it("says in the publish question that a tool can change data", async () => {
    w.app();
    await w.draft();
    w.edit((config) => { for (const tool of config.tools) tool.description = DESCRIPTION; });
    expect((await w.vayro(["setup", "--tools", "post_api_rooms"])).json.next!.ask).toContain("post_api_rooms can change data.");
  });
});

describe("setup --tools", () => {
  it("turns on exactly the named tools and keeps the rest of the file", async () => {
    w.app();
    await w.draft();
    const before = w.read("vayro.json").replace(/ {2}/g, "    ");
    w.write("vayro.json", before);
    chmodSync(w.path("vayro.json"), 0o640);
    await w.vayro(["setup", "--tools", "get_api_rooms"]);
    expect(enabled()).toEqual(["get_api_rooms"]);
    expect(w.read("vayro.json").split("\n").filter((line, i) => line !== before.split("\n")[i])).toEqual(['            "enabled": true']);
    expect(statSync(w.path("vayro.json")).mode & 0o777).toBe(0o640);
    const { json } = await w.vayro(["setup", "--tools", "get_api_rooms,post_api_rooms"]);
    expect(enabled().sort()).toEqual(["get_api_rooms", "post_api_rooms"]);
    expect(json.warnings.join()).toContain("post_api_rooms can change data");
  });

  it("names a tool someone turned on, and turns it off only when they say so", async () => {
    w.app();
    await w.draft();
    w.edit((config) => { config.tools.find((tool: any) => tool.name === "get_api_rooms").enabled = true; });
    const before = w.read("vayro.json");
    const { exit, json } = await w.vayro(["setup", "--tools", "post_api_rooms", "--json"]);
    expect([exit, json.state, json.error!.code]).toEqual([3, "confirmation_required", "confirmation_required"]);
    expect(json.error!.message).toContain("turn off get_api_rooms,");
    expect(json.next).toMatchObject({ action: "ask_person", ask: "Should get_api_rooms stay on?", resume: "vayro setup --tools post_api_rooms,get_api_rooms" });
    expect(await w.person(["setup", "--tools", "post_api_rooms"], [[/turns off get_api_rooms/, "n"]])).toMatchObject({ exit: 1, unused: [] });
    expect(await w.person(["setup", "--tools", "post_api_rooms"], [])).toMatchObject({ exit: 1 });
    expect(w.read("vayro.json")).toBe(before);
    expect(await w.person(["setup", "--tools", "post_api_rooms"], [[/turns off get_api_rooms/, "y"]])).toMatchObject({ exit: 0, unused: [] });
    expect(enabled()).toEqual(["post_api_rooms"]);
  });

  it("keeps the tools that were on when a new version of the document is imported", async () => {
    const init = () => w.vayro(["init", "--openapi", "openapi.json", "--force"]);
    w.write("openapi.json", openapi([{ url: "https://api.rooms.co" }]));
    await init();
    expect((await w.vayro(["setup", "--tools", "listRooms"])).exit).toBe(0);
    const again = await init();
    expect(enabled()).toEqual(["listRooms"]);
    expect(again.json.warnings.join()).toContain("stay on: listRooms");
    expect((await w.vayro(["setup", "--tools", "listPrices"])).json.error!.code).toBe("confirmation_required");
  });

  it("keeps the comments in a YAML file", async () => {
    w.write("vayro.yaml", "# ours\nversion: 1\nname: Rooms\nupstream: { baseUrl: 'https://api.rooms.co', auth: { mode: none } }\ntools:\n  # the only one\n  - { id: a, name: a, title: A, description: Lists every room., method: GET, path: /a, parameters: [], effect: read, enabled: false }\n");
    expect((await w.vayro(["setup", "--tools", "a", "-f", "vayro.yaml"])).json.next).toMatchObject({ resume: "vayro deploy --file vayro.yaml" });
    expect(w.read("vayro.yaml")).toMatch(/# ours[\s\S]*# the only one[\s\S]*enabled: true/);
  });

  it("changes nothing for an unknown tool, a live project or a linked file", async () => {
    w.app();
    await w.draft();
    const before = w.read("vayro.json");
    expect(await w.vayro(["setup", "--tools", "get_api_rooms,nope"])).toMatchObject({ exit: 2, json: { error: { code: "unknown_tool" }, next: { action: "ask_person" } } });
    expect(await w.vayro(["setup", "--tools", ","])).toMatchObject({ exit: 2, json: { error: { code: "unknown_tool" } } });
    expect(w.read("vayro.json")).toBe(before);
    symlinkSync(w.path("vayro.json"), w.path("linked.json"));
    expect(await w.vayro(["setup", "--tools", "get_api_rooms", "-f", "linked.json"])).toMatchObject({ exit: 2, json: { error: { code: "symlink_refused" } } });
    expect(w.read("vayro.json")).toBe(before);
    rmSync(w.path("vayro.json"));
    await w.deployed();
    expect(await w.vayro(["setup", "--tools", "list_upcoming_bookings"])).toMatchObject({ exit: 2, json: { error: { code: "already_deployed" } } });
  });
});

describe("guided setup", () => {
  const toAuth: [RegExp, string][] = [[/Use this/, "y"], [/Name for/, "Rooms"], [/Public address/, "https://api.rooms.co"]];

  it("goes from source code to a live server and how customers connect", async () => {
    w.app();
    const opened: string[] = [];
    const { exit, out, unused } = await w.person([], [
      [/Use this/, "y"], [/Enter for "project"/, ""], [/Public address/, "http://localhost:3000"], [/Public address/, "https://api.example.com"], [/Public address/, "https://api.rooms.co"],
      [/Type a number/, "1"], [/Numbers to turn on/, "2"], [/right for the people/, "y"],
      [/What does get_api_rooms \(GET \/api\/rooms\) return/, ""], [/What does get_api_rooms/, DESCRIPTION],
      [/Ask the owner to approve/, "y", () => { w.fake.state.approved = true; }],
    ], { openBrowser: (url) => { opened.push(url); } });
    expect(unused).toEqual([]);
    expect(exit).toBe(0);
    expect(enabled()).toEqual(["get_api_rooms"]);
    expect(JSON.parse(w.read("vayro.json"))).toMatchObject({ name: "project", upstream: { baseUrl: "https://api.rooms.co", auth: { mode: "none" } } });
    expect(opened).toEqual([`${w.fake.origin}/activate?code=WDJB-MJHT`]);
    expect(out).toMatch(/These CHANGE data[\s\S]*post_api_rooms[\s\S]*This is what will be published[\s\S]*Deployed\.[\s\S]*Connect a customer[\s\S]*\/projects\/proj_1\/connect/);
    expect(out).toMatch(/Next: vayro test\n/);
  });

  it("uses an OpenAPI file, with every tool off until one is picked", async () => {
    w.write("openapi.yaml", JSON.stringify(openapi([{ url: "https://api.rooms.co" }])));
    const { out } = await w.person(["setup"], [[/Use this/, "y"], [/Rooms API/, ""], [/Enter for https:\/\/api\.rooms\.co/, ""], [/Type a number/, "1"]]);
    expect(out).toMatch(/OpenAPI file with 3 operations[\s\S]*every tool off[\s\S]*Setup stopped/);
    expect(enabled()).toEqual([]);
  });

  it("warns about a shared account, and takes a header name but never a key", async () => {
    w.app();
    const { out } = await w.person(["setup"], [
      ...toAuth, [/Type a number/, "2"], [/right for everyone/, "n"], [/Type a number/, "2"], [/right for everyone/, "y"],
      [/Header the key/, "sk_live_a1b2c3d4e5f6"], [/Header the key/, "X-Api-Key"],
    ]);
    expect(out).toContain("everyone who connects will act as this one account");
    expect(out).toContain("looks like a key");
    expect(out).not.toContain("sk_live");
    expect(JSON.parse(w.read("vayro.json")).upstream.auth).toEqual({ mode: "static", header: "X-Api-Key", secretRef: "API_TOKEN" });
  });

  it("does not guess when the person is not sure whose data it is", async () => {
    w.app();
    expect(await w.person(["setup"], [...toAuth, [/Type a number/, "5"]])).toMatchObject({ exit: 1, out: expect.stringContaining("another customer's data") });
    expect(existsSync(w.path("vayro.json"))).toBe(false);
  });

  it("asks again before turning on a tool that changes data", async () => {
    w.app();
    await w.draft();
    await w.person(["setup"], [[/Numbers to turn on/, "1-3"], [/post_api_rooms can change data/, "n"], [/right for the people/, "y"]]);
    expect(enabled().sort()).toEqual(["get_api_rooms", "get_api_rooms_by_id"]);
  });

  it("turns nothing on when the wrong people would see the data", async () => {
    w.app();
    await w.draft("bearer");
    const { out } = await w.person(["setup"], [[/Numbers to turn on/, "1"], [/right for the people/, "n"]]);
    expect(out).toContain("Change upstream.auth");
    expect(enabled()).toEqual([]);
  });

  it("carries on from a config, a pending approval and a live release", async () => {
    w.app();
    await w.draft();
    await w.vayro(["setup", "--tools", "get_api_rooms"]);
    describeOn();
    const declined = await w.person(["setup"], [[/Keep this choice/, "y"], [/Ask the owner/, "n"]]);
    expect(declined).toMatchObject({ exit: 0, unused: [], out: expect.stringContaining("Ready to deploy") });
    expect(w.fake.calls).toEqual([]);

    await w.vayro(["deploy"]);
    const waiting = await w.person(["setup"], [[/Wait for the answer now/, "n"]]);
    expect(waiting).toMatchObject({ exit: 3, out: expect.stringContaining("WDJB-MJHT") });
    w.fake.state.approved = true;
    expect(await w.person(["setup"], [[/Wait for the answer now/, "y"]])).toMatchObject({ exit: 0, out: expect.stringContaining("Deployed.") });

    // The fake server reports a changed tool, so there is something to publish.
    expect(await w.person(["setup"], [[/Publish these changes/, "n"]])).toMatchObject({ exit: 0, unused: [], out: expect.stringContaining("Connect a customer") });
    expect(w.fake.state.revision).toBe(1);
    await w.person(["setup"], [[/Publish these changes/, "y"]]);
    expect(w.fake.state.revision).toBe(2);
  });

  it("asks for the dashboard project before a pass-through deploy", async () => {
    w.app();
    await w.draft();
    await w.vayro(["setup", "--tools", "get_api_rooms"]);
    describeOn();
    w.edit((config) => { config.upstream.auth = { mode: "passthrough", issuer: "https://auth.rooms.co" }; });
    const { exit, unused } = await w.person(["setup"], [
      [/Keep this choice/, "y"], [/Do you have the project ID/, "y"], [/Project ID/, "proj_1"], [/Revision number/, "0"],
      [/Ask the owner/, "y", () => { w.fake.state.approved = true; }],
    ]);
    expect([exit, unused]).toEqual([0, []]);
    expect(w.fake.calls[0].body).toMatchObject({ projectId: "proj_1", expectedRevision: 0 });
  });
});

describe("deploy --project with every tool off", () => {
  const adopt = async () => {
    await w.deployed();
    rmSync(w.path(".vayro"), { recursive: true });
    w.edit((config) => { for (const tool of config.tools) tool.enabled = false; });
  };
  const deploy = () => w.vayro(["deploy", "--project", "proj_1", "--expected-revision", "1"]);

  it("is refused without a grant, before any request", async () => {
    await adopt();
    rmSync(`${w.home}/.config`, { recursive: true });
    expect(await deploy()).toMatchObject({ exit: 2, json: { error: { code: "no_tools_enabled" } } });
    expect(w.fake.calls).toEqual([]);
  });

  it("is refused with a grant when the project has no live release", async () => {
    await adopt();
    w.fake.replies["GET projects/proj_1/deployments/latest"] = [w.fake.fail(404, "not_found")];
    expect(await deploy()).toMatchObject({ exit: 2, json: { error: { code: "no_tools_enabled" } } });
    expect(w.fake.calls.map(({ method }) => method)).toEqual(["GET"]);
  });

  it("is allowed with a grant when the project is live", async () => {
    await adopt();
    expect(await deploy()).toMatchObject({ exit: 0, json: { state: "deployed", revision: 2 } });
  });
});

describe("after a deploy", () => {
  it("says how a customer connects and how to verify it", async () => {
    await w.vayro(["init", "--sample"]);
    await w.vayro(["deploy"]);
    w.fake.state.approved = true;
    const { json } = await w.vayro(["deploy", "--resume"]);
    expect(json.data.connect).toMatchObject({
      endpoint: "https://mcp.vayro.ai/mcp/proj_1", clientsPage: `${w.fake.origin}/projects/proj_1/connect`, verify: expect.stringContaining("sign in as a real user"),
      question: "Use the Bookings server to do this: List upcoming bookings. Show me what came back.",
    });
    expect(json.next).toMatchObject({ action: "run_command", resume: "vayro test" });
    const discovery = (await w.vayro(["test"])).json;
    expect(discovery).toMatchObject({ state: "discovery_passed", next: { action: "ask_person", ask: expect.stringContaining("May I make one real read"), resume: "vayro test --tool list_upcoming_bookings" } });
    expect(w.fake.calls.at(-1)!.body).toEqual({});
    expect((await w.vayro(["test", "--tool", "list_upcoming_bookings"])).json).toMatchObject({ state: "checks_passed", next: { action: "connect_client", url: json.data.connect.clientsPage } });
    expect((await w.vayro(["status"])).json).toMatchObject({ state: "deployed", next: { action: "connect_client" } });
  });

  it.each([
    [{ mode: "passthrough", issuer: "https://auth.rooms.co" }], [{ mode: "userKey", header: "X-Api-Key" }],
  ])("does not let test imply that a server with %j was read", async (auth) => {
    await w.deployed();
    w.edit((config) => { config.upstream.auth = auth; });
    const plain = (await w.vayro(["test"])).json;
    expect(plain).toMatchObject({ state: "discovery_passed", next: { action: "connect_client" } });
    expect(plain.warnings[0]).toContain("needs a signed-in person");
    w.fake.replies["POST projects/proj_1/checks"] = [{ body: { checks: [
      { name: "discovery", status: "passed" }, { name: "upstreamRead", status: "not_run", message: "This tool needs a signed-in user" }, { name: "client", status: "not_run" },
    ] } }];
    expect(await w.vayro(["test", "--tool", "list_upcoming_bookings"])).toMatchObject({
      exit: 1, json: { ok: false, state: "checks_failed", error: { code: "needs_signed_in_client", message: expect.stringContaining("not a pass") }, next: { action: "connect_client" } },
    });
  });
});

describe("next", () => {
  it("does not call it safe to repeat a command the person stopped", async () => {
    await w.deployed();
    const { exit, json } = await w.vayro(["status"], { signal: AbortSignal.abort() });
    expect([exit, json.error!.code, json.next!.action, json.next!.resume]).toEqual([1, "cancelled", "ask_person", "vayro status"]);
    expect(json.next!.message).toContain("new approval");
    expect(JSON.stringify(json)).not.toMatch(/is safe/);
  });

  it("is never missing where there is a step to take, and always says why", async () => {
    w.app();
    const seen: [string, unknown][] = [];
    const go = async (args: string[], file?: () => void) => {
      file?.();
      const { json } = await w.vayro(args);
      seen.push([`${args.join(" ")}: ${json.error?.code ?? json.state}`, json.next]);
    };
    for (const args of [["nope"], ["preview"], ["doctor"], ["status"], ["test"], ["releases"], ["activity"], ["rollback", "1"], ["deploy"], ["deploy", "--resume"], ["discover", "--draft"], ["discover", "--app", "x"], ["import-docs"], ["init", "--openapi", "missing.json"]]) await go(args);
    await go(["preview"], () => w.write("vayro.json", "{"));
    await go(["doctor"]);
    await go(["discover"]);
    rmSync(w.path("vayro.json"));
    await w.deployed();
    for (const args of [["preview"], ["doctor"], ["status"], ["test"], ["deploy", "--dry-run"], ["deploy"], ["rollback", "1"], ["setup"], ["init", "--sample"]]) await go(args);
    w.fake.replies["GET projects/proj_1/deployments/latest"] = [{ status: 503 }, { drop: true }, w.fake.fail(409, "project_limit")];
    for (let i = 0; i < 3; i++) await go(["status"]);
    for (const [what, next] of seen) expect([what, next]).toEqual([what, expect.objectContaining({ action: expect.any(String), message: expect.stringMatching(/\S/) })]);
    expect(JSON.stringify(seen)).not.toMatch(/—|undefined/);
  });
});

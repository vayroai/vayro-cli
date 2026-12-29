import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compileConfig } from "../../core/src/compile";
import { importOpenApi } from "../../core/src/importers/openapi";
import { validateConfig } from "../../core/src/validate";
import { run } from "../src/run";
import type { Io } from "../src/types";

const fixtures = join(import.meta.dirname, "../../core/fixtures");
const type = (name: string, fields: object[] | null, kind = "OBJECT") => ({ kind, name, fields, interfaces: [], possibleTypes: null, enumValues: null, inputFields: null });
const INTROSPECTION = { data: { __schema: {
  queryType: { name: "Query" }, mutationType: null, subscriptionType: null, directives: [],
  types: [
    type("Query", [{ name: "version", args: [], type: { kind: "SCALAR", name: "String", ofType: null }, isDeprecated: false }]),
    type("String", null, "SCALAR"), type("Boolean", null, "SCALAR"),
  ],
} } };

let cwd: string;
const path = (name: string) => join(cwd, name);
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "vayro-graphql-")));
  copyFileSync(join(fixtures, "bookings.graphql"), path("schema.graphql"));
  copyFileSync(join(fixtures, "bookings-queries.graphql"), path("queries.graphql"));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

async function vayro(args: string[], overrides: Partial<Io> = {}) {
  let out = "", err = "";
  const exit = await run(args, {
    core: { validateConfig, compileConfig, importOpenApi }, version: "0.0.0", cwd, home: cwd, dist: cwd, env: {},
    stdinTTY: false, stdoutTTY: false, stdout: (text) => { out += text; }, stderr: (text) => { err += text; },
    fetch: async () => { throw new Error("network used"); }, now: Date.now, sleep: async () => {},
    openBrowser: () => { throw new Error("browser opened"); }, ask: async () => { throw new Error("prompted"); }, ...overrides,
  });
  expect(err).toBe("");
  let json: any = null;
  try { json = JSON.parse(out); } catch { /* text output */ }
  return { exit, out, json };
}
/** A person at a terminal. `reply` sees each question. */
async function person(args: string[], reply: (question: string) => string | null) {
  const questions: string[] = [];
  const result = await vayro(args, {
    stdinTTY: true, stdoutTTY: true,
    ask: async (question) => {
      questions.push(question);
      if (questions.length > 100) throw new Error("endless questions");
      return reply(question);
    },
  });
  return { ...result, questions };
}
const WHERE = ["--endpoint", "https://api.example.com/graphql", "--auth", "bearer"];
const PREVIEW = ["import-graphql", "schema.graphql", ...WHERE];
const MINE = [...PREVIEW, "--queries", "queries.graphql"];
const CREATE = [...MINE, "--create"];
const choose = (numbers: string) => (question: string) => (question.startsWith("Numbers") ? numbers : "y");
const saved = () => JSON.parse(readFileSync(path("vayro.json"), "utf8"));

describe("preview", () => {
  it("offers one query per field from the schema alone, and never a mutation", async () => {
    const { exit, out, json } = await vayro(PREVIEW);
    expect(exit, out).toBe(0);
    expect(json).toMatchObject({
      state: "graphql_previewed",
      data: {
        endpoint: "https://api.example.com/graphql", upstream: "https://api.example.com",
        bindings: [{ secretRef: "API_TOKEN", header: "Authorization" }],
        tools: [
          { name: "me", request: "POST /graphql", effect: "read", enabled: false, parameters: [], graphql: { operationName: "Me" } },
          { name: "booking", enabled: false, parameters: [{ name: "id", in: "variable", required: true }] },
        ],
        confirm: { me: [expect.any(String)], booking: [expect.any(String)] },
      },
      next: { action: "human_review", resume: "vayro import-graphql schema.graphql --endpoint=https://api.example.com/graphql --auth=bearer --create" },
    });
    expect(json.data).not.toHaveProperty("digest");
    expect(out).not.toMatch(/cancelBooking|mutation/i);
    expect(json.warnings[0]).toContain("2 of 2 queries have a placeholder description");
    expect(existsSync(path("vayro.json"))).toBe(false);
  });

  it("shows queries from a file, and says why others were left out", async () => {
    const text = readFileSync(path("queries.graphql"), "utf8");
    writeFileSync(path("queries.graphql"), `# Bookings of the signed-in customer.\n${text}\nmutation Cancel { cancelBooking(id: "1") { id } }\n{ me { id } }\n`);
    const { exit, out } = await vayro(MINE, { stdoutTTY: true });
    expect(exit, out).toBe(0);
    expect(out).toContain("off  my_bookings(count?, status?)  read  POST /graphql");
    expect(out).toContain("query MyBookings($count: Int! = 20, $status: Status) { me {");
    expect(out).toMatch(/Skipped: queries\.graphql:14: .*\n/);
    expect(out).toMatch(/Skipped: queries\.graphql:15: .*\n/);
    expect(out).toContain("1 of 2 queries have a placeholder");
    expect(out).toContain("Next: vayro import-graphql schema.graphql");
  });

  it("reads saved introspection, and maps custom scalars", async () => {
    writeFileSync(path("schema.json"), JSON.stringify(INTROSPECTION));
    expect((await vayro(["import-graphql", "schema.json", ...WHERE])).json.data.tools).toMatchObject([{ name: "version" }]);

    writeFileSync(path("schema.graphql"), "scalar Date\ntype Query { on(day: Date!): Int }");
    expect((await vayro(PREVIEW)).json.error).toMatchObject({ code: "graphql_not_imported", message: expect.stringContaining("Query.on: The custom scalar Date") });
    const { json } = await vayro([...PREVIEW, "--scalar", "Date=string"]);
    expect(json.data.tools).toMatchObject([{ name: "on", parameters: [{ name: "day", required: true }] }]);
    expect(json.next.resume).toContain("--scalar=Date=string --create");
  });

  it.each([
    ["no schema file", ["import-graphql", ...WHERE], "usage"],
    ["two schema files", [...PREVIEW, "queries.graphql"], "usage"],
    ["a live address as the schema", ["import-graphql", "https://api.example.com/graphql", ...WHERE], "usage"],
    ["another file type", ["import-graphql", ".env", ...WHERE], "usage"],
    ["no address", ["import-graphql", "schema.graphql", "--auth", "none"], "usage"],
    ["no credential choice", PREVIEW.slice(0, 4), "usage"],
    ["a credential as the choice", [...PREVIEW.slice(0, 4), "--auth", "sk_live_abcdefghijklmnop1234"], "usage"],
    ["a scalar without a type", [...PREVIEW, "--scalar", "Date"], "usage"],
    ["a private address", ["import-graphql", "schema.graphql", "--endpoint", "https://10.0.0.1/graphql", "--auth", "none"], "graphql_not_imported"],
    ["a plain HTTP address", ["import-graphql", "schema.graphql", "--endpoint", "http://api.example.com/graphql", "--auth", "none"], "graphql_not_imported"],
    ["an address with a query string", ["import-graphql", "schema.graphql", "--endpoint", "https://api.example.com/graphql?key=1", "--auth", "none"], "graphql_not_imported"],
    ["queries that are not in the schema", [...PREVIEW, "--queries", "schema.graphql"], "graphql_not_imported"],
  ])("refuses %s", async (_what, args, code) => {
    const { exit, out, json } = await vayro(args);
    expect(exit).toBe(2);
    expect(json.error.code).toBe(code);
    expect(out).not.toContain("sk_live");
  });

  it("refuses linked files", async () => {
    symlinkSync(path("schema.graphql"), path("link.graphql"));
    symlinkSync(path("queries.graphql"), path("linked.gql"));
    for (const args of [["import-graphql", "link.graphql", ...WHERE], [...PREVIEW, "--queries", "linked.gql"]]) {
      expect((await vayro(args)).json.error.code).toBe("symlink_refused");
    }
  });
});

describe("create", () => {
  it.each([
    ["no terminal", CREATE, {}],
    ["piped answers", CREATE, { stdoutTTY: true }],
    ["captured output", CREATE, { stdinTTY: true }],
    ["--json", [...CREATE, "--json"], { stdinTTY: true, stdoutTTY: true }],
  ])("needs a person: %s", async (_, args, io) => {
    // `ask` throws, so this also proves that no question was put.
    const result = await vayro(args, { ...io, env: { CI: "1", VAYRO_TOKEN: "vmg_test-token-0123456789" } });
    expect(result.exit).toBe(3);
    if (result.json) expect(result.json).toMatchObject({ ok: false, state: "review_required", error: { code: "human_review_required" }, next: { action: "human_review" } });
    expect(existsSync(path("vayro.json"))).toBe(false);
  });

  it.each(["--yes", "--confirm", "--approve", "--force", "--enable", "--review"])("has no %s option", async (option) => {
    expect(await vayro([...CREATE, option])).toMatchObject({ exit: 2, json: { error: { code: "usage" } } });
  });

  it("creates only the chosen queries, all off, after showing each one in full", async () => {
    const result = await person(CREATE, choose("2"));
    expect(result.exit, result.out).toBe(0);
    // Address, credential, numbers, one review item, final confirmation.
    expect(result.questions).toHaveLength(5);
    expect(result.out).toContain("  query FindBooking($id: ID!) {\n    booking(id: $id) {");
    expect(result.out).toContain('  id, required, {"type":"string","maxLength":1000}');

    const config = saved();
    expect(validateConfig(config)).toMatchObject({ ok: true });
    expect(config).toMatchObject({
      upstream: { baseUrl: "https://api.example.com", auth: { mode: "static", secretRef: "API_TOKEN" } },
      tools: [{ id: "graphql.FindBooking", method: "POST", path: "/graphql", effect: "read", enabled: false }],
    });
    expect(config.tools).toHaveLength(1);
    expect((await vayro(["preview"])).json.data.tools).toMatchObject([{ name: "find_booking", enabled: false }]);
  });

  it("writes tools that can be turned on, but not edited", async () => {
    await person(CREATE, choose("1-2"));
    const config = saved();
    config.tools[0].enabled = true;
    expect(validateConfig(config).ok).toBe(true);
    config.tools[0].graphql.query = config.tools[0].graphql.query.replace("    name\n", "");
    writeFileSync(path("vayro.json"), JSON.stringify(config));
    expect((await vayro(["preview"])).json.error).toMatchObject({ code: "invalid_config", message: expect.stringContaining("Import and review it again") });
  });

  it("leaves out a query when one of its review items is rejected", async () => {
    let items = 0;
    const result = await person(CREATE, (question) => (question.includes("accept this") && ++items === 1 ? "n" : choose("1-2")(question)));
    expect(result.out).toContain("Left out.");
    expect(saved().tools).toMatchObject([{ name: "find_booking" }]);
  });

  it.each([
    ["the address is rejected", () => "n"],
    ["the prompt is closed", () => null],
    ["no query is accepted", (question: string) => (question.includes("accept this") ? "n" : choose("1")(question))],
    ["the last question is declined", (question: string) => (question.startsWith("Create") ? "n" : choose("1")(question))],
  ])("writes nothing when %s", async (_, reply) => {
    const result = await person(CREATE, reply);
    expect(result.exit).toBe(1);
    expect(result.out).toContain("(cancelled)");
    expect(existsSync(path("vayro.json"))).toBe(false);
  });

  it("never replaces a file or link", async () => {
    writeFileSync(path("vayro.json"), "mine");
    expect((await vayro(CREATE)).json.error.code).toBe("file_exists");
    symlinkSync(path("elsewhere.json"), path("link.json"));
    expect((await vayro([...CREATE, "-f", "link.json"])).json.error.code).toBe("file_exists");
    expect(lstatSync(path("link.json")).isSymbolicLink()).toBe(true);
    expect(readFileSync(path("vayro.json"), "utf8")).toBe("mine");
  });
});

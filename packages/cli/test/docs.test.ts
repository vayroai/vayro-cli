import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compileConfig } from "../../core/src/compile";
import { importOpenApi } from "../../core/src/importers/openapi";
import { validateConfig } from "../../core/src/validate";
import { run } from "../src/run";
import type { Io } from "../src/types";

const SECRET = "sk_live_abcdefghijklmnop1234";
const GUIDE = `# Rooms API

Base URL: https://api.example.com/v1

Send \`Authorization: Bearer ${SECRET}\` with every request.

## List rooms

\`GET /rooms\`

Quokka sentence describing rooms.

| Name | In | Type | Required |
|---|---|---|---|
| floor | query | integer | No |

## Delete a room

\`DELETE /rooms/{room_id}\`

HEAD /rooms
`;
const EXTRACTION = {
  version: 1,
  baseUrl: { value: "https://api.example.com/v1", evidence: [{ source: "guide.md", quote: "Base URL: https://api.example.com/v1" }] },
  operations: [{
    method: "GET", path: "/rooms", description: `Use ${SECRET}`, evidence: [{ source: "guide.md", quote: "`GET /rooms`" }],
    parameters: [{ name: "floor", in: "query", required: false, schema: { type: "integer" }, evidence: [{ source: "guide.md", quote: "nowhere floor" }] }],
  }],
};

let cwd: string;
const path = (name: string) => join(cwd, name);
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "vayro-docs-")));
  writeFileSync(path("guide.md"), GUIDE);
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
  expect(out + err).not.toContain(SECRET);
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
const CREATE = ["import-docs", "guide.md", "--create"];
const choose = (numbers: string) => (question: string) => (question.startsWith("Numbers") ? numbers : "y");
const saved = () => JSON.parse(readFileSync(path("vayro.json"), "utf8"));

describe("preview", () => {
  it("reports evidence, skipped items and warnings without quoting the docs", async () => {
    const { exit, out, json } = await vayro(["import-docs", "guide.md"]);
    expect(exit).toBe(0);
    expect(json).toMatchObject({
      state: "docs_previewed", next: { action: "human_review", url: "https://app.vayro.ai/projects/new", resume: "vayro import-docs guide.md --create" },
      data: { documents: ["guide.md"], upstream: "https://api.example.com/v1", tools: [{ request: "GET /rooms", enabled: false }, { request: "DELETE /rooms/{room_id}", enabled: false }] },
    });
    expect(json.data.fields).toContainEqual(expect.objectContaining({ path: "upstream.baseUrl", review: true, evidence: [{ source: "guide.md", startLine: 3, endLine: 3 }] }));
    expect(json.data.skipped).toMatchObject([{ path: "guide.md:21" }]);
    expect(out).not.toContain("Quokka");
    expect(existsSync(path("vayro.json"))).toBe(false);
    const text = (await vayro(["import-docs", "guide.md"], { stdoutTTY: true })).out;
    expect(text).toContain("upstream.baseUrl: Stated in the docs (guide.md:3)");
    expect(text).toContain("Skipped: guide.md:21");
  });

  it("checks a local agent's extraction", async () => {
    writeFileSync(path("found.json"), JSON.stringify(EXTRACTION));
    const { json } = await vayro(["import-docs", "guide.md", "--extraction", "found.json"]);
    expect(json.data.fields).toContainEqual(expect.objectContaining({ path: "tools[0].path", origin: "agent", review: true, evidence: [{ source: "guide.md", startLine: 9, endLine: 9 }] }));
    expect(json.data.fields).toContainEqual(expect.objectContaining({ path: "tools[0].parameters[0]", evidence: [], note: expect.stringContaining("not in the documents") }));
    writeFileSync(path("found.json"), JSON.stringify({ ...EXTRACTION, operations: [{ ...EXTRACTION.operations[0], enabled: true }] }));
    expect((await vayro(["import-docs", "guide.md", "--extraction", "found.json"])).json.error.code).toBe("docs_not_imported");
    writeFileSync(path("found.json"), `{"${SECRET}`);
    expect((await vayro(["import-docs", "guide.md", "--extraction", "found.json"])).json.error.code).toBe("invalid_input");
  });

  it("flags an address and credential given as options", async () => {
    const { json } = await vayro(["import-docs", "guide.md", "--base-url", "https://other.example.com", "--auth", "none"]);
    for (const name of ["upstream.baseUrl", "upstream.auth"]) {
      expect(json.data.fields).toContainEqual(expect.objectContaining({ path: name, origin: "caller", review: true }));
    }
    expect(json.next.resume).toBe("vayro import-docs guide.md --base-url=https://other.example.com --auth=none --create");
  });

  it("asks for a missing base URL", async () => {
    writeFileSync(path("guide.md"), "GET /rooms\n");
    expect((await vayro(["import-docs", "guide.md"])).json.error).toMatchObject({ code: "docs_not_imported", message: expect.stringContaining("--base-url") });
  });
});

describe("input files", () => {
  it("refuses links, including a linked folder", async () => {
    mkdirSync(path("real"));
    writeFileSync(path("real/a.md"), GUIDE);
    symlinkSync(path("real/a.md"), path("a.md"));
    symlinkSync(path("real"), path("linked"));
    symlinkSync(path("gone.md"), path("dangling.md"));
    writeFileSync(path("found.json"), JSON.stringify(EXTRACTION));
    symlinkSync(path("found.json"), path("link.json"));
    for (const args of [["a.md"], ["linked/a.md"], ["dangling.md"], ["guide.md", "--extraction", "link.json"]]) {
      expect(await vayro(["import-docs", ...args]), args.join(" ")).toMatchObject({ exit: 2, json: { error: { code: "symlink_refused" } } });
    }
    expect((await vayro(["import-docs", "real/a.md"])).json.data.documents).toEqual(["real/a.md"]);
  });

  it("refuses URLs, other file types, binary data and missing files", async () => {
    writeFileSync(path(".env"), `KEY=${SECRET}`);
    writeFileSync(path("binary.txt"), Buffer.from([0x47, 0xff, 0xfe]));
    const code = async (...args: string[]) => (await vayro(["import-docs", ...args])).json.error.code;
    expect(await code()).toBe("usage");
    expect(await code("https://example.com/guide.md")).toBe("usage");
    expect(await code(".env")).toBe("usage");
    expect(await code("binary.txt")).toBe("invalid_input");
    expect(await code("missing.md")).toBe("file_not_found");
    expect(await code("guide.md", "--auth", SECRET)).toBe("usage");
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
    if (result.json) expect(result.json).toMatchObject({ ok: false, state: "review_required", error: { code: "human_review_required" }, next: { url: "https://app.vayro.ai/projects/new" } });
    expect(existsSync(path("vayro.json"))).toBe(false);
  });

  it.each(["--yes", "--confirm", "--confirmed", "--approve", "--force", "--tools", "--review"])("has no %s option", async (option) => {
    expect(await vayro([...CREATE, option])).toMatchObject({ exit: 2, json: { error: { code: "usage" } } });
  });

  it("creates only the chosen operations, all off, after each flagged field is confirmed", async () => {
    const result = await person(CREATE, choose("2"));
    expect(result.exit, result.out).toBe(0);
    expect(saved()).toMatchObject({ upstream: { baseUrl: "https://api.example.com/v1" }, tools: [{ method: "DELETE", enabled: false }] });
    expect(saved().tools).toHaveLength(1);
    // Address, credential, numbers, effect, final confirmation.
    expect(result.questions).toHaveLength(5);
    expect((await vayro(["preview"])).exit).toBe(0);
  });

  it("shows the reviewer descriptions and removes terminal control characters", async () => {
    writeFileSync(path("guide.md"), GUIDE.replace("Quokka", "Quokka\u001b[2J\u202e"));
    const { out } = await person(CREATE, choose("1"));
    expect(out).toContain("Quokka");
    expect(out).not.toMatch(/[\u001b\u202e]/);
    expect(saved().tools).toMatchObject([{ method: "GET", enabled: false }]);
  });

  it("asks again until the selection is explicit", async () => {
    const answers = ["", "all", "0", "3", "2-1", "1,", "1-2"];
    const result = await person(CREATE, (question) => (question.startsWith("Numbers") ? answers.shift()! : "yes"));
    expect(result.exit).toBe(0);
    expect(answers).toEqual([]);
    expect(saved().tools).toHaveLength(2);
  });

  it("leaves out an operation when one of its fields is rejected", async () => {
    let chosen = false;
    const result = await person(CREATE, (question) => {
      if (question.startsWith("Numbers")) { chosen = true; return "1-2"; }
      return chosen && question.includes("correct") ? "n" : "y";
    });
    expect(result.exit).toBe(0);
    expect(saved().tools).toMatchObject([{ method: "GET" }]);
  });

  it.each([
    ["the address is rejected", () => "n"],
    ["the prompt is closed", () => null],
    ["the last question is declined", (question: string) => (question.startsWith("Numbers") ? "1" : question.startsWith("Create") ? "n" : "y")],
  ])("writes nothing when %s", async (_, reply) => {
    const result = await person(CREATE, reply);
    expect(result.exit).toBe(1);
    expect(result.out).toContain("(cancelled)");
    expect(existsSync(path("vayro.json"))).toBe(false);
  });

  it("never replaces a file or link, even one that appears during the review", async () => {
    writeFileSync(path("vayro.json"), "mine");
    expect((await vayro(CREATE)).json.error.code).toBe("file_exists");
    symlinkSync(path("elsewhere.json"), path("link.json"));
    expect((await vayro([...CREATE, "-f", "link.json"])).json.error.code).toBe("file_exists");
    const raced = await person([...CREATE, "-f", "late.json"], (question) => {
      if (question.startsWith("Create")) symlinkSync(path("elsewhere.json"), path("late.json"));
      return choose("1")(question);
    });
    expect(raced.out).toContain("(file_exists)");
    expect(lstatSync(path("late.json")).isSymbolicLink()).toBe(true);
    expect(existsSync(path("elsewhere.json"))).toBe(false);
    expect(readFileSync(path("vayro.json"), "utf8")).toBe("mine");
  });
});

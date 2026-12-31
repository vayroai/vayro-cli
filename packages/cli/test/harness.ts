import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compileConfig } from "../../core/src/compile";
import { importOpenApi } from "../../core/src/importers/openapi";
import { validateConfig } from "../../core/src/validate";
import { run } from "../src/run";
import type { Io, Output } from "../src/types";
import { startFake, type Fake } from "./fakeServer";

export type Result = { exit: number; out: string; json: Output & { data: any } };

/** A project folder, a private home and a CLI that talks to the fake server only. */
export async function workspace() {
  const fake: Fake = await startFake();
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vayro-flow-")));
  const cwd = join(base, "project"), home = join(base, "home"), dist = join(base, "install/node_modules/vayro-cli/dist");
  for (const dir of [cwd, home, dist]) mkdirSync(dir, { recursive: true });
  const path = (name: string) => join(cwd, name);

  async function vayro(args: string[], overrides: Partial<Io> = {}): Promise<Result> {
    let out = "";
    const exit = await run(args, {
      core: { validateConfig, compileConfig, importOpenApi }, version: "0.0.0", cwd, home, dist,
      env: { VAYRO_API_ORIGIN: fake.origin }, stdinTTY: false, stdoutTTY: false,
      stdout: (text) => { out += text; }, stderr: () => {}, fetch, now: Date.now, sleep: async () => {},
      openBrowser: () => { throw new Error("browser opened"); }, ask: async () => { throw new Error("prompted"); }, ...overrides,
    });
    let json: any = null;
    try { json = JSON.parse(out); } catch { /* text output */ }
    return { exit, out, json };
  }

  /**
   * Runs as a person at a terminal. Each answer is matched to its question, so a question that is new,
   * missing or out of order fails the test. Running out of answers closes the prompt, as Ctrl+C does.
   */
  async function person(args: string[], answers: [RegExp, string, (() => void)?][], overrides: Partial<Io> = {}) {
    const left = [...answers];
    const result = await vayro(args, {
      stdinTTY: true, stdoutTTY: true, openBrowser: () => {},
      ask: async (question) => {
        const [expected, answer, before] = left.shift() ?? [];
        if (!expected) return null;
        if (!expected.test(question)) throw new Error(`Expected ${expected}, but was asked: ${question}`);
        before?.();
        return answer!;
      },
      ...overrides,
    });
    return { ...result, unused: left.map(([question]) => String(question)) };
  }

  const write = (name: string, value: unknown) => {
    mkdirSync(dirname(path(name)), { recursive: true });
    writeFileSync(path(name), typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
  };
  const read = (name: string) => readFileSync(path(name), "utf8");
  const edit = (change: (config: any) => void, name = "vayro.json") => {
    const config = JSON.parse(read(name));
    change(config);
    write(name, config);
  };
  /** An app with a described read, an undescribed read and a write. */
  const app = () => {
    write("package.json", { dependencies: { next: "16.0.0", react: "19.0.0" } });
    write("app/api/rooms/route.ts", "export async function GET() { return Response.json([]); }\nexport async function POST() { return Response.json({}); }\n");
    write("app/api/rooms/[id]/route.ts", "export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) { const { id } = await params; return Response.json({ id }); }\n");
  };
  const draft = (auth = "none") => vayro(["discover", "--draft", "--name", "Rooms", "--base-url", "https://api.rooms.co", "--auth", auth]);
  const deployed = async () => {
    await vayro(["init", "--sample"]);
    await vayro(["deploy"]);
    fake.state.approved = true;
    await vayro(["deploy", "--resume"]);
    fake.calls.length = 0;
  };
  const close = async () => {
    await fake.close();
    rmSync(base, { recursive: true, force: true });
  };
  return { fake, base, cwd, home, dist, path, vayro, person, write, read, edit, app, draft, deployed, close };
}
export type Workspace = Awaited<ReturnType<typeof workspace>>;

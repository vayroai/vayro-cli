import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { compileConfig } from "../../core/src/compile";
import { importOpenApi } from "../../core/src/importers/openapi";
import { validateConfig } from "../../core/src/validate";
import { run } from "./run";

declare const __VAYRO_VERSION__: string;

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

/** No shell is involved, and the URL has been checked against the API origin. */
function openBrowser(url: string): void {
  const [file, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : ["xdg-open", [url]];
  execFile(file as string, args as string[], () => {}).unref();
}

/** Ctrl+C, Ctrl+D and a termination signal all close the prompt, which counts as no answer. */
function ask(question: string): Promise<string | null> {
  return new Promise((done) => {
    if (controller.signal.aborted) return done(null);
    const prompt = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
    const close = () => prompt.close();
    controller.signal.addEventListener("abort", close, { once: true });
    prompt.once("SIGINT", close);
    prompt.once("close", () => {
      controller.signal.removeEventListener("abort", close);
      done(null);
    });
    prompt.question(question, (answer) => {
      done(answer);
      prompt.close();
    });
  });
}

process.exitCode = await run(process.argv.slice(2), {
  core: { validateConfig, compileConfig, importOpenApi },
  version: __VAYRO_VERSION__,
  cwd: process.cwd(),
  home: homedir(),
  dist: dirname(fileURLToPath(import.meta.url)),
  env: process.env,
  stdinTTY: process.stdin.isTTY === true,
  stdoutTTY: process.stdout.isTTY === true,
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  fetch,
  now: Date.now,
  sleep: (ms, signal) => delay(ms, undefined, { signal }).catch(() => undefined),
  openBrowser,
  ask,
  signal: controller.signal,
});

import { execFile } from "node:child_process";
import type { Output } from "../../cli/src/types";

export type RunCli = (command: string[], signal: AbortSignal) => Promise<Output>;
export class CliUnavailable extends Error {}

/**
 * Only what the CLI needs. VAYRO_TOKEN is left out on purpose: this server uses the
 * access the owner approved on this machine, so no token belongs in an MCP client's config.
 */
const ENVIRONMENT = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "TMPDIR", "NODE_EXTRA_CA_CERTS", "VAYRO_API_ORIGIN"];

export function cliEnvironment(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(ENVIRONMENT.flatMap((name) => (env[name] ? [[name, env[name]]] : [])));
}

type Options = { script: string; directory: string; file: string; env: Record<string, string | undefined>; timeoutMs?: number };

/** Runs the bundled CLI with no shell and no terminal, so it can never prompt or open a browser. */
export function cliRunner({ script, directory, file, env, timeoutMs = 90_000 }: Options): RunCli {
  return (command, signal) => new Promise((done, fail) => {
    const child = execFile(process.execPath, [script, ...command, `--file=${file}`, "--json"], {
      cwd: directory, env: cliEnvironment(env) as NodeJS.ProcessEnv, signal, timeout: timeoutMs, killSignal: "SIGKILL",
      maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    }, (_error, stdout) => {
      // A non-zero exit still prints a result. Anything else, including stderr, is not repeated to the model.
      let result: Partial<Output> | null = null;
      try {
        result = JSON.parse(stdout) as Partial<Output> | null;
      } catch { /* reported below */ }
      if (result?.schema === "vayro.cli/1" && result.command === command[0]) done(result as Output);
      else fail(new CliUnavailable("The Vayro CLI stopped or timed out without a result."));
    });
    child.stdin?.on("error", () => {}).end();
  });
}

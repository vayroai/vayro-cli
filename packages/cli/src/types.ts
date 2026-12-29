import type { CliResult } from "../../core/src/protocol";
import type { Compiled, Config, Validation } from "../../core/src/types";

export type Core = {
  validateConfig(input: unknown): Validation;
  compileConfig(config: Config): Compiled;
  importOpenApi(input: unknown): Validation;
};

/** Everything outside the process, so tests can replace it. */
export type Io = {
  core: Core;
  version: string;
  cwd: string;
  home: string;
  /** Where the built CLI lives. The packaged skill is beside it. */
  dist: string;
  env: Record<string, string | undefined>;
  stdinTTY: boolean;
  stdoutTTY: boolean;
  stdout(text: string): void;
  stderr(text: string): void;
  fetch: typeof fetch;
  now(): number;
  /** Resolves early when the signal aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  openBrowser(url: string): void;
  /** One line typed at the terminal, or null when the person closed the prompt. */
  ask(question: string): Promise<string | null>;
  signal?: AbortSignal;
};

/** `message` says what to do, `ask` is a question for the person, `resume` the command to run after that. */
export type Next = { action: string; message: string; ask?: string; url?: string; expiresAt?: string; resume?: string };
export type Output = Omit<CliResult, "next"> & { next: Next | null };
export type Outcome = Partial<Omit<Output, "schema" | "command">> & { state: string; exit?: number };

export const EXIT = { ok: 0, failed: 1, invalid: 2, approval: 3, denied: 4, conflict: 5, grant: 6 } as const;

export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exit: number = EXIT.failed,
    readonly extra: Partial<Outcome> = {},
    /** HTTP status when the server answered. */
    readonly status?: number,
  ) {
    super(message);
  }
}

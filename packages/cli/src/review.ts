import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Auth, Issue } from "../../core/src/types";
import { issueText } from "./config";
import type { Context } from "./context";
import { readUnlinked } from "./files";
import { CliError, EXIT } from "./types";

/** Shared by the imports that a person has to review at a terminal. */

export const usage = (message: string) => new CliError("usage", message, EXIT.invalid);

export function read(context: Context, name: string, extensions: string[]): { path: string; text: string } {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(name)) throw usage("Pass a local file. Download the document first; the CLI does not fetch URLs.");
  if (!extensions.includes(extname(name).toLowerCase())) throw usage(`Expected a ${extensions.join(", ")} file: ${name}`);
  const path = resolve(context.io.cwd, name);
  return { path, text: readUnlinked(path) };
}

/** Agents quote documents by this label, so it is the path relative to the current directory. */
export function label(cwd: string, path: string): string {
  const inside = relative(cwd, path);
  return inside.startsWith("..") || isAbsolute(inside) ? path.split(sep).at(-1)! : inside.split(sep).join("/");
}

export function readAuth(value: string | undefined): Auth | undefined {
  if (value === undefined) return undefined;
  if (value === "none") return { mode: "none" };
  if (value === "bearer") return { mode: "static", header: "Authorization", scheme: "Bearer", secretRef: "API_TOKEN" };
  throw usage("--auth must be none or bearer.");
}

/** Zero-based and in order, or null when the answer is empty or not understood. */
export function parseSelection(answer: string, count: number): number[] | null {
  const chosen = new Set<number>();
  for (const part of answer.split(",")) {
    const match = /^\s*(\d{1,4})\s*(?:-\s*(\d{1,4})\s*)?$/.exec(part);
    if (!match) return null;
    const from = Number(match[1]), to = Number(match[2] ?? match[1]);
    if (from < 1 || to > count || from > to) return null;
    for (let n = from; n <= to; n++) chosen.add(n - 1);
  }
  return [...chosen].sort((a, b) => a - b);
}

export function authText(auth: Auth): string {
  if (auth.mode === "none") return "none, the API is public";
  if (auth.mode === "passthrough") return `each user signs in at ${auth.issuer}`;
  if (auth.mode === "userKey") return `each user's own key, sent as ${auth.header}${auth.scheme ? ` with ${auth.scheme}` : ""}`;
  return `${auth.secretRef} sent as ${auth.header}${auth.scheme ? ` with ${auth.scheme}` : ""}`;
}

/** Asks the person at the terminal. Closing the prompt at any point stops the command with `closed`. */
export function terminal(context: Context, closed?: () => CliError) {
  const say = (line = "") => context.io.stdout(`${context.redactor.text(line)}\n`);
  const cancelled = (message = "The import was cancelled.") => new CliError("cancelled", `${message} No file was created.`);
  /** The answer as typed, for names and addresses. */
  const line = async (question: string) => {
    const answer = await context.io.ask(`${context.redactor.text(question)} `);
    if (answer === null) throw closed?.() ?? cancelled();
    return answer.trim();
  };
  const ask = async (question: string) => (await line(question)).toLowerCase();
  const yes = async (question: string) => {
    for (;;) {
      const answer = await ask(`${question} [y/n]`);
      if (answer === "y" || answer === "yes") return true;
      if (answer === "n" || answer === "no") return false;
    }
  };
  const issues = (title: string, list: Issue[]) => {
    if (list.length) say(title);
    for (const issue of list) say(`  ${issueText(issue)}`);
  };
  return { say, line, ask, yes, cancelled, issues };
}

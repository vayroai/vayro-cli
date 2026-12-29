import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HELP, run } from "../src/run";
import type { Io } from "../src/types";

const root = join(import.meta.dirname, "../../../skills/vayro");
const text = (readdirSync(root, { recursive: true }) as string[]).filter((name) => name.endsWith(".md")).map((name) => readFileSync(join(root, name), "utf8")).join("\n");
const commands = [...new Set([...text.matchAll(/npx (?:--prefix \S+ )?--no-install vayro ([^`\n]+)/g)].map(([, command]) => command))];

it("only teaches commands and options the CLI has", async () => {
  expect(commands.length).toBeGreaterThan(12);
  for (const command of commands) {
    const args = (command.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((part) => part.replace(/^(['"])(.*)\1$/, "$2"));
    let out = "";
    // --help is answered after the options are checked and before anything runs.
    const exit = await run([...args, "--help"], { env: {}, stdout: (line: string) => { out += line; }, stderr: () => {} } as unknown as Io);
    expect([command, exit, out === HELP]).toEqual([command, 0, true]);
  }
});

it("never drops the flag that stops npx downloading a stranger's package", () => {
  expect(text.match(/npx (?!--no-install|--prefix \S+ --no-install|may|canceled)[^\n]*/g)).toBeNull();
});

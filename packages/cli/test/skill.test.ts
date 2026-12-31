import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { validateConfig } from "../../core/src/validate";
import { HELP, run } from "../src/run";
import type { Io } from "../src/types";

const root = join(import.meta.dirname, "../../../skills/vayro");
const text = (readdirSync(root, { recursive: true }) as string[]).filter((name) => name.endsWith(".md")).map((name) => readFileSync(join(root, name), "utf8")).join("\n");
const commands = [...new Set([...text.matchAll(/npx vayro-cli ([^`\n]+)/g)].map(([, command]) => command))];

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

it("only ever runs or installs Vayro's own package, never one called vayro", () => {
  expect(text.match(/\bnpx (?!vayro-cli\b)[^\n]*/g)).toBeNull();
  for (const [, name] of text.matchAll(/npm install (?:--save-dev |--prefix \S+ )?([^`\s]+)/g)) expect(name).toBe("vayro-cli");
});

it("shows a config that is valid, public and off", () => {
  const config = JSON.parse(readFileSync(join(root, "references/config.md"), "utf8").match(/```json\n([\s\S]*?)```/)![1]);
  expect(validateConfig(config)).toMatchObject({ ok: true, warnings: [{ path: "tools" }] });
  expect(config.upstream.auth).toEqual({ mode: "none" });
  expect(config.tools.map((tool: { enabled: boolean }) => tool.enabled)).toEqual([false]);
});

it("says what to do in every state setup can answer with", () => {
  for (const state of ["no_config", "no_tools_enabled", "tools_not_chosen", "needs_description", "needs_address", "ready_to_deploy", "approval_pending", "approval_overdue", "link_missing", "deployed"]) {
    expect([state, text.includes(`\`${state}\``)]).toEqual([state, true]);
  }
});

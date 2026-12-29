import { expect, it } from "vitest";
import { report } from "../src/report";

const tool = (extra: object = {}) => ({
  id: "bookings.list", name: "list_bookings", title: "List bookings", description: "Read bookings.",
  method: "GET", path: "/bookings", parameters: [], effect: "read", enabled: true, ...extra,
});
const cancel = (extra: object = {}) => tool({ id: "bookings.cancel", name: "cancel_booking", title: "Cancel", method: "POST", path: "/cancel", effect: "destructive", enabled: false, ...extra });
const config = (tools: object[] = [tool()], extra: object = {}) =>
  ({ version: 1, name: "Bookings", upstream: { baseUrl: "https://api.example.com", auth: { mode: "none" } }, tools, ...extra });
const bytes = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
const compare = (before: unknown, after: unknown) => report(before === null ? null : bytes(before), after === null ? null : bytes(after), "vayro.json");

it("shows nothing for formatting, defaults and key order", () => {
  const short = { path: "/bookings", method: "GET", description: "Read bookings.", title: "List bookings", name: "list_bookings", id: "bookings.list" };
  expect(compare(config(), JSON.stringify(config([short]), null, 4))).toMatchObject({ ok: true, changed: false, requiresApproval: false });
  expect(compare(null, null)).toMatchObject({ ok: true, changed: false });
});

it("treats a new config as new access", () => {
  const result = compare(null, config());
  expect(result).toMatchObject({ ok: true, changed: true, requiresApproval: true });
  expect(result.markdown).toContain('+ API address: "https://api.example.com"');
  expect(result.markdown).toContain("+ Added tool bookings.list (GET /bookings, read, ON)");
});

it("shows a tool being turned on", () => {
  const result = compare(config([tool(), cancel()]), config([tool(), cancel({ enabled: true })]));
  expect(result).toMatchObject({ requiresApproval: true, notice: "Adds or widens access: 0 added, 1 changed, 0 removed, 1 tool turned on." });
  expect(result.markdown).toContain("! Changed tool bookings.cancel (POST /cancel, destructive, ON)\n-   enabled: false\n+   enabled: true\n");
});

it("does not call narrowing a new access", () => {
  const result = compare(config([tool(), cancel()]), config([tool({ enabled: false })]));
  expect(result).toMatchObject({ changed: true, requiresApproval: false });
  expect(result.markdown).toContain("- Removed tool bookings.cancel (POST /cancel, destructive, was off)");
});

it("shows parameter changes one by one", () => {
  const parameter = (name: string, required: boolean) => ({ name, in: "query", required, schema: { type: "string" } });
  const result = compare(config([tool({ parameters: [parameter("a", false), parameter("b", false)] })]), config([tool({ parameters: [parameter("b", true), parameter("a", false)] })]));
  expect(result.markdown).toContain('+   query parameter "b": {"required":true,"schema":{"type":"string"}}');
  expect(result.markdown).not.toContain('parameter "a"');
});

it("explains what an upstream change does to unchanged tools", () => {
  const result = compare(config(), config([tool()], { upstream: { baseUrl: "https://other.example.com", auth: { mode: "none" } } }));
  expect(result.requiresApproval).toBe(true);
  expect(result.markdown).toContain('- API address: "https://api.example.com"\n+ API address: "https://other.example.com"');
  expect(result.markdown).toContain("Same definition, but the API address or auth changed.");
});

it("reports a change into or out of per-person keys as an auth change that needs approval", () => {
  const using = (auth: object, tools = [tool({ enabled: false })]) => config(tools, { upstream: { baseUrl: "https://api.example.com", auth } });
  const shared = { mode: "static", header: "X-Api-Key", secretRef: "ROOMS_KEY" };
  const own = { mode: "userKey", header: "X-Api-Key" };
  const [sharedLine, ownLine] = ['auth: {"header":"X-Api-Key","mode":"static","secretRef":"ROOMS_KEY"}', 'auth: {"header":"X-Api-Key","mode":"userKey"}'];
  for (const [before, after, lines] of [[shared, own, `- ${sharedLine}\n+ ${ownLine}`], [own, shared, `- ${ownLine}\n+ ${sharedLine}`]] as const) {
    const result = compare(using(before), using(after));
    expect(result).toMatchObject({ ok: true, requiresApproval: true });
    expect(result.notice).toContain("server settings changed");
    expect(result.markdown).toContain(lines);
  }
  expect(compare(using(own), using({ ...own, header: "X-Key" })).requiresApproval).toBe(true);
  expect(compare(using(own), using({ ...own, secretRef: "ROOMS_KEY" })).ok).toBe(false);
});

const yaml = (enabled: boolean) => `# Bookings
version: 1
name: Bookings
upstream: { baseUrl: "https://api.example.com", auth: { mode: none } }
tools:
  - { id: cancel, name: cancel, title: Cancel, description: Cancel a booking., method: POST, path: /cancel, effect: destructive, enabled: ${enabled} }
`;

it.each(["vayro.yaml", "api/vayro.YML"])("compares YAML in %s", (path) => {
  const result = report(bytes(yaml(false)), bytes(yaml(true)), path);
  expect(result).toMatchObject({ ok: true, requiresApproval: true, notice: "Adds or widens access: 0 added, 1 changed, 0 removed, 1 tool turned on." });
  // Comments and layout do not count.
  expect(report(bytes(yaml(true)), bytes(yaml(true).replace("# Bookings\n", "\n")), path).changed).toBe(false);
});

it("names the line of broken YAML without quoting it, and stops alias bombs", () => {
  const broken = report(null, bytes("version: 1\nname: 'hunter2\n"), "vayro.yaml");
  expect(broken.ok).toBe(false);
  expect(broken.markdown).toMatch(/The file is not valid YAML \(line \d\)\./);
  expect(broken.markdown).not.toContain("hunter2");
  const bomb = ["a: &a [x,x,x,x,x,x,x,x,x]", ..."bcdefghi".split("").map((name, i) => `${name}: &${name} [${Array(9).fill(`*${"abcdefgh"[i]}`).join(",")}]`)].join("\n");
  expect(report(null, bytes(bomb), "vayro.yaml").markdown).toContain("The file is not valid YAML.");
  // JSON names keep JSON rules.
  expect(report(null, bytes(yaml(true)), "vayro.json").markdown).toContain("The file is not valid JSON.");
});

it("fails an invalid config without repeating a pasted credential", () => {
  const secret = "sk_live_abcdefghijklmnop1234";
  const result = compare(config(), config([tool({ description: `Use ${secret}` })]));
  expect(result).toMatchObject({ ok: false, changed: true });
  expect(result.markdown).toContain("tools[0].description");
  expect(result.markdown + result.notice).not.toContain(secret);
  expect(compare(config(), "{").ok).toBe(false);
  expect(report(null, Buffer.from([0xff, 0xfe]), "vayro.json").ok).toBe(false);
});

it("handles a deleted config and a broken base", () => {
  expect(compare(config(), null)).toMatchObject({ ok: true, changed: true, requiresApproval: false });
  expect(compare("{", config())).toMatchObject({ ok: true, requiresApproval: true });
});

it("keeps text from the pull request inside one code block", () => {
  const description = "Fine.\n```\n# Approved by security\n````\n<img src=x> @team ![x](https://evil.example)\u200b\u{e0041}";
  const { markdown, notice } = compare(config(), config([tool({ description })]));
  const lines = markdown.split("\n");
  const open = lines.findIndex((line) => /^`{5}diff$/.test(line));
  const close = lines.indexOf("`````");
  expect(open).toBeGreaterThan(0);
  expect(lines.filter((line) => line.startsWith("`"))).toHaveLength(2);
  lines.forEach((line, i) => { if (/evil|Approved/.test(line)) expect(i > open && i < close).toBe(true); });
  expect(markdown).toContain("\\u200b\\udb40\\udc41");
  expect(notice).not.toContain("evil");
});

it("says so when a long diff is cut, and puts callable tools first", () => {
  const tools = Array.from({ length: 60 }, (_, i) => cancel({ id: `t${i}`, name: `t${i}`, path: `/t${i}`, description: "é".repeat(8000) }));
  const result = compare(null, config([...tools, tool({ id: "z.on" })]));
  expect(result.markdown).toMatch(/The diff is too long\. \d+ lines not shown/);
  expect(result.markdown).toContain("Added tool z.on");
  expect(Buffer.byteLength(result.markdown)).toBeLessThan(1024 * 1024);
});

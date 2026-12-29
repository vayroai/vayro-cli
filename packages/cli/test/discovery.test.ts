import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compileConfig } from "../../core/src/compile";
import { discoverRoutes, draftConfig, type Discovery, type DraftChoices, type Route } from "../src/discovery";
import { lexJs } from "../src/discovery/lex";

const EXAMPLES = join(import.meta.dirname, "../../../examples/benchmark");
const temps: string[] = [];
function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "vayro-scan-"));
  temps.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
afterEach(() => {
  for (const root of temps.splice(0)) rmSync(root, { recursive: true, force: true });
});

const scan = (files: Record<string, string>) => discoverRoutes(project(files));
const list = (found: Discovery) => found.routes.map((route) => `${route.method} ${route.path}`);
const route = (found: Discovery, text: string): Route => {
  const match = found.routes.find((item) => `${item.method} ${item.path}` === text);
  if (!match) throw new Error(`No ${text} in ${list(found).join(", ")}`);
  return match;
};
const codes = (item: Route) => item.ambiguities.map(({ severity, code }) => `${severity}:${code}`);
const params = (item: Route) => item.parameters.map((p) => `${p.in}:${p.name}${p.required ? "!" : ""}`);
const NEXT = { "package.json": '{"dependencies":{"next":"16.0.0"}}' };
const choices = (routes: DraftChoices["routes"]): DraftChoices =>
  ({ name: "Test", baseUrl: "https://api.example.com", auth: { mode: "none" }, routes });

describe("example apps", () => {
  it("finds the Next.js bookings routes with evidence and no ambiguity", () => {
    const found = discoverRoutes(join(EXAMPLES, "next-bookings"));
    expect(list(found).sort()).toEqual(["GET /api/bookings", "GET /api/bookings/{id}", "POST /api/bookings/{id}/cancel"]);
    expect(found.routes.flatMap((item) => item.ambiguities)).toEqual([]);
    expect(found.warnings).toEqual([]);
    expect(route(found, "POST /api/bookings/{id}/cancel")).toMatchObject({ effect: "destructive", draftable: true });
    const [evidence] = route(found, "GET /api/bookings/{id}").evidence;
    expect(evidence.file).toBe("app/api/bookings/[id]/route.ts");
    const source = readFileSync(join(EXAMPLES, "next-bookings", evidence.file), "utf8").split("\n");
    expect(source[evidence.line - 1]).toContain("GET");
    expect(found.authHints).toEqual([expect.objectContaining({ file: "lib/session.ts", header: "Authorization" })]);
  });

  it("reads the FastAPI inventory types to match the hand-written config", () => {
    const found = discoverRoutes(join(EXAMPLES, "fastapi-inventory"));
    const written = JSON.parse(readFileSync(join(EXAMPLES, "../vayro/inventory/vayro.json"), "utf8"));
    const strip = (p: { name: string; in: string; required: boolean; schema: Record<string, unknown> }) => {
      const { default: _, ...schema } = p.schema;
      return { name: p.name, in: p.in, required: p.required, schema };
    };
    expect(found.routes.map((item) => [item.name, item.method, item.path, item.effect, item.parameters.map(strip)]))
      .toEqual(written.tools.map((tool: Route) => [tool.name, tool.method, tool.path, tool.effect, tool.parameters.map(strip)]));
    expect(found.routes.flatMap((item) => item.ambiguities)).toEqual([]);
    expect(found.authHints).toEqual([expect.objectContaining({ header: "Authorization", what: "Uses HTTPBearer" })]);
  });

  it("drafts both apps separately, compiles them, and keeps every tool off", () => {
    const found = discoverRoutes(EXAMPLES);
    expect(found.apps.map((app) => [app.framework, app.routes])).toEqual([["nextjs", 3], ["fastapi", 3]]);
    for (const app of found.apps) {
      const drafted = draftConfig(found, choices(found.routes.filter((item) => item.app === app.id).map(({ id }) => ({ id }))));
      if (!drafted.ok) throw new Error(JSON.stringify(drafted.errors));
      expect(drafted.config.tools.map((tool) => tool.enabled)).toEqual([false, false, false]);
      expect(() => compileConfig(drafted.config)).not.toThrow();
    }
    expect(draftConfig(found, choices(found.routes.map(({ id }) => ({ id }))))).toMatchObject({ ok: false, errors: [{ path: "routes" }] });
  });
});

describe("reading files", () => {
  it("does not follow links, open env files or read ignored and generated code", () => {
    const outside = project({ "route.ts": "export function GET() {}", "app/api/x/route.ts": "export function GET() {}" });
    const root = project({
      ...NEXT,
      ".env": "TOKEN=canary-env",
      ".env.local": "TOKEN=canary-env",
      "app/api/ok/route.ts": "export function GET() {}",
      "app/api/build/route.ts": "export function GET() {}",
      "app/api/gen/route.ts": "// @generated by tool\nexport function GET() {}",
      "node_modules/x/app/api/no/route.ts": "export function GET() {}",
      ".next/app/api/no/route.ts": "export function GET() {}",
      "secrets.py": "from fastapi import FastAPI\nKEY = 'canary-secret'",
    });
    mkdirSync(join(root, "app/api/linkfile"));
    symlinkSync(join(outside, "route.ts"), join(root, "app/api/linkfile/route.ts"));
    symlinkSync(join(outside, "app/api/x"), join(root, "app/api/linkdir"));
    const found = discoverRoutes(root);
    expect(list(found)).toEqual(["GET /api/build", "GET /api/ok"]);
    expect(found.skipped).toEqual(expect.arrayContaining([
      { path: "app/api/linkfile/route.ts", reason: "symlink" }, { path: "app/api/linkdir", reason: "symlink" },
      { path: "app/api/gen/route.ts", reason: "generated" }, { path: "secrets.py", reason: "sensitive_name" },
      { path: "node_modules", reason: "ignored" },
    ]));
    expect(JSON.stringify(found)).not.toContain("canary");
    expect(found.complete).toBe(true);
  });

  it("refuses a linked or missing root", () => {
    const root = project(NEXT);
    const link = `${root}-link`;
    symlinkSync(root, link);
    temps.push(link);
    expect(() => discoverRoutes(link)).toThrow(/symbolic link/);
    expect(() => discoverRoutes(`${link}/`)).toThrow(/symbolic link/);
    expect(() => discoverRoutes(join(root, "nope"))).toThrow(/must exist/);
  });

  it("reports an incomplete scan when a limit is hit or a file cannot be parsed", () => {
    const root = project({ ...NEXT, "app/a/route.ts": "export function GET() {}", "app/b/route.ts": "export function GET() { return '" });
    const found = discoverRoutes(root);
    expect(found).toMatchObject({ complete: false, warnings: [{ code: "file_unreadable", evidence: [{ file: "app/b/route.ts", line: 1 }] }] });
    expect(discoverRoutes(root, { files: 1 }).complete).toBe(false);
    expect(discoverRoutes(root, { fileBytes: 10 })).toMatchObject({ complete: false, routes: [] });
  });

  it("never runs project code or uses the network", () => {
    const fetcher = vi.spyOn(globalThis, "fetch");
    const flag = join(tmpdir(), `vayro-ran-${process.pid}`);
    const write = `require("fs").writeFileSync(${JSON.stringify(flag)}, "x");`;
    scan({ ...NEXT, "next.config.js": `${write}\nmodule.exports = { basePath: "/v1" };`, "app/x/route.js": `${write}\nexport function GET() {}`, "index.js": `${write} const app = require("express")(); app.get("/a", (q, r) => {});` });
    expect(() => readFileSync(flag)).toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockRestore();
  });

  it("stays bounded on hostile source", () => {
    const names = [..."abcdefghi"];
    const js = names.map((name, i) => `const ${name} = \`/${(i < 8 ? `\${${names[i + 1]}}` : "x").repeat(40)}\`;`).join("\n");
    const py = names.map((name, i) => `class ${name.toUpperCase()}(BaseModel):\n${names.map((field) => `    ${field}: ${i < 8 ? names[i + 1].toUpperCase() : "str"}\n`).join("")}`).join("");
    const started = Date.now();
    const found = scan({
      "a.js": `const app = require("express")();\n${js}\napp.get(a, (q, r) => {});`,
      "b.py": `from fastapi import FastAPI\nfrom pydantic import BaseModel\napp = FastAPI()\n${py}@app.post("/x")\ndef x(body: A): ...\n`,
      "c.js": `// express "express"\n${"a.".repeat(100_000)}`,
      "d.js": `"express"; ${"(".repeat(100_000)}${")".repeat(100_000)}`,
      "e.js": `"express"; ${"function f(){".repeat(5_000)}${"}".repeat(5_000)}`,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(codes(found.routes[0])).toContain("blocks:path_unresolved");
    expect(codes(route(found, "POST /x"))).toContain("review:body_partly_known");
  });

  it("uses only offline modules", () => {
    const dir = join(import.meta.dirname, "../src/discovery");
    const text = readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8")).join("\n");
    const imports = [...text.matchAll(/from "([^."][^"]*)"/g)].map((match) => match[1]);
    expect(new Set(imports)).toEqual(new Set(["node:crypto", "node:fs", "node:path"]));
    expect(text).not.toMatch(/\bfetch\(|child_process|\beval\(|new Function|import\(/);
  });
});

describe("Next.js App Router", () => {
  it("maps folders to paths and applies a literal basePath", () => {
    const found = scan({
      ...NEXT, "next.config.mjs": "const base = '/v1';\nexport default { basePath: base };",
      "src/app/(shop)/items/[itemId]/route.ts": "export const GET = async () => {};",
      "src/app/_private/route.ts": "export function GET() {}",
      "src/app/files/[...path]/route.ts": "export function GET() {}",
      "src/app/route.ts": "export function HEAD() {}\nexport function GET() {}",
    });
    expect(list(found)).toEqual(["GET /v1/items/{itemId}", "GET /v1/files/{path}", "GET /v1"]);
    expect(codes(route(found, "GET /v1/files/{path}"))).toEqual(["blocks:unsupported_path"]);
  });

  it("blocks routes when basePath is computed", () => {
    const found = scan({ ...NEXT, "next.config.js": "module.exports = { basePath: process.env.BASE };", "app/x/route.js": "export function GET() {}" });
    expect(codes(found.routes[0])).toEqual(["blocks:base_path_unresolved"]);
    expect(found.routes[0].draftable).toBe(false);
  });

  it("reads inputs through aliases, helpers and re-exports", () => {
    const found = scan({
      ...NEXT, "tsconfig.json": '{ // comment\n"compilerOptions": { "paths": { "@/*": ["./src/*"], }, }, }',
      "src/lib/read.ts": "export async function readBody(request: Request) { return request.json(); }\nexport const page = (r: Request) => new URL(r.url).searchParams.get('page');",
      "src/handlers.ts": "async function create(request: Request): Promise<{ ok: boolean }> { const { title, count: n = 1 } = await request.json(); return { ok: true }; }\nexport { create as POST };",
      "app/a/route.ts": "import { page } from '@/lib/read';\nexport async function GET(req: Request) { page(req); const { searchParams: sp } = new URL(req.url); sp.get(\"q\"); }",
      "app/b/route.ts": "export { POST } from '../../src/handlers';",
      "app/c/route.ts": "import { readBody } from '@/lib/read';\nexport async function POST(req: Request) { const body = await readBody(req); }",
      "app/d/route.ts": "import { auth } from 'lib';\nexport const POST = auth(async (req) => { let body; try { body = (await req.json()) as X; } catch {} return body.name; });\nexport async function PUT(req) { await req.formData(); }\nexport async function DELETE(req) { const { id } = await req.json(); }",
      "app/e/route.ts": "import { other } from 'lib';\nexport async function POST(req) { return other(req); }",
    });
    expect(params(route(found, "GET /a"))).toEqual(["query:page", "query:q"]);
    expect(params(route(found, "POST /b"))).toEqual(["body:title", "body:count"]);
    expect(codes(route(found, "POST /c"))).toEqual(["review:body_unknown"]);
    expect(params(route(found, "POST /d"))).toEqual(["body:name"]);
    expect(codes(route(found, "PUT /d"))).toEqual(["blocks:unsupported_body"]);
    expect(codes(route(found, "DELETE /d"))).toEqual(["review:body_not_sent"]);
    expect(codes(route(found, "POST /e"))).toEqual(["review:request_passed_on"]);
  });

  it("ignores route files outside a Next.js app folder", () => {
    expect(scan({ "package.json": "{}", "src/routes/route.ts": "export function GET() {}" }).routes).toEqual([]);
  });
});

describe("Express", () => {
  it("follows routers across CommonJS and ES modules", () => {
    const found = scan({
      "server.js": [
        "const express = require('express');", "const app = express();", "const PREFIX = '/api';",
        "app.set('trust proxy', 1); app.get('env');", "app.use(express.json());",
        "app.use(`${PREFIX}/users`, requireAuth, require('./routes/users'));",
        "app.use('/orders', require('./routes').orders);", "app.get('/health', (_req, res) => res.send('ok'));",
      ].join("\n"),
      "routes/users.js": [
        "const { Router } = require('express');", "const router = Router({ mergeParams: true });",
        "router.route('/:id').get(show).delete((req, res) => {});",
        "function show(req, res) { const { expand } = req.query; }",
        "router.post('/', validate, async (req, res) => { const { email, name } = req.body; });", "module.exports = router;",
      ].join("\n"),
      "routes/index.js": "exports.orders = require('./orders').default;",
      "routes/orders.ts": "import express, { type Request } from 'express';\nconst r = express.Router();\nr.get<{ id: string }, X>('/:id/items', wrap(async (req: Request, res) => { req.query.page; req.query['size']; }));\nexport default r;",
    });
    expect(list(found)).toEqual(["GET /api/users/{id}", "DELETE /api/users/{id}", "POST /api/users", "GET /orders/{id}/items", "GET /health"]);
    expect(params(route(found, "GET /api/users/{id}"))).toEqual(["path:id!", "query:expand"]);
    expect(params(route(found, "POST /api/users"))).toEqual(["body:email", "body:name"]);
    expect(codes(route(found, "POST /api/users"))).toContain("note:middleware");
    expect(params(route(found, "GET /orders/{id}/items"))).toEqual(["path:id!", "query:page", "query:size"]);
    expect(route(found, "GET /api/users/{id}").evidence.map(({ file, line }) => `${file}:${line}`)).toEqual(["routes/users.js:3", "server.js:6", "routes/users.js:4"]);
  });

  it("blocks or warns about anything it cannot place", () => {
    const found = scan({
      "a.js": [
        "import express from 'express';", "import other from './missing-router.js';", "const app = express(), loose = express.Router();",
        "app.get('/files/*', h);", "app.get('/v/:id(\\\\d+)', h);", "app.get(process.env.P, h);", "app.all('/any', h);",
        "app.use('/x', other);", "loose.get('/lost', h);", "app.get('/same/:a', (req, res) => {});", "app.get('/same/:b', (req, res) => {});",
        "app.post('/up', (req, res) => { req.file; });", "axios.get('/not-a-route', {});",
      ].join("\n"),
      "b.js": "module.exports = (app) => { app.get('/hidden', (req, res) => {}); };",
    });
    expect(found.routes.map((item) => [item.path, item.draftable])).toEqual([
      ["/files/*", false], ["/v/{id}(\\d+)", false], ["/(unknown)", false], ["/same/{a}", true], ["/same/{b}", false], ["/up", false], ["/lost", false],
    ]);
    expect(codes(route(found, "GET /same/{b}"))).toEqual(["blocks:duplicate_route"]);
    expect(codes(route(found, "GET /lost"))).toContain("blocks:not_mounted");
    expect(found.warnings.map(({ code, evidence }) => `${code} ${evidence[0].file}:${evidence[0].line}`).sort())
      .toEqual(["all_methods a.js:7", "mount_unresolved a.js:8", "router_unresolved b.js:1"]);
  });

  it("does not mistake a nested callback for the handler, and survives router cycles", () => {
    const found = scan({
      "a.js": "const express = require('express'); const app = express(); const r = express.Router(); app.use(r); r.use(r); r.post('/x', make({ onError: (e) => {} }));",
    });
    expect(list(found)).toEqual(["POST /x"]);
    expect(codes(found.routes[0])).toEqual(["review:handler_unresolved"]);
  });
});

describe("FastAPI", () => {
  it("follows routers, models, dependencies and constraints", () => {
    const found = scan({
      "app/__init__.py": "", "app/routers/__init__.py": "",
      "app/main.py": "from fastapi import FastAPI\nfrom app.routers import items\nfrom .routers.users import router as users_router\nAPI = '/api'\napp = FastAPI()\napp.include_router(items.router, prefix=API + '/v1')\napp.include_router(\n    users_router,\n)\n",
      "app/models.py": "from enum import Enum\nfrom pydantic import BaseModel, Field\nclass Kind(str, Enum):\n    big = 'big'\n    small = 'small'\nclass Base(BaseModel):\n    name: str = Field(..., max_length=20, description='Item name')\nclass Part(BaseModel):\n    sku: str\nclass Item(Base):\n    kind: Kind = Kind.big\n    parts: list[Part] = []\n    note: str | None = None\n    def total(self): return 1\n",
      "app/routers/items.py": [
        "from typing import Annotated, Optional", "from fastapi import APIRouter, Depends, Query, Header", "from ..models import Item, Kind",
        "router = APIRouter(prefix='/items', tags=['items'])", "def page(limit: int = Query(10, ge=1, le=50), offset: int = 0): ...",
        "Page = Annotated[dict, Depends(page)]", "@router.get('')", "async def list_items(p: Page, kind: Optional[Kind] = None, tags: list[str] = Query([]), x_trace: str = Header(None)):", "    '''List items.", "", "    Newest first.'''", "    return []",
        "@router.put('/{item_id:int}')", "def save(item_id: int, item: Item): ...",
        "@router.get('/raw/{p:path}')", "def raw(p: str): ...",
      ].join("\n"),
      "app/routers/users.py": "import fastapi\nfrom fastapi import Request, UploadFile\nrouter = fastapi.APIRouter()\n@router.api_route('/users', methods=['GET', 'POST'])\ndef users(request: Request): ...\n@router.post('/avatar')\ndef avatar(file: UploadFile): ...\n@router.post('/mixed')\ndef mixed(data: dict, dry: bool = False): ...\n",
    });
    expect(list(found)).toEqual(["GET /api/v1/items", "PUT /api/v1/items/{item_id}", "GET /api/v1/items/raw/{p}", "GET /users", "POST /users", "POST /avatar", "POST /mixed"]);
    const items = route(found, "GET /api/v1/items");
    expect(items).toMatchObject({ name: "list_items", description: "List items. Newest first." });
    expect(items.parameters).toEqual([
      { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50 } },
      { name: "offset", in: "query", required: false, schema: { type: "integer" } },
      { name: "kind", in: "query", required: false, schema: { enum: ["big", "small"] } },
    ]);
    expect(codes(items)).toEqual(["note:query_list", "note:header_input"]);
    expect(route(found, "PUT /api/v1/items/{item_id}").parameters).toEqual([
      { name: "item_id", in: "path", required: true, schema: { type: "integer" } },
      { name: "name", in: "body", required: true, schema: { type: "string", maxLength: 20 }, description: "Item name" },
      { name: "kind", in: "body", required: false, schema: { enum: ["big", "small"] } },
      { name: "parts", in: "body", required: false, schema: { type: "array", items: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] } } },
      { name: "note", in: "body", required: false, schema: { type: "string" } },
    ]);
    expect(codes(route(found, "GET /api/v1/items/raw/{p}"))).toEqual(["blocks:unsupported_path"]);
    expect(codes(route(found, "POST /users"))).toEqual(["review:request_passed_on"]);
    expect(codes(route(found, "POST /avatar"))).toEqual(["blocks:unsupported_body"]);
    expect(codes(route(found, "POST /mixed"))).toEqual(["review:query_and_body", "review:body_unknown"]);
  });

  it("blocks unmounted routers and computed prefixes, and drops secrets from docs", () => {
    const found = scan({
      "main.py": "from fastapi import FastAPI, APIRouter\nfrom settings import P\napp = FastAPI()\na = APIRouter()\nb = APIRouter()\napp.include_router(a, prefix=P)\napp.include_router(make())\n@a.get('/a')\ndef a1(): ...\n@b.get('/b')\ndef b1(): ...\n@app.get('/c')\ndef c1():\n    'Use sk_live_canary1234567890'\n",
    });
    expect(codes(found.routes.find((item) => item.name === "a1")!)).toEqual(["blocks:path_unresolved"]);
    expect(codes(route(found, "GET /b"))).toEqual(["blocks:not_mounted"]);
    expect(found.warnings.map(({ code }) => code)).toEqual(["mount_unresolved"]);
    expect(route(found, "GET /c").description).toBeUndefined();
    expect(JSON.stringify(found)).not.toContain("canary");
  });
});

describe("draftConfig", () => {
  const found = () => scan({
    ...NEXT,
    "app/items/route.ts": "export function GET() {}\nexport async function POST(req) { save(await req.json()); }",
    "app/items/[id]/route.ts": "export function GET() {}\nexport function DELETE() {}",
    "app/all/[...x]/route.ts": "export function GET() {}",
  });
  const id = (scanned: Discovery, text: string) => route(scanned, text).id;

  it("needs an explicit base URL, auth and routes", () => {
    const result = draftConfig(found(), { name: "x", routes: [] } as unknown as DraftChoices);
    expect(result).toMatchObject({ ok: false, errors: [{ path: "upstream.baseUrl" }, { path: "upstream.auth" }, { path: "routes" }] });
    const scanned = found();
    const routes = [{ id: id(scanned, "GET /items") }];
    expect(draftConfig(scanned, { ...choices(routes), baseUrl: "http://localhost:3000" })).toMatchObject({ ok: false, errors: [{ path: "upstream.baseUrl" }] });
  });

  it("enables only what the owner reviewed", () => {
    const scanned = found();
    const get = id(scanned, "GET /items/{id}");
    const post = id(scanned, "POST /items");
    const result = draftConfig(scanned, choices([{ id: get, enabled: true, name: "get_item", description: "Get one item." }, { id: post }]));
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.config.tools).toMatchObject([
      { id: "get.items._id_", name: "get_item", title: "Get item", enabled: true, effect: "read" },
      { id: "post.items", name: "post_items", enabled: false, effect: "write" },
    ]);
    expect(result.warnings).toContainEqual({ path: "tools[1]", message: expect.stringContaining("(app/items/route.ts:2)") });
    expect(draftConfig(scanned, choices([{ id: post, enabled: true }]))).toMatchObject({ ok: false, errors: [{ path: "routes[0].parameters" }] });
    expect(draftConfig(scanned, choices([{ id: post, enabled: true, parameters: [{ name: "title", in: "body", required: true, schema: { type: "string" } }] }]))).toMatchObject({ ok: true });
  });

  it("rejects blocked, unknown and repeated routes, and an unsafe effect", () => {
    const scanned = found();
    const get = id(scanned, "GET /items");
    expect(draftConfig(scanned, choices([{ id: id(scanned, "GET /all/{x}") }, { id: "gone" }, { id: get }, { id: get }])))
      .toMatchObject({ ok: false, errors: [{ path: "routes[0]" }, { path: "routes[1]" }, { path: "routes[3]" }] });
    expect(draftConfig(scanned, choices([{ id: id(scanned, "DELETE /items/{id}"), effect: "read" }]))).toMatchObject({ ok: false });
  });

  it("keeps names and ids unique", () => {
    const scanned = scan({
      "main.py": "from fastapi import FastAPI\napp = FastAPI()\n" + ["/a-b", "/a.b", "/a_b"].map((path) => `@app.get('${path}')\ndef read(): ...\n`).join(""),
    });
    const result = draftConfig(scanned, choices(scanned.routes.map((item) => ({ id: item.id }))));
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(new Set(result.config.tools.map((tool) => tool.name)).size).toBe(3);
    expect(new Set(result.config.tools.map((tool) => tool.id)).size).toBe(3);
  });
});

it("tokenizes regular expressions, nested templates and every CLI source file", () => {
  const strings = (text: string) => lexJs(text).filter((token) => token.kind === "str").map((token) => token.v);
  expect(strings("const r = /['\"`/]/g; if (x) /'/.test(y); a / b / 'c'")).toEqual(["c"]);
  expect(strings("`a${ f(`b${'}'}`) }c` + 'd\\x41'")).toEqual(["a", "b", "}", "c", "dA"]);
  const dir = join(import.meta.dirname, "../src/discovery");
  for (const name of readdirSync(dir)) expect(() => lexJs(readFileSync(join(dir, name), "utf8")), name).not.toThrow();
});

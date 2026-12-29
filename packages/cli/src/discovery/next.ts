import type { Tool } from "../../../core/src/types";
import { newInputs, readInputs, toParameters, type JsProject, type Module } from "./javascript";
import { issue, type Ambiguity, type Evidence, type Found } from "./types";

const METHODS: readonly Tool["method"][] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const ROUTE = /^(?:(.*?)\/)?((?:src\/)?app)\/(?:(.*)\/)?route\.(?:[jt]sx?)$/;

const dirname = (path: string) => path.split("/").slice(0, -1).join("/");
const within = (dir: string, path: string) => dir === "" || path === dir || path.startsWith(`${dir}/`);

export function hasDependency(files: Map<string, string>, path: string, name: string): boolean {
  try {
    const manifest = JSON.parse(files.get(path) ?? "null") as Record<string, Record<string, unknown> | undefined> | null;
    return ["dependencies", "devDependencies", "peerDependencies"].some((key) => {
      const group = manifest?.[key];
      return typeof group === "object" && group !== null && Object.prototype.hasOwnProperty.call(group, name);
    });
  } catch {
    return false;
  }
}

function basePath(project: JsProject, config: string | undefined): { value: string; problem: Ambiguity | null } {
  if (!config || !/\bbasePath\b/.test(project.files.get(config) ?? "")) return { value: "", problem: null };
  const mod = project.module(config);
  const i = mod ? mod.t.findIndex((token, k) => token.v === "basePath" && mod.t[k + 1]?.v === ":") : -1;
  const literal = mod && i >= 0 && [",", "}"].includes(mod.t[i + 3]?.v) ? project.string(mod, i + 2, i + 3) : null;
  if (literal !== null) return { value: literal.replace(/\/+$/, ""), problem: null };
  return {
    value: "",
    problem: issue("base_path_unresolved", "blocks", "next.config sets basePath in a way Vayro cannot read, so the full path is unknown.",
      { file: config, line: mod && i >= 0 ? mod.t[i].line : 1, what: "basePath is set here" }),
  };
}

function urlPath(dir: string | undefined): { path: string; names: string[]; problem: string | null; hidden: boolean } {
  const out: string[] = [];
  const names: string[] = [];
  let problem: string | null = null;
  for (const segment of dir ? dir.split("/") : []) {
    if (segment.startsWith("_")) return { path: "", names, problem, hidden: true };
    if (/^\((?:\.{1,3})\)/.test(segment)) problem = "Intercepted routes cannot be called directly.";
    else if (/^\([^()]+\)$/.test(segment) || segment.startsWith("@")) continue;
    else if (/^\[{1,2}\.\.\./.test(segment)) {
      problem = "A catch-all segment matches several path parts, which one tool cannot express.";
      out.push(`{${segment.replace(/[[\].]/g, "")}}`);
    } else {
      const dynamic = /^\[([^[\]{}\s]+)\]$/.exec(segment);
      if (dynamic) {
        names.push(dynamic[1]);
        out.push(`{${dynamic[1]}}`);
      } else out.push(encodeURI(segment.replace(/^%5F/i, "_")));
    }
  }
  return { path: `/${out.join("/")}`, names, problem, hidden: false };
}

export function findNextRoutes(project: JsProject, found: Found): void {
  const paths = [...project.files.keys()];
  const configs = paths.filter((path) => /(?:^|\/)next\.config\.[cm]?[jt]s$/.test(path));
  const roots = new Set([
    ...configs.map(dirname),
    ...paths.filter((path) => /(?:^|\/)package\.json$/.test(path) && hasDependency(project.files, path, "next")).map(dirname),
  ]);
  const apps = new Map<string, { evidence: Evidence; base: ReturnType<typeof basePath> }>();

  for (const file of paths) {
    const parts = ROUTE.exec(file);
    if (!parts) continue;
    // A folder named app can also sit deeper in the tree, so prefer a real project root.
    const root = [...roots].filter((dir) => within(dir, file) && /^(?:src\/)?app\//.test(dir ? file.slice(dir.length + 1) : file))
      .sort((a, b) => b.length - a.length)[0];
    const dir = root ?? parts[1] ?? "";
    const inside = dir ? file.slice(dir.length + 1) : file;
    const segments = inside.replace(/^(?:src\/)?app\//, "").split("/").slice(0, -1).join("/");
    const mod = project.module(file);
    if (!mod) continue;
    const exported = METHODS.filter((method) => mod.exports.has(method));
    if (root === undefined && !exported.length) continue;
    const { path, names, problem, hidden } = urlPath(segments);
    if (hidden) continue;

    const id = `nextjs:${dir || "."}`;
    let app = apps.get(id);
    if (!app) {
      const manifest = dir ? `${dir}/package.json` : "package.json";
      const config = configs.find((entry) => dirname(entry) === dir);
      app = {
        base: basePath(project, config),
        evidence: { file: config ?? (project.files.has(manifest) ? manifest : file), line: 1, what: "Next.js App Router project" },
      };
      apps.set(id, app);
      found.apps.push({ id, framework: "nextjs", evidence: [app.evidence] });
      if (root === undefined) {
        found.warnings.push(issue("framework_unconfirmed", "note", "This looks like a Next.js app, but no next.config or next dependency was found above it.", { file, line: 1, what: "Route file" }));
      }
    }
    if (mod.stars.length) {
      found.warnings.push(issue("export_all", "note", "This route file re-exports everything from another file, so some methods may be missing.", { file, line: 1, what: "Route file with export *" }));
    }
    for (const method of exported) {
      const where: Evidence = { file, line: exportLine(mod, method), what: `Exports ${method}` };
      const inputs = newInputs();
      readInputs(project, project.symbol(mod, localName(mod, method)) ?? reexported(project, mod, method), "nextjs", inputs, where);
      const read = toParameters(inputs, method, names);
      if (app.base.problem) read.ambiguities.push(app.base.problem);
      if (problem) read.ambiguities.push(issue("unsupported_path", "blocks", problem, where));
      found.routes.push({
        framework: "nextjs", app: id, method,
        path: path === "/" ? app.base.value || "/" : app.base.value + path,
        parameters: read.parameters, evidence: [where, ...read.evidence], ambiguities: read.ambiguities,
      });
    }
  }
  const pages = paths.find((path) => /(?:^|\/)pages\/api\/.+\.[jt]sx?$/.test(path) && [...roots].some((dir) => within(dir, path)));
  if (pages) found.warnings.push(issue("pages_router", "note", "Routes under pages/api are not scanned. Only the App Router is.", { file: pages, line: 1, what: "Pages Router API file" }));
}

function localName(mod: Module, method: string): string {
  const entry = mod.exports.get(method);
  return entry && "local" in entry ? entry.local : "";
}

function reexported(project: JsProject, mod: Module, method: string) {
  const entry = mod.exports.get(method);
  if (!entry || "local" in entry) return null;
  if ("s" in entry) return project.expression(mod, entry.s, entry.e);
  return project.follow(mod, entry);
}

function exportLine(mod: Module, method: string): number {
  const { t } = mod;
  const first = t.findIndex((token) => token.v === "export");
  const i = t.findIndex((token, k) => k > first && token.kind === "id" && token.v === method && t[k - 1].v !== ".");
  return t[Math.max(i, 0)].line;
}

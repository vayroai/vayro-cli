import type { Tool } from "../../../core/src/types";
import { findFunction, newInputs, readInputs, safeName, skipAngles, toParameters, type JsProject, type Module, type Value } from "./javascript";
import { splitArgs, type Range } from "./lex";
import { issue, type Ambiguity, type Evidence, type Found } from "./types";

const VERBS = new Map<string, Tool["method"]>([["get", "GET"], ["post", "POST"], ["put", "PUT"], ["patch", "PATCH"], ["delete", "DELETE"]]);
const LIKELY = /(?:^|\b)\w+\s*(?:\.\s*\w+\s*)?\.\s*(?:get|post|put|patch|delete|all|route)\s*(?:<[^()]*>)?\(\s*["'`]\//;
const ROUTER_NAME = /^(?:app|server|api|routes?)$|router$|routes$/i;

type Handler = { mod: Module; args: Range[] };
type Entry = { where: Evidence; path: string | null } & (
  | { kind: "route"; method: Tool["method"]; handler: Handler }
  | { kind: "mount"; target: string });
type Owner = { key: string; app: boolean; name: string; where: Evidence; entries: Entry[] };

/** Path syntax beyond :name differs between Express versions and cannot become one fixed path. */
export function expressPath(path: string): { path: string; names: string[]; problem: string | null } {
  const names: string[] = [];
  const out = path.replace(/:([A-Za-z_]\w*)/g, (_, name: string) => {
    names.push(name);
    return `{${name}}`;
  });
  const problem = /[*+?()!{}[\]\\:]/.test(path.replace(/:[A-Za-z_]\w*/g, ""))
    ? "The path uses a pattern, wildcard or optional part, which one tool cannot express." : null;
  return { path: out, names, problem };
}

const join = (prefix: string, path: string) => {
  const base = prefix.replace(/\/+$/, "");
  const rest = path.replace(/^\/+/, "");
  return rest ? `${base}/${rest}` : base || "/";
};

export function findExpressRoutes(project: JsProject, found: Found): void {
  const sources = [...project.files].filter(([file]) => /\.[cm]?[jt]sx?$/.test(file));
  if (!sources.some(([, text]) => /["']express["']/.test(text))) return;
  const owners = new Map<string, Owner>();

  const fromExpress = (mod: Module, name: string) => {
    const entry = mod.imports.get(name);
    return entry?.spec === "express" ? entry.name : null;
  };
  /** True for app, false for router, null for anything else. */
  const creates = ({ mod, s, e }: Value): boolean | null => {
    const { t } = mod;
    if (t[s]?.v === "new") s++;
    let kind: string | null = null;
    let i = s + 1;
    if (t[s]?.v === "require" && t[s + 2]?.v === "express") {
      kind = "default";
      i = s + 4;
    } else if (t[s]?.kind === "id") kind = fromExpress(mod, t[s].v);
    if (kind === null) return null;
    if (t[i]?.v === "." && t[i + 1]?.v === "Router") {
      kind = "Router";
      i += 2;
    }
    i = skipAngles(t, i);
    if (t[i]?.v !== "(" || t[i].pair !== e - 1) return null;
    return kind === "Router" ? false : kind === "*" ? null : ["default", "module.exports"].includes(kind);
  };
  const owner = (value: Value | null, name: string): Owner | null => {
    if (!value) return null;
    const app = creates(value);
    if (app === null) return null;
    const key = `${value.mod.file}:${value.s}`;
    let found = owners.get(key);
    if (!found) {
      const where = { file: value.mod.file, line: value.mod.t[value.s].line, what: app ? "Creates an Express app" : "Creates an Express router" };
      owners.set(key, found = { key, app, name, where, entries: [] });
    }
    return found;
  };

  for (const [file, text] of sources) {
    if (!LIKELY.test(text) && !/["']express["']/.test(text) && !/\.\s*use\s*\(/.test(text)) {
      continue;
    }
    const mod = project.module(file);
    if (!mod) continue;
    const { t } = mod;
    for (let i = 0; i < t.length; i++) {
      if (t[i].kind !== "id" || t[i - 1]?.v === "." || t[i - 1]?.v === "?.") continue;
      // Receiver: a name, or one member such as routes.users.
      let dot = i + 1;
      if (t[dot]?.v !== ".") continue;
      let target = owner(project.expression(mod, i, dot), t[i].v);
      if (!target && t[i + 2]?.kind === "id" && t[i + 3]?.v === ".") {
        dot = i + 3;
        target = owner(project.expression(mod, i, dot), t[i + 2].v);
      }
      if (!target) {
        const verb = t[dot + 1];
        const open = skipAngles(t, dot + 2);
        const isRoute = verb && (VERBS.has(verb.v) || verb.v === "all" || verb.v === "route") && t[open]?.v === "(" &&
          t[open + 1]?.kind === "str" && t[open + 1].v.startsWith("/") && ROUTER_NAME.test(t[dot - 1].v) &&
          (verb.v === "route" || splitArgs(t, open + 1, t[open].pair).length > 1);
        if (isRoute) {
          found.warnings.push(issue("router_unresolved", "note", "This looks like a route, but Vayro could not tell which Express app or router it belongs to. It was left out.",
            { file, line: t[i].line, what: "Possible route on an untraced router" }));
        }
        continue;
      }
      chain(mod, dot, target);
    }
  }

  function chain(mod: Module, dot: number, target: Owner) {
    const { t } = mod;
    let base: { path: string | null } | null = null;
    while (t[dot]?.v === "." && t[dot + 1]?.kind === "id") {
      const verb = t[dot + 1].v;
      const open = skipAngles(t, dot + 2);
      if (t[open]?.v !== "(") return;
      const args = splitArgs(t, open + 1, t[open].pair);
      const where = (what: string): Evidence => ({ file: mod.file, line: t[dot + 1].line, what });
      if (verb === "route" && args.length === 1) {
        base = { path: project.string(mod, args[0].s, args[0].e) };
      } else if (VERBS.has(verb) || verb === "all") {
        // app.get("name") with one argument reads a setting.
        const handlers = base ? args : args.slice(1);
        if (handlers.length) {
          const path = base ? base.path : project.string(mod, args[0].s, args[0].e);
          if (verb === "all") {
            found.warnings.push(issue("all_methods", "note", "This route answers every HTTP method. Add the ones you want by hand.", where("Route for all methods")));
          } else if (path === null && !base && t[args[0].s].v === "[") {
            found.warnings.push(issue("path_list", "note", "This route has a list of paths. Add the ones you want by hand.", where("Route with several paths")));
          } else {
            const method = VERBS.get(verb)!;
            target.entries.push({ kind: "route", method, path, where: where(`Registers ${method}`), handler: { mod, args: handlers } });
          }
        }
      } else if (verb === "use" && !base) mount(mod, args, target, where);
      dot = t[open].pair + 1;
    }
  }

  function mount(mod: Module, args: Range[], target: Owner, where: (what: string) => Evidence) {
    const { t } = mod;
    if (!args.length) return;
    const [first] = args;
    const literal = project.string(mod, first.s, first.e);
    const value = literal === null ? project.expression(mod, first.s, first.e) : null;
    const isTarget = value && (creates(value) !== null || findFunction(value.mod.t, value.s, value.e) !== null);
    // cors() and similar calls are middleware. A bare name we cannot trace could be a prefix or middleware.
    const isCall = t[first.e - 1].v === ")";
    const isPrefix = literal !== null || (args.length > 1 && !isTarget && !isCall);
    const imported = t[first.s].kind === "id" && first.e === first.s + 1 && mod.imports.get(t[first.s].v);
    const external = imported && !imported.spec.startsWith(".") && !/^[@~#]\//.test(imported.spec);
    const prefix = literal ?? (isPrefix && !external ? null : "");
    for (const arg of isPrefix && !external ? args.slice(1) : args) {
      const child = owner(project.expression(mod, arg.s, arg.e), "router");
      if (child) {
        target.entries.push({ kind: "mount", path: prefix, target: child.key, where: where("Mounts a router") });
      } else {
        const last = arg === args[args.length - 1];
        const names = t.slice(arg.s, arg.e).filter((token) => token.kind === "id" || token.kind === "str").map((token) => token.v);
        const spec = mod.imports.get(t[arg.s].v)?.spec ?? "";
        const missing = /^(?:\.|[@~#]\/)/.test(spec) && project.expression(mod, arg.s, arg.e) === null;
        if (last && (missing || names.some((name) => /rout(?:e|er|es|ers)\b|controller/i.test(name))) && !names.includes("static")) {
          found.warnings.push(issue("mount_unresolved", "note", "A router is mounted here, but Vayro could not trace it. Its routes are missing or have no full path.", where("Untraced router")));
        }
      }
    }
  }

  const mounted = new Set([...owners.values()].flatMap((item) => item.entries.flatMap((entry) => (entry.kind === "mount" ? [entry.target] : []))));
  const reached = new Set<string>();
  let budget = 20_000;
  const walk = (item: Owner, app: string, prefix: string, chainOf: Evidence[], problem: Ambiguity | null, stack: string[]) => {
    reached.add(item.key);
    for (const entry of item.entries) {
      if (--budget < 0) return;
      const unknown = entry.path === null
        ? issue("path_unresolved", "blocks", "Part of this path is worked out when the app runs, so Vayro cannot read it.", entry.where) : null;
      const full = join(prefix, entry.path ?? "/(unknown)");
      if (entry.kind === "mount") {
        const child = owners.get(entry.target)!;
        if (!stack.includes(child.key)) walk(child, app, full, [...chainOf, entry.where], problem ?? unknown, [...stack, child.key]);
        continue;
      }
      const { mod, args } = entry.handler;
      const { path, names, problem: pattern } = expressPath(full);
      const inputs = newInputs();
      const last = args[args.length - 1];
      const inline = mod.t[last.s].v === "[" ? null : project.expression(mod, last.s, last.e);
      readInputs(project, inline, "express", inputs, entry.where);
      const read = toParameters(inputs, entry.method, names);
      const middleware = args.slice(0, -1).flatMap((arg) => {
        const token = mod.t[arg.s];
        return token.kind === "id" && token.v !== "async" && token.v !== "function" ? [safeName(token.v)] : [];
      });
      if (middleware.length) {
        read.ambiguities.push(issue("middleware", "note", `Runs ${middleware.slice(0, 5).join(", ")} first, which may require sign-in or other inputs.`, entry.where));
      }
      if (problem ?? unknown) read.ambiguities.push((problem ?? unknown)!);
      else if (pattern) read.ambiguities.push(issue("unsupported_path", "blocks", pattern, entry.where));
      found.routes.push({
        framework: "express", app, method: entry.method, path, parameters: read.parameters,
        evidence: [entry.where, ...chainOf, ...read.evidence], ambiguities: read.ambiguities,
      });
    }
  };

  for (const item of owners.values()) {
    if (!item.app || mounted.has(item.key)) continue;
    const id = `express:${item.where.file}#${safeName(item.name)}`;
    const before = found.routes.length;
    walk(item, id, "", [], null, [item.key]);
    if (found.routes.length > before) found.apps.push({ id, framework: "express", evidence: [item.where] });
  }
  for (const item of owners.values()) {
    if (reached.has(item.key) || !item.entries.length) continue;
    const id = `express:${item.where.file}#${safeName(item.name)}`;
    const before = found.routes.length;
    walk(item, id, "", [], issue("not_mounted", "blocks", "Vayro could not find where this router is mounted, so the full path is unknown.", item.where), [item.key]);
    if (found.routes.length > before) found.apps.push({ id, framework: "express", evidence: [item.where] });
  }
}

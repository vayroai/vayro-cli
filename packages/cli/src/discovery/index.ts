import { defaultEffect, toolName } from "./draft";
import { findExpressRoutes } from "./express";
import { findFastApiRoutes } from "./fastapi";
import { DEFAULT_LIMITS, readTree, type Limits } from "./files";
import { jsAuthHints, JsProject } from "./javascript";
import { findNextRoutes } from "./next";
import { PyProject } from "./python";
import { issue, newFound, type Ambiguity, type Discovery, type Route } from "./types";

export { draftConfig, type DraftChoices, type RouteChoice } from "./draft";
export type { Limits } from "./files";
export type { Ambiguity, AppSummary, AuthHint, Discovery, Evidence, Framework, Route, Severity, Skipped } from "./types";

/** Same rule the config validator applies to tool paths. */
const VALID_PATH = /^\/(?!.*\/\/)(?:[A-Za-z0-9\-._~!$&'()*+,;=:@%/]|\{[^{}/\s\\?#]+\})*$/;

/** One entry per distinct problem, with up to five places. */
function merge(list: Ambiguity[]): Ambiguity[] {
  const out = new Map<string, Ambiguity>();
  for (const item of list) {
    const key = `${item.code} ${item.severity} ${item.message}`;
    const seen = out.get(key);
    if (!seen) out.set(key, { ...item, evidence: [...item.evidence] });
    else for (const place of item.evidence) {
      if (seen.evidence.length < 5 && !seen.evidence.some((known) => known.file === place.file && known.line === place.line)) seen.evidence.push(place);
    }
  }
  return [...out.values()];
}

/**
 * Reads the source under `root` and lists the HTTP routes it can prove from
 * the text. Offline: no project code runs, no link is followed, and only
 * source files, package.json and tsconfig.json or jsconfig.json are opened.
 */
export function discoverRoutes(root: string, limits: Partial<Limits> = {}): Discovery {
  const tree = readTree(root, { ...DEFAULT_LIMITS, ...limits });
  const found = newFound();
  const js = new JsProject(tree.files);
  const py = new PyProject(tree.files);
  findNextRoutes(js, found);
  findExpressRoutes(js, found);
  findFastApiRoutes(py, found);
  for (const mod of js.parsed()) found.authHints.push(...jsAuthHints(mod));

  const unparsed = [...js.unparsed, ...py.unparsed];
  for (const evidence of unparsed) {
    found.warnings.push(issue("file_unreadable", "note", "Vayro could not read the syntax of this file, so its routes are missing.", evidence));
  }

  const first = new Map<string, Route>();
  const ids = new Map<string, number>();
  const routes = found.routes.map((raw): Route => {
    const where = raw.evidence[0];
    const ambiguities = merge(raw.ambiguities);
    const blocked = () => ambiguities.some((item) => item.severity === "blocks");
    const placeholders = [...raw.path.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]);
    if (!blocked() && (!VALID_PATH.test(raw.path) || new Set(placeholders).size !== placeholders.length ||
        placeholders.includes("body") || raw.path.split("/").some((part) => /^(?:\.|%2e){1,2}$/i.test(part)) || raw.path.length > 2048)) {
      ambiguities.push(issue("unsupported_path", "blocks", "This path has characters or names a Vayro tool cannot use.", where));
    }
    const base = `${raw.app} ${raw.method} ${raw.path}`;
    const shape = `${raw.app} ${raw.method} ${raw.path.replace(/\{[^{}]+\}/g, "{}")}`;
    const count = (ids.get(base) ?? 0) + 1;
    ids.set(base, count);
    const earlier = first.get(shape);
    if (!blocked() && earlier) {
      ambiguities.push(issue("duplicate_route", "blocks", "An earlier route already answers this method and path.", where, earlier.evidence[0]));
    }
    const route: Route = {
      ...raw, ambiguities,
      id: count === 1 ? base : `${base} #${count}`,
      name: toolName(raw, raw.name),
      effect: defaultEffect(raw.method, raw.path, raw.name),
      draftable: !blocked(),
    };
    if (route.draftable) first.set(shape, route);
    return route;
  });

  const hints = new Map(found.authHints.map((hint) => [`${hint.file}:${hint.line}:${hint.what}`, hint]));
  return {
    apps: found.apps.map((app) => ({ ...app, routes: routes.filter((route) => route.app === app.id).length })),
    routes,
    warnings: found.warnings,
    authHints: [...hints.values()],
    complete: tree.complete && unparsed.length === 0,
    filesScanned: tree.files.size,
    skipped: tree.skipped,
  };
}

import { createHash } from "node:crypto";
import type { Auth, Effect, Issue, Parameter, Tool, Validation } from "../../../core/src/types";
import { validateConfig } from "../../../core/src/validate";
import type { Discovery, Route } from "./types";

/** The owner's decision about one route. Anything left out keeps the scanned value. */
export type RouteChoice = {
  id: string;
  /** Off unless set to true here. */
  enabled?: boolean;
  name?: string;
  title?: string;
  description?: string;
  effect?: Effect;
  /** Replaces the scanned parameters. Required to enable a route with a "review" ambiguity. */
  parameters?: Parameter[];
};
export type DraftChoices = {
  name: string;
  /** Always chosen by the owner. The scan never suggests one. */
  baseUrl: string;
  auth: Auth;
  routes: RouteChoice[];
};

const words = (text: string) => text
  .replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);
const fit = (text: string, max: number, key: string) => (text.length <= max ? text : `${text.slice(0, max - 9)}_${hash(key)}`);

export function toolName(route: Pick<Route, "method" | "path">, name?: string): string {
  const key = `${route.method} ${route.path}`;
  const given = name ? name.replace(/[^A-Za-z0-9_-]+/g, "_") : "";
  const path = route.path.split("/").filter(Boolean).map((part) => (/^\{.*\}$/.test(part) ? `by_${words(part)}` : words(part))).join("_");
  return fit(given || [route.method.toLowerCase(), path].filter(Boolean).join("_"), 64, key);
}

const DESTRUCTIVE = /(?:^|_)(?:delete|remove|destroy|purge|erase|wipe|revoke|cancel|refund|terminate)(?:_|$)/;
const CHANGES = /(?:^|_)(?:create|update|add|set|send|reset|logout|signout|approve|reject|trigger|run|execute|disable|enable|publish|unsubscribe|sync|cron)(?:_|$)/;
export function defaultEffect(method: Tool["method"], path: string, name = ""): Effect {
  const text = `${words(path.replace(/\{[^}]*\}/g, ""))}_${words(name)}`;
  if (method === "DELETE" || DESTRUCTIVE.test(text)) return method === "GET" ? "write" : "destructive";
  return method === "GET" && !CHANGES.test(text) ? "read" : "write";
}

function toolId(route: Route): string {
  const readable = `${route.method.toLowerCase()}.${route.path.split("/").filter(Boolean).map((part) => part.replace(/[^A-Za-z0-9_-]+/g, "_")).join(".")}`;
  const plain = readable.replace(/\.$/, "");
  // Distinct paths can flatten to the same text, so anything rewritten carries a hash.
  const lossy = /[^A-Za-z0-9_\-/{}]/.test(route.path) || /__/.test(plain);
  return lossy ? `${plain.slice(0, 118)}.${hash(`${route.method} ${route.path}`)}` : fit(plain, 128, `${route.method} ${route.path}`);
}

/**
 * Turns reviewed routes into a validated config. Every tool is off unless the
 * owner turned it on, and nothing is guessed about the base URL or sign-in.
 */
export function draftConfig(discovery: Discovery, choices: DraftChoices): Validation {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const picked: { route: Route; choice: RouteChoice }[] = [];
  if (!choices.baseUrl) errors.push({ path: "upstream.baseUrl", message: "Choose the public https:// address of this API." });
  if (!choices.auth) errors.push({ path: "upstream.auth", message: "Choose how this API is authenticated: none, static or passthrough." });
  if (!choices.routes.length) errors.push({ path: "routes", message: "Choose at least one route." });

  const seen = new Set<string>();
  choices.routes.forEach((choice, i) => {
    const at = `routes[${i}]`;
    const route = discovery.routes.find((item) => item.id === choice.id);
    if (!route) errors.push({ path: at, message: "This route is not in the scan. Scan again and choose from the new list." });
    else if (seen.has(route.id)) errors.push({ path: at, message: "This route is listed twice." });
    else if (!route.draftable) {
      const reason = route.ambiguities.find((item) => item.severity === "blocks");
      errors.push({ path: at, message: `This route cannot become a tool. ${reason?.message ?? ""}`.trim() });
    } else {
      const open = route.ambiguities.find((item) => item.severity === "review");
      if (choice.enabled === true && open && !choice.parameters) {
        errors.push({ path: `${at}.parameters`, message: `Check and supply the parameters before turning this on. ${open.message}` });
      }
      picked.push({ route, choice });
    }
    seen.add(choice.id);
  });
  if (new Set(picked.map(({ route }) => route.app)).size > 1) {
    errors.push({ path: "routes", message: "These routes come from different apps. Make one config for each app, because each has its own base URL." });
  }
  if (errors.length) return { ok: false, errors };

  const chosen = new Set(picked.flatMap(({ choice }) => choice.name ?? []));
  const used = new Set<string>();
  const tools = picked.map(({ route, choice }, i): Tool => {
    let name = choice.name ?? route.name;
    if (choice.name === undefined && (used.has(name) || chosen.has(name))) {
      name = `${name.slice(0, 55)}_${hash(`${route.method} ${route.path}`)}`;
      warnings.push({ path: `tools[${i}].name`, message: "Another tool has the same name, so this one was changed." });
    }
    used.add(name);
    const label = name.replace(/[_-]+/g, " ").trim() || name;
    if (choice.description === undefined) {
      warnings.push({ path: `tools[${i}].description`, message: route.description ? "Taken from the source code. Check that it suits an assistant." : "No description was found. Write one before turning this tool on." });
    }
    for (const { severity, message, evidence } of route.ambiguities) {
      if (severity === "review" && choice.parameters) continue;
      const [first] = evidence;
      warnings.push({ path: `tools[${i}]`, message: first ? `${message} (${first.file}:${first.line})` : message });
    }
    return {
      id: toolId(route), name,
      title: choice.title ?? label[0].toUpperCase() + label.slice(1),
      description: choice.description ?? route.description ?? `${route.method} ${route.path}`,
      method: route.method, path: route.path,
      parameters: choice.parameters ?? route.parameters,
      effect: choice.effect ?? route.effect,
      enabled: choice.enabled === true,
    };
  });
  const result = validateConfig({ version: 1, name: choices.name, upstream: { baseUrl: choices.baseUrl, auth: choices.auth }, tools });
  return result.ok ? { ...result, warnings: [...warnings, ...result.warnings] } : result;
}

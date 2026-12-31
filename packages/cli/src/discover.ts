import { lstatSync } from "node:fs";
import { basename } from "node:path";
import { discoverRoutes, draftConfig, type Discovery } from "./discovery";
import { openapiNext } from "./commands";
import { accept, loadConfig } from "./config";
import { command, refuseNewConfig, refuseWideScan, type Context } from "./context";
import { writeNew } from "./files";
import { configNext, IDENTITY_QUESTION } from "./next";
import { findOpenApi, type OpenApiFile } from "./openapi";
import { shellQuote } from "./safe";
import { CliError, EXIT, type Next, type Outcome } from "./types";

type Options = { draft: boolean; app?: string; baseUrl?: string; auth?: string; name?: string };

/** Routes that can go in a draft as they are. */
export const draftable = (routes: Discovery["routes"]) =>
  routes.filter(r => r.draftable && !r.ambiguities.some(a => a.severity === "review"));

export async function discover(context: Context, options: Options): Promise<Outcome> {
  const { draft, app, baseUrl, auth, name } = options;
  if (!draft && [baseUrl, auth, name].some(v => v !== undefined)) {
    throw new CliError("usage", "Use --draft with --base-url, --auth and --name.", EXIT.invalid);
  }
  refuseWideScan(context);
  const scan = discoverRoutes(context.io.cwd);
  const warnings = scan.warnings.map(w => w.message);
  if (!scan.complete) warnings.unshift("Incomplete scan. Some routes may be missing.");
  if (app !== undefined && !scan.apps.some(a => a.id === app)) {
    throw new CliError("unknown_app", "Choose an app ID from vayro discover.", EXIT.invalid);
  }
  const routes = scan.routes.filter(r => app === undefined || r.app === app);
  const openapi = findOpenApi(context.io.cwd);
  const data = { ...scan, routes, openapi };
  if (!routes.length) warnings.push("No supported routes found. The scan reads Next.js App Router, Express and FastAPI only.");
  if (!draft) return { ok: true, state: "scanned", warnings, data: { ...data, ...templateFor(scan, openapi) }, next: await scanNext(context, scan, openapi, app) };
  if (!scan.complete || (!app && scan.apps.length !== 1) || !baseUrl || !name || !["none", "bearer"].includes(auth ?? "")) {
    throw new CliError("draft_options", "A draft requires a complete scan, one app (--app for multiple), --name, --base-url and --auth none|bearer.", EXIT.invalid,
      { warnings, data, next: sourceNext(context, scan, [], app) });
  }
  // An existing file is reported as such by the write below.
  if (!lstatSync(context.file, { throwIfNoEntry: false })) refuseNewConfig(context);
  const selected = draftable(routes);
  if (selected.length !== routes.length) warnings.push("Routes with blockers or unresolved inputs were omitted from the draft.");
  if (!selected.length) {
    throw new CliError("no_routes", "No routes are ready to draft.", EXIT.invalid, { warnings, data, next: sourceNext(context, { ...scan, routes: [] }, openapi) });
  }
  const result = draftConfig(scan, {
    name, baseUrl, routes: selected.map(({ id }) => ({ id })),
    auth: auth === "none" ? { mode: "none" } : {
      mode: "static", header: "Authorization", scheme: "Bearer", secretRef: "API_TOKEN",
    },
  });
  const loaded = await accept(context.io.core, result, "Discovered routes");
  writeNew(context.file, `${JSON.stringify(loaded.config, null, 2)}\n`);
  return { ok: true, state: "drafted", warnings: [...warnings, ...loaded.warnings],
    data: { ...data, file: context.file, drafted: selected.length },
    next: configNext(context, loaded) };
}

/** A config that is already here decides the next step. Otherwise it is where a new one would come from. */
async function scanNext(context: Context, scan: Discovery, openapi: OpenApiFile[], app?: string): Promise<Next> {
  if (!lstatSync(context.file, { throwIfNoEntry: false })) return sourceNext(context, scan, openapi, app);
  const loaded = await loadConfig(context.io.core, context.file).catch(() => null);
  return loaded ? configNext(context, loaded)
    : { action: "edit_config", message: `${context.file} is not valid. Fix it, then check it again.`, resume: command(context, "preview") };
}

/**
 * How to make the first config. An OpenAPI file wins, because it has inputs and descriptions that a
 * scan of the code cannot see.
 */
export function sourceNext(context: Context, scan: Discovery, openapi: OpenApiFile[], app?: string): Next {
  if (openapi.length === 1) return openapiNext(context, openapi[0].file, openapi[0].address);
  if (openapi.length) return severalNext(context, openapi);
  const routes = draftable(scan.routes.filter((route) => app === undefined || route.app === app));
  if (!routes.length) return byHandNext(context);
  if (!scan.complete) return {
    action: "review", message: "The scan is incomplete, so it cannot be drafted. Read the warnings, then scan the folder that holds the API.", resume: command(context, "discover"),
  };
  const several = app === undefined && scan.apps.length > 1;
  const reads = routes.some(({ effect }) => effect === "read");
  const flag = several ? " --app <id>" : app === undefined ? "" : ` --app ${shellQuote(app)}`;
  return {
    action: "ask_person",
    message: `${routes.length} route${routes.length === 1 ? "" : "s"} can be drafted, with every tool off.${reads ? "" : " None of them looks like a read, so tell the person that first."} Start with --auth none. Use --auth bearer only if the person says everyone may see one shared account's data. For a customer's own key or OAuth, use --auth none, then set upstream.auth in the file before turning on a tool.`,
    ask: `${several ? `Which app is it: ${scan.apps.map(({ id }) => id).join(", ")}? ` : ""}What is the public https:// address of this API? ${IDENTITY_QUESTION}`,
    resume: command(context, `discover --draft${flag} --name ${shellQuote(suggestedName(context))} --base-url <https-address> --auth <none|bearer>`),
  };
}

/**
 * Nothing here can be drafted, which says nothing about whether there is an API: the scan knows three frameworks.
 * The assistant can read the code, so it writes the one tool itself. Asking the owner for a spec comes last.
 */
function byHandNext(context: Context): Next {
  return {
    action: "edit_config",
    message: `The scan found no route it can draft. It knows only Next.js App Router, Express and FastAPI, so read the code yourself. Find where the app answers HTTP requests, read the whole handler of one GET route that returns JSON, and write ${context.file} for that one read, starting from data.template. Keep "enabled" false. No OpenAPI file is needed, so do not write one or ask for one. Copy the method, path and inputs from the code and never invent a route. ` +
      `If the API is in another folder, run setup there. If this app has no such route, or it works only on localhost or only with the website's login cookie, tell the person and stop. If the code is not on this computer, the person can use the page in next.url: under "Import or enter API details" it takes an OpenAPI file, a Postman collection, a sample request or written docs.`,
    ask: `What is the public https:// address of this API? ${IDENTITY_QUESTION}`,
    url: `${context.api.origin}/projects/new`,
    resume: command(context, "preview"),
  };
}

/** A config for one read. It is not valid until every <placeholder> has been replaced, so it cannot be deployed as it is. */
export const TEMPLATE = {
  version: 1,
  name: "<name of the product>",
  upstream: { baseUrl: "<public https:// address, with any base path>", auth: { mode: "<none, static, userKey or passthrough>" } },
  tools: [{
    id: "<id that never changes, such as bookings.get>", name: "<name such as get_booking>", title: "<short title>",
    description: "<what comes back, and what is left out>",
    method: "GET", path: "<path from the code, such as /bookings/{id}>",
    parameters: [{ name: "<name>", in: "<path or query>", required: true, schema: { type: "string" }, description: "<what to put here>" }],
    effect: "read", enabled: false,
  }],
};
/** Sent only when it is the next step, together with byHandNext. */
export const templateFor = (scan: Discovery, openapi: OpenApiFile[]) =>
  openapi.length || draftable(scan.routes).length ? {} : { template: TEMPLATE };

/** Another service's document can be here too, so the first one found is not taken for the right one. */
const severalNext = (context: Context, openapi: OpenApiFile[]): Next => ({
  action: "ask_person",
  message: `There are ${openapi.length} OpenAPI files here: ${openapi.map(({ file, title }) => (title ? `${file} (${title})` : file)).join(", ")}. Compare them with the code and use the one that describes this app's own API, not a service it calls. Every tool starts off.`,
  ask: `What is the public https:// address of this API? ${IDENTITY_QUESTION}`,
  resume: command(context, "init --openapi <file> --base-url <https-address>"),
});

export const suggestedName = (context: Pick<Context, "root">) => basename(context.root).replace(/^[-.\s]+/, "").slice(0, 60) || "My API";

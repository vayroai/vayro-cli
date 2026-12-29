import { lstatSync } from "node:fs";
import { basename } from "node:path";
import { discoverRoutes, draftConfig, type Discovery } from "./discovery";
import { openapiNext } from "./commands";
import { accept, loadConfig } from "./config";
import { command, type Context } from "./context";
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
  const scan = discoverRoutes(context.io.cwd);
  const warnings = scan.warnings.map(w => w.message);
  if (!scan.complete) warnings.unshift("Incomplete scan. Some routes may be missing.");
  if (app !== undefined && !scan.apps.some(a => a.id === app)) {
    throw new CliError("unknown_app", "Choose an app ID from vayro discover.", EXIT.invalid);
  }
  const routes = scan.routes.filter(r => app === undefined || r.app === app);
  const openapi = findOpenApi(context.io.cwd);
  const data = { ...scan, routes, openapi };
  if (!routes.length) warnings.push("No supported routes found. Check the framework or supply a config file.");
  if (!draft) return { ok: true, state: "scanned", warnings, data, next: await scanNext(context, scan, openapi, app) };
  if (!scan.complete || (!app && scan.apps.length !== 1) || !baseUrl || !name || !["none", "bearer"].includes(auth ?? "")) {
    throw new CliError("draft_options", "A draft requires a complete scan, one app (--app for multiple), --name, --base-url and --auth none|bearer.", EXIT.invalid,
      { warnings, data, next: sourceNext(context, scan, [], app) });
  }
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
  if (openapi.length) return openapiNext(context, openapi[0].file, openapi[0].address);
  const routes = draftable(scan.routes.filter((route) => app === undefined || route.app === app));
  if (!routes.length) return {
    action: "ask_person",
    message: "No route here can go in a draft. An OpenAPI file, or docs in Markdown, can be used instead.",
    ask: "Do you have an OpenAPI file for this API, or docs in Markdown? If the API is in another folder, which one?",
    resume: command(context, "init --openapi <file>"),
  };
  if (!scan.complete) return {
    action: "review", message: "The scan is incomplete, so it cannot be drafted. Read the warnings, then scan the folder that holds the API.", resume: command(context, "discover"),
  };
  const several = app === undefined && scan.apps.length > 1;
  const flag = several ? " --app <id>" : app === undefined ? "" : ` --app ${shellQuote(app)}`;
  return {
    action: "ask_person",
    message: `${routes.length} route${routes.length === 1 ? "" : "s"} can be drafted, with every tool off. Use --auth bearer only if everyone may share one account. For public data use --auth none. For a customer's own key or OAuth, also use --auth none, then set upstream.auth in the file before turning on a tool.`,
    ask: `${several ? `Which app is it: ${scan.apps.map(({ id }) => id).join(", ")}? ` : ""}What is the public https:// address of this API? ${IDENTITY_QUESTION}`,
    resume: command(context, `discover --draft${flag} --name ${shellQuote(suggestedName(context))} --base-url <https-address> --auth <none|bearer>`),
  };
}

export const suggestedName = (context: Pick<Context, "root">) => basename(context.root).replace(/^[-.\s]+/, "").slice(0, 60) || "My API";

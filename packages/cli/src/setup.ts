import { lstatSync } from "node:fs";
import { join } from "node:path";
import { authHeaderProblem, publicUrlProblem } from "../../core/src/validate";
import type { Auth, Config, Tool, ToolDiff, Validation } from "../../core/src/types";
import { accept, describe, loadConfig, parseStructured, placeholder, type Loaded } from "./config";
import { command, earlierAttempt, findAccess, isOverdue, isWaiting, linkFields, refuseTaken, refuseWideScan, RESTORE, type Context } from "./context";
import { deploy, expiredWarning, overdue, pending } from "./deploy";
import { draftable, sourceNext, suggestedName, templateFor } from "./discover";
import { discoverRoutes, draftConfig, type Discovery } from "./discovery";
import { editConfig, rawTools } from "./edit";
import { readLink, readUnlinked, writeNew, type Link } from "./files";
import { configNext, connection, connectNext, identity, listTools, nothingOn, placeholderAddress, stageOf } from "./next";
import { findOpenApi, type OpenApiFile } from "./openapi";
import { render } from "./render";
import { parseSelection, terminal } from "./review";
import { isId, isObject } from "./safe";
import { CliError, EXIT, type Next, type Outcome, type Output } from "./types";

/**
 * One command for the whole first install. A person at a terminal is guided through it. Anyone else gets
 * the current state and the one next step, and is never prompted. Both work out where the project is from
 * the files each time, so it can stop anywhere and carry on later.
 */
export async function setup(context: Context, options: { tools?: string }): Promise<Outcome> {
  if (options.tools !== undefined) return chooseTools(context, options.tools);
  return context.interactive ? guide(context) : where(context);
}

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const CHANGED = "The config has changed since approval was requested. The approval covers the earlier version. To send this one instead, run deploy again.";

/** Where this directory is, read from local files only. */
async function where(context: Context): Promise<Outcome> {
  const attempt = earlierAttempt(context);
  const loaded = exists(context.file) ? await loadConfig(context.io.core, context.file) : null;
  if (attempt?.deployment) {
    return {
      ok: true, state: "link_missing", projectId: attempt.deployment.projectId, revision: attempt.deployment.revision, endpoint: attempt.deployment.endpoint,
      next: { action: "run_command", message: "The release is live. Save its link in this directory.", resume: command(context, "deploy --resume") },
    };
  }
  if (isWaiting(context, attempt)) return pending(context, attempt, loaded?.digest === attempt.digest ? [] : [CHANGED]);
  if (isOverdue(context, attempt)) return overdue(context, attempt);
  const link = readLink(context.root, context.api.origin);
  if (link) return linked(context, link, loaded);
  const expired = expiredWarning(context, attempt);
  if (!loaded) {
    refuseWideScan(context);
    const scan = discoverRoutes(context.io.cwd);
    const openapi = findOpenApi(context.io.cwd);
    return {
      ok: true, state: "no_config", next: sourceNext(context, scan, openapi),
      warnings: [...expired, ...(scan.complete ? [] : ["Incomplete scan. Some routes may be missing."]), ...scan.warnings.map(({ message }) => message)],
      data: { openapi, apps: scan.apps, authHints: scan.authHints, routes: scan.routes.length, draftable: draftable(scan.routes).length, ...templateFor(scan, openapi) },
    };
  }
  return { ok: true, state: stageOf(context, loaded, false), warnings: [...expired, ...loaded.warnings], data: { file: context.file, ...describe(loaded) }, next: configNext(context, loaded, false) };
}

function live(context: Context, link: Link, loaded: Loaded | null): Outcome {
  const connect = connection(context, link.projectId, link.endpoint, loaded?.config ?? null);
  return {
    ok: true, state: "deployed", ...linkFields(link), warnings: loaded?.warnings ?? [], data: { connect }, next: connectNext(connect),
  };
}

/** Nothing has been asked for yet, so the person hears what is here before anything changes. */
function linked(context: Context, link: Link, loaded: Loaded | null): Outcome {
  const outcome = live(context, link, loaded);
  return {
    ...outcome,
    next: {
      action: "ask_person", url: outcome.next!.url,
      message: `Stop and tell the person: this folder is already linked to a live project, ${link.projectId}. Change nothing until they answer. To connect a client, use next.url and data.connect. To change the server, ${loaded ? "" : `get its config first. ${RESTORE} Then `}edit ${context.file} and show them ${command(context, "deploy --dry-run")}. A later deploy can go live without another approval. For a different API, use its own folder.`,
      ask: `This folder already has a live server at ${link.endpoint}. Do you want to connect a client to it, or change it?`,
    },
  };
}

/** Records the person's choice: these tools on, every other tool off. */
async function chooseTools(context: Context, list: string): Promise<Outcome> {
  const loaded = await loadConfig(context.io.core, context.file);
  if (readLink(context.root, context.api.origin)) {
    throw new CliError("already_deployed", `This project is live, and --tools would turn off every tool it does not name. Set "enabled" in ${context.file} instead.`, EXIT.invalid, {
      next: { action: "edit_config", message: "Change only the tools the person asked about, then compare with the live release.", resume: command(context, "deploy --dry-run") },
    });
  }
  refuseTaken(context);
  const names = list.split(",").map((name) => name.trim()).filter(Boolean);
  const { tools } = loaded.config;
  const unknown = names.filter((name) => !tools.some((tool) => tool.name === name || tool.id === name));
  if (!names.length || unknown.length) {
    throw new CliError("unknown_tool", `${unknown.length ? `No tool is called ${unknown.join(", ")}.` : "--tools needs at least one tool name."} This config has ${listTools(tools, 20)}.`, EXIT.invalid,
      { next: configNext(context, { ...loaded, config: { ...loaded.config, tools: tools.map((tool) => ({ ...tool, enabled: false })) } }, false) });
  }
  const chosen = tools.filter((tool) => names.includes(tool.name) || names.includes(tool.id));
  await keepOrDrop(context, tools, chosen);
  const saved = await turnOn(context, loaded, chosen);
  const changing = chosen.filter((tool) => tool.effect !== "read");
  return {
    ok: true, state: "tools_chosen", data: { file: context.file, ...describe(saved) },
    warnings: [
      ...saved.warnings,
      ...changing.map((tool) => `${tool.name} can change data. Keep it on only if the person asked for this tool by name.`),
    ],
    next: configNext(context, saved, false),
  };
}

/** Someone may have turned on a tool this would turn off. The person decides, and an assistant is refused. */
async function keepOrDrop(context: Context, tools: Tool[], chosen: Tool[]): Promise<void> {
  const on = tools.filter((tool) => tool.enabled);
  const dropped = on.filter((tool) => !chosen.includes(tool));
  if (!dropped.length) return;
  const names = dropped.map(({ name }) => name).join(", ");
  const keep: Next = {
    action: "ask_person",
    message: `Someone turned on ${names}, and this would turn ${dropped.length === 1 ? "it" : "them"} off. The command below keeps ${dropped.length === 1 ? "it" : "them"} on. If the person wants ${dropped.length === 1 ? "it" : "them"} off, set "enabled" to false there in ${context.file}, then run ${context.retry} again.`,
    ask: `Should ${names} stay on?`,
    resume: command(context, `setup --tools ${[...chosen, ...dropped].map(({ name }) => name).join(",")}`),
  };
  if (!context.interactive) {
    throw new CliError("confirmation_required", `This would turn off ${names}, which someone turned on. Nothing was changed.`, EXIT.approval, { state: "confirmation_required", next: keep });
  }
  const stop = () => new CliError("cancelled", "Stopped. Nothing was changed.", EXIT.failed, { state: "stopped", next: keep });
  if (!await terminal(context, stop).yes(`This turns off ${names}, which someone turned on. Go on?`)) throw stop();
}

async function turnOn(context: Context, { config }: Loaded, chosen: Tool[]): Promise<Loaded> {
  const at = rawTools(context);
  const ids = new Set(chosen.map(({ id }) => id));
  const saved = await editConfig(context, config.tools.filter((tool) => tool.enabled !== ids.has(tool.id))
    .map((tool) => ({ path: ["tools", at.get(tool.id)!, "enabled"], value: ids.has(tool.id) })));
  context.store.rememberChoice(context.file, [...ids]);
  return saved;
}

type Terminal = ReturnType<typeof terminal>;
const stopped = (context: Context, message: string) => new CliError("cancelled", `${message} Nothing was published.`, EXIT.failed, {
  state: "stopped", next: { action: "run_command", message: "Carry on from here.", resume: command(context, "setup") },
});

/** The same steps with questions. Everything answered is in the config file, so stopping loses at most one answer. */
async function guide(context: Context): Promise<Outcome> {
  const term = terminal(context, () => stopped(context, "Setup stopped."));
  const { say, yes } = term;
  say("Vayro setup");
  say("You can stop at any time with Ctrl+C and run this again to carry on.");
  say();

  const attempt = earlierAttempt(context);
  const current = exists(context.file) ? await loadConfig(context.io.core, context.file) : null;
  const wait = { dryRun: false, resume: true, open: false };
  if (attempt?.deployment) return deploy(context, wait);
  if (isWaiting(context, attempt)) {
    const same = current?.digest === attempt.digest;
    say("A deploy is waiting for the owner's approval.");
    say(`  Open ${attempt.device!.url}`);
    say(`  Check that the page shows this code: ${attempt.device!.userCode}`);
    if (!same) say(`  ${CHANGED}`);
    if (await yes("Wait for the answer now?")) return deploy(context, wait);
    if (same || !current) return pending(context, attempt, same ? [] : [CHANGED]);
  }
  const link = readLink(context.root, context.api.origin);
  if (link) return update(context, term, link, current);

  let loaded = current ?? await create(context, term);
  if (!loaded) return where(context);
  if (current) say(`Using ${context.file}: ${loaded.config.name}, ${loaded.config.upstream.baseUrl}.`);

  const on = loaded.config.tools.filter((tool) => tool.enabled);
  if (on.length && current) say(`Tools that are on: ${listTools(on, 20)}. ${loaded.config.tools.length - on.length} off.`);
  if (!on.length || (current && !await yes("Keep this choice of tools?"))) loaded = await pick(context, term, loaded);
  else context.store.rememberChoice(context.file, on.map(({ id }) => id));
  loaded = await describeTools(context, term, loaded);
  while (placeholderAddress(loaded.config.upstream.baseUrl)) {
    say(`${loaded.config.upstream.baseUrl} is a placeholder address.`);
    const baseUrl = await address(term, null);
    loaded = await editConfig(context, [{ path: ["upstream", "baseUrl"], value: baseUrl }]);
  }
  // Only a reviewed query can still need a description here, and that takes a new import.
  if (stageOf(context, loaded, false) !== "ready_to_deploy") return where(context);

  say();
  say("This is what will be published");
  context.io.stdout(show(context, { ok: true, state: "previewed", warnings: loaded.warnings, data: describe(loaded) }));
  say();
  const { auth } = loaded.config.upstream;
  let project: { project?: string; expectedRevision?: number } = {};
  if (auth.mode === "passthrough") {
    say("Customers sign in to your API, so the owner sets up that sign-in in the dashboard before the first deploy.");
    say(`  ${context.api.origin}/projects/new`);
    if (!await yes("Do you have the project ID and its revision number?")) return where(context);
    project = await existingProject(term);
  }
  if (!await yes("Ask the owner to approve this in a browser now?")) return where(context);
  return deploy(context, { dryRun: false, resume: false, open: true, ...project });
}

const show = (context: Context, outcome: Outcome) => {
  const { exit: _exit, ...fields } = outcome;
  return render(context.redactor.deep<Output>({
    schema: "vayro.cli/1", command: "setup", ok: false, projectId: null, revision: null, endpoint: null,
    checks: [], warnings: [], error: null, next: null, ...fields,
  }));
};

/** A live project: publish local changes if the person wants to, then show how customers connect. */
async function update(context: Context, { say, yes }: Terminal, link: Link, loaded: Loaded | null): Promise<Outcome> {
  say(`This project is live at ${link.endpoint}.`);
  if (!loaded || !findAccess(context, link.projectId)) return live(context, link, loaded);
  const plan = await deploy(context, { dryRun: true, resume: false, open: false });
  const diff = plan.data?.diff as ToolDiff | null;
  if (!plan.ok || !diff || !(diff.requiresApproval || diff.added.length || diff.removed.length || diff.changed.length)) {
    say("The live tools match this config.");
    return live(context, link, loaded);
  }
  context.io.stdout(show(context, { ...plan, next: null }));
  say();
  const question = nothingOn(loaded.config)
    ? "Every tool is off. Publish this, leaving the live server with nothing to offer?" : "Publish these changes to the live server?";
  return await yes(question) ? deploy(context, { dryRun: false, resume: false, open: true }) : live(context, link, loaded);
}

type Source = { label: string; name: string; address: string | null; read: (choice: { name: string; baseUrl: string; auth: Auth }) => Validation };

function sources(context: Context, scan: Discovery, openapi: OpenApiFile[]): Source[] {
  const { core } = context.io;
  return [
    ...openapi.map(({ file, title, address, operations }): Source => ({
      label: `${file}, an OpenAPI file with ${operations} operation${operations === 1 ? "" : "s"}`, name: title ?? suggestedName(context), address,
      read: ({ baseUrl }) => {
        const document = parseStructured(readUnlinked(join(context.io.cwd, file)), file);
        return core.importOpenApi(isObject(document) ? { ...document, servers: [{ url: baseUrl }] } : document);
      },
    })),
    ...(scan.complete ? scan.apps : []).flatMap((app): Source[] => {
      const routes = draftable(scan.routes.filter((route) => route.app === app.id));
      return routes.length ? [{
        label: `${app.id}, a ${FRAMEWORK[app.framework]} app with ${routes.length} usable route${routes.length === 1 ? "" : "s"}`,
        name: suggestedName(context), address: null,
        read: ({ name, baseUrl, auth }) => draftConfig(scan, { name, baseUrl, auth, routes: routes.map(({ id }) => ({ id })) }),
      }] : [];
    }),
  ];
}
const FRAMEWORK = { nextjs: "Next.js", fastapi: "FastAPI", express: "Express" };

/** Writes the first config with every tool off, or returns null when there is nothing here to make one from. */
async function create(context: Context, term: Terminal): Promise<Loaded | null> {
  const { say, line, yes } = term;
  refuseWideScan(context);
  const scan = discoverRoutes(context.io.cwd);
  const found = sources(context, scan, findOpenApi(context.io.cwd));
  for (const { message } of scan.warnings) say(`Warning: ${message}`);
  if (!found.length) {
    say("No OpenAPI file or usable route was found in this folder.");
    return null;
  }
  say("Found");
  found.forEach(({ label }, i) => say(`  ${i + 1}. ${label}`));
  let source = found[0];
  if (found.length === 1) {
    if (!await yes("Use this?")) return null;
  } else {
    for (;;) {
      const choice = parseSelection(await line("Which one? Type its number:"), found.length);
      if (choice?.length !== 1) continue;
      source = found[choice[0]];
      break;
    }
  }
  say();
  const name = await line(`Name for the server (Enter for "${source.name}"):`) || source.name;
  const baseUrl = await address(term, source.address);
  const auth = await chooseAuth(context, term);

  const result = source.read({ name, baseUrl, auth });
  const drafted = await accept(context.io.core, result, source.label);
  const config: Config = {
    ...drafted.config, name, upstream: { baseUrl: drafted.config.upstream.baseUrl, auth },
    tools: drafted.config.tools.map((tool) => ({ ...tool, enabled: false })),
  };
  await accept(context.io.core, context.io.core.validateConfig(config), "The new config");
  writeNew(context.file, `${JSON.stringify(config, null, 2)}\n`);
  say(`Created ${context.file} with every tool off.`);
  for (const warning of drafted.warnings) if (!warning.startsWith("tools: ")) say(`Warning: ${warning}`);
  return loadConfig(context.io.core, context.file);
}

async function address({ say, line }: Terminal, known: string | null): Promise<string> {
  const usable = known && !publicUrlProblem(known) && !placeholderAddress(known) ? known : null;
  for (;;) {
    const answer = await line(usable ? `Public address of the API (Enter for ${usable}):` : "Public address of the API, such as https://api.yourcompany.com:") || usable;
    const problem = answer ? publicUrlProblem(answer) : "Vayro calls the API from the internet, so it needs a public https:// address.";
    if (!problem && !placeholderAddress(answer!)) return answer!;
    say(`  ${problem ?? "That is a placeholder address."}`);
  }
}

async function chooseAuth(context: Context, { say, line, yes }: Terminal): Promise<Auth> {
  say();
  say("How does the API know whose data to return?");
  say("  1. It does not. The data is public");
  say("  2. One shared account. Everyone who connects sees the same data");
  say("  3. Each customer has their own API key");
  say("  4. Each customer signs in with OAuth");
  say("  5. Something else, or not sure");
  for (;;) {
    switch (await line("Type a number:")) {
      case "1": return { mode: "none" };
      case "2":
        say("Warning: everyone who connects will act as this one account and see the same data. Use a test account with the least access that works, never an admin key.");
        if (!await yes("Is it right for everyone who connects to see that account's data?")) break;
        return { mode: "static", ...await credential(line, say), secretRef: "API_TOKEN" };
      case "3":
        say("Each person will add their own key on a Vayro page. This may not be enabled on your account. If it is not, deploy says so and publishes nothing.");
        return { mode: "userKey", ...await credential(line, say) };
      case "4": {
        say("The owner sets up this sign-in in the Vayro dashboard before the first deploy.");
        for (;;) {
          const issuer = await line("Address of the API's OAuth issuer:");
          const problem = publicUrlProblem(issuer);
          if (!problem) return { mode: "passthrough", issuer };
          say(`  ${problem}`);
        }
      }
      case "5":
        throw stopped(context, "Find out how the API decides whose data to return before going on. The wrong answer could show one customer another customer's data.");
      default:
    }
  }
}

/** Only the header's name. The credential itself is entered on the approval page. */
async function credential(line: Terminal["line"], say: Terminal["say"]): Promise<{ header: string; scheme?: string }> {
  say("Do not type the key here. Only the name of the header is needed.");
  for (;;) {
    const header = await line("Header the key is sent in (Enter for Authorization: Bearer):");
    if (!header) return { header: "Authorization", scheme: "Bearer" };
    // A key can pass as a header name, and the config file is meant to be committed.
    if (header.length > 40 || /^(?:sk|pk|rk|key|vmg|atk|vyr|gh[a-z]|eyj)[-_a-z]*[-_0-9]/i.test(header) || /\d{4}/.test(header)) {
      say("  That looks like a key, not a header name. It was not saved. If it is a real key, replace it.");
      continue;
    }
    const problem = authHeaderProblem(header);
    if (!problem) return header.toLowerCase() === "authorization" ? { header, scheme: "Bearer" } : { header };
    say(`  ${problem}`);
  }
}

async function pick(context: Context, { say, line, yes }: Terminal, loaded: Loaded): Promise<Loaded> {
  const { tools, upstream } = loaded.config;
  const reads = tools.filter((tool) => tool.effect === "read");
  const listed = [...reads, ...tools.filter((tool) => tool.effect !== "read")];
  const print = (tool: Tool, number: number) => say(`  ${number}. ${tool.name}  ${tool.method} ${tool.path}${placeholder(tool) ? "" : `  ${tool.description.slice(0, 100)}`}`);
  say();
  say(reads.length ? "These only read" : "No tool here only reads");
  reads.forEach((tool, i) => print(tool, i + 1));
  if (listed.length > reads.length) say("These CHANGE data. Leave them off unless you need one");
  listed.slice(reads.length).forEach((tool, i) => print(tool, reads.length + i + 1));
  for (;;) {
    const answer = parseSelection(await line("Numbers to turn on, such as 1 or 1,3. One read is a good start:"), listed.length);
    if (!answer) continue;
    const chosen: Tool[] = [];
    for (const index of answer) {
      const tool = listed[index];
      if (tool.effect === "read" || await yes(`${tool.name} can ${tool.effect === "destructive" ? "delete or cancel things" : "change data"}. Turn it on anyway?`)) chosen.push(tool);
    }
    if (!chosen.length) continue;
    say(identity(upstream.auth));
    if (!await yes("Is that right for the people who will connect?")) {
      throw stopped(context, `No tool was turned on. Change upstream.auth in ${context.file} first.`);
    }
    return turnOn(context, loaded, chosen);
  }
}

async function describeTools(context: Context, { say, line }: Terminal, start: Loaded): Promise<Loaded> {
  let loaded = start;
  for (const { id } of start.config.tools) {
    for (;;) {
      const tool = loaded.config.tools.find((item) => item.id === id)!;
      if (!tool.enabled || !placeholder(tool) || "graphql" in tool) break;
      const value = await line(`What does ${tool.name} (${tool.method} ${tool.path}) return? One sentence, for the assistant:`);
      if (!value) continue;
      try {
        loaded = await editConfig(context, [{ path: ["tools", rawTools(context).get(id)!, "description"], value }]);
      } catch (error) {
        if (!(error instanceof CliError) || error.code !== "invalid_config") throw error;
        say(`  ${error.message}`);
      }
    }
  }
  return loaded;
}

async function existingProject({ line }: Terminal): Promise<{ project: string; expectedRevision: number }> {
  let project = "", revision = "";
  while (!isId(project)) project = await line("Project ID:");
  while (!/^\d{1,9}$/.test(revision)) revision = await line("Revision number:");
  return { project, expectedRevision: Number(revision) };
}

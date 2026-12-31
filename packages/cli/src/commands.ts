import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, resolve } from "node:path";
import sample from "../../core/fixtures/bookings.json";
import type { Check } from "../../core/src/protocol";
import { accept, describe, issueText, loadConfig, parseStructured, placeholder, type Loaded } from "./config";
import { authorised, command, explainConflict, findAccess, isLinked, isOverdue, isWaiting, linkFields, refuseNewConfig, requireAccess, requireLink, type Context } from "./context";
import { overdue, pending, recordDeployment, resolveRevision } from "./deploy";
import { readInput, readLink, writeAtomic } from "./files";
import { configNext, connection, connectNext, IDENTITY_QUESTION, needsPerson, nothingOn, placeholderAddress, readNext, stageOf } from "./next";
import { isObject, shellQuote } from "./safe";
import { CliError, EXIT, type Next, type Outcome } from "./types";

export async function init(context: Context, options: { config?: string; openapi?: string; baseUrl?: string; sample: boolean; force: boolean }): Promise<Outcome> {
  const { core } = context.io;
  const sources = [options.config, options.openapi, options.sample || undefined].filter((source) => source !== undefined);
  if (sources.length > 1) throw new CliError("usage", "Use only one of --config, --openapi and --sample.", EXIT.invalid);
  const exists = lstatSync(context.file, { throwIfNoEntry: false }) !== undefined;
  if (options.baseUrl !== undefined && options.openapi === undefined) throw new CliError("usage", "--base-url goes with --openapi.", EXIT.invalid);
  if (exists && sources.length === 0) {
    const loaded = await loadConfig(core, context.file);
    return { ok: true, state: "valid", warnings: loaded.warnings, data: { file: context.file, created: false, ...describe(loaded) }, next: configNext(context, loaded) };
  }
  if (!sources.length) {
    throw new CliError("no_source", `There is no ${basename(context.file)} here to check, and init does not make one up. Nothing was written. Run setup to start from the API's own code. For a sample to look at, use init --sample.`, EXIT.invalid, {
      next: { action: "run_command", message: "See what is in this folder and what to do first.", resume: command(context, "setup") },
    });
  }
  if (exists && !options.force) throw new CliError("file_exists", `${context.file} already exists. Use --force to replace it.`, EXIT.invalid);
  if (!options.force) refuseNewConfig(context);

  const source = options.config ?? options.openapi;
  if (source && /^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
    throw new CliError("usage", "Pass a local file. Download the document first; the CLI does not fetch URLs.", EXIT.invalid);
  }
  let input: unknown = sample;
  if (source) {
    const path = resolve(context.io.cwd, source);
    input = parseStructured(readInput(path), path);
  }
  if (options.baseUrl !== undefined && isObject(input)) input = { ...input, servers: [{ url: options.baseUrl }] };
  const result = options.openapi ? core.importOpenApi(input) : core.validateConfig(input);
  if (!result.ok && options.openapi && result.errors[0].path.startsWith("#/servers")) {
    throw new CliError("invalid_config", `${source} does not give a usable API address. ${result.errors[0].message}`, EXIT.invalid, {
      data: { issues: result.errors }, next: openapiNext(context, options.openapi, null),
    });
  }
  let loaded = await accept(core, result, source ?? "The sample config");
  const warnings: string[] = [];
  if (options.openapi) {
    // A document says what the API can do, not what the owner wants an assistant to have. A new version of it keeps their choice.
    const before = exists ? await loadConfig(core, context.file).then(({ config }) => config.tools, () => []) : [];
    const chosen = new Set(before.filter((tool) => tool.enabled).map(({ id }) => id));
    const tools = loaded.config.tools.map((tool) => ({ ...tool, enabled: chosen.has(tool.id) }));
    loaded = await accept(core, core.validateConfig({ ...loaded.config, tools }), source!);
    warnings.push(...result.ok ? result.warnings.map(issueText) : []);
    const kept = tools.filter((tool) => tool.enabled).map(({ name }) => name);
    if (kept.length) warnings.push(`These tools were on before and stay on: ${kept.join(", ")}. Every other tool is off.`);
  }
  warnings.push(...loaded.warnings.filter((warning) => !warnings.includes(warning)));
  if (!source) warnings.push("This sample points at https://api.example.com, which is a placeholder. Replace baseUrl and tools before you deploy.");
  try {
    writeAtomic(context.file, `${JSON.stringify(loaded.config, null, 2)}\n`, 0o644);
  } catch {
    throw new CliError("file_unwritable", `Could not write ${context.file}.`);
  }
  return {
    ok: true, state: "initialized", warnings, data: { file: context.file, created: true, ...describe(loaded) },
    next: configNext(context, loaded),
  };
}

/** An OpenAPI file rarely says where the API lives, and never says who may see its data. */
export function openapiNext(context: Context, file: string, address: string | null): Next {
  const known = address !== null && !placeholderAddress(address);
  return {
    action: "ask_person",
    message: `Check that ${file} describes this app's own API, not a service it calls. Then import it. Every tool starts off, and the next step is to choose one read.`,
    ask: `${known ? `Is ${address} the public https:// address of this API?` : "What is the public https:// address of this API?"} ${IDENTITY_QUESTION}`,
    resume: command(context, `init --openapi ${shellQuote(file)}${known ? "" : " --base-url <https-address>"}`),
  };
}

export async function preview(context: Context): Promise<Outcome> {
  const loaded = await loadConfig(context.io.core, context.file);
  return {
    ok: true, state: "previewed", warnings: loaded.warnings, data: describe(loaded),
    next: configNext(context, loaded),
  };
}

export async function status(context: Context): Promise<Outcome> {
  const link = readLink(context.root, context.api.origin);
  const attempt = context.store.attempt(context.api.origin, context.root);
  if (attempt?.deployment) {
    return {
      ok: false, exit: EXIT.failed, state: "link_missing", projectId: attempt.deployment.projectId, revision: attempt.deployment.revision,
      endpoint: attempt.deployment.endpoint,
      next: { action: "run_command", message: "The release is live. Save its link in this directory.", resume: command(context, "deploy --resume") },
    };
  }
  if (isWaiting(context, attempt)) {
    const outcome = pending(context, attempt, []);
    return link ? { ...outcome, ...linkFields(link) } : outcome;
  }
  if (isOverdue(context, attempt)) return overdue(context, attempt);
  const loaded = await loadConfig(context.io.core, context.file).catch(() => null);
  if (!link) {
    return {
      ok: true, state: "not_deployed",
      next: loaded ? configNext(context, loaded, false) : { action: "run_command", message: "See what is missing before the first deploy.", resume: command(context, "setup") },
    };
  }
  const access = requireAccess(context, link);
  const deployment = await authorised(context, link, access, () => context.api.latest(link.projectId, access.token));
  const connect = connection(context, deployment.projectId, deployment.endpoint, loaded?.config ?? null);
  const drifted = link.revision !== undefined && link.revision !== deployment.revision;
  return {
    ok: true, state: "deployed", projectId: deployment.projectId, revision: deployment.revision, endpoint: deployment.endpoint,
    warnings: drifted ? [`The project changed outside this checkout (revision ${link.revision} to ${deployment.revision}). Review it with deploy --dry-run --expected-revision ${deployment.revision}.`] : [],
    data: { version: deployment.version, drifted, connect },
    next: drifted
      ? { action: "review", message: "Show the person what differs before anyone deploys from here.", resume: command(context, `deploy --dry-run --expected-revision ${deployment.revision}`) }
      : connectNext(connect),
  };
}

export async function test(context: Context, options: { tool?: string; arguments?: string }): Promise<Outcome> {
  let args: Record<string, unknown> | undefined;
  if (options.arguments !== undefined) {
    if (!options.tool) throw new CliError("usage", "--arguments needs --tool.", EXIT.invalid);
    let parsed: unknown;
    try {
      parsed = JSON.parse(options.arguments);
    } catch {
      parsed = null;
    }
    if (!isObject(parsed)) throw new CliError("usage", "--arguments must be a JSON object.", EXIT.invalid);
    args = parsed;
  }
  const link = requireLink(context);
  const access = requireAccess(context, link);
  context.progress("Checking the public endpoint...");
  const checks = await authorised(context, link, access, () => context.api.checks(link.projectId, access.token, {
    ...(options.tool ? { tool: options.tool } : {}), ...(args ? { arguments: args } : {}),
  }));
  const result = (name: Check["name"]) => checks.find((check) => check.name === name)?.status ?? "not_run";
  const failed = checks.some((check) => check.status === "failed") || result("discovery") !== "passed" ||
    (options.tool !== undefined && result("upstreamRead") !== "passed");
  // The local file stands in for the live release. It decides only which advice is given.
  const config = await loadConfig(context.io.core, context.file).then((loaded) => loaded.config, () => null);
  const connect = connection(context, link.projectId, link.endpoint, config);
  if (failed) {
    const skipped = options.tool !== undefined && result("discovery") === "passed" && result("upstreamRead") === "not_run";
    if (skipped) {
      const why = checks.find((check) => check.name === "upstreamRead")?.message;
      return {
        ok: false, state: "checks_failed", ...linkFields(link), checks, data: { connect },
        error: {
          code: "needs_signed_in_client",
          message: `The endpoint lists its tools, but ${options.tool} was not called.${why ? ` ${why}.` : ""} The CLI cannot act as one of the API's users, so this is not a pass and trying again will not help.`,
        },
        next: connectNext(connect),
      };
    }
    const page = `${context.api.origin}/projects/${link.projectId}`;
    return {
      ok: false, state: "checks_failed", ...linkFields(link), checks,
      error: { code: "checks_failed", message: "One or more requested checks did not pass." },
      next: result("discovery") !== "passed"
        ? { action: "run_command", message: "The endpoint does not list the deployed tools. Compare it with the live release.", resume: command(context, "status") }
        : { action: "ask_person", message: "The endpoint works, but the read failed. The API refused it or could not answer. The owner checks the stored credential in the dashboard, never in chat.", url: `${page}/auth`, resume: context.retry },
    };
  }
  const read = result("upstreamRead") === "passed";
  const personal = config !== null && needsPerson(config.upstream.auth);
  return {
    ok: true, state: read ? "checks_passed" : "discovery_passed", ...linkFields(link), checks, data: { connect },
    warnings: read ? [] : [personal
      ? "The endpoint lists its tools. Nothing was read, and test --tool cannot do it here, because each read needs a signed-in person. Test one from a connected client."
      : "No upstream read was run. Pass --tool with an enabled read tool to test one."],
    next: read || personal || !config ? connectNext(connect) : readNext(context, config) ?? connectNext(connect),
  };
}

export async function rollback(context: Context, version: number, requested?: number | "latest"): Promise<Outcome> {
  const link = requireLink(context);
  const access = requireAccess(context, link);
  const expectedRevision = await resolveRevision(context, link, access, requested);
  try {
    const deployment = await authorised(context, link, access, () => context.api.rollback(link.projectId, access.token, {
      version, expectedRevision, idempotencyKey: stableKey("rollback", context.api.origin, link.projectId, version, expectedRevision),
    }));
    recordDeployment(context, deployment);
    return {
      ok: true, state: "rolled_back", projectId: deployment.projectId, revision: deployment.revision, endpoint: deployment.endpoint,
      warnings: ["The local config file is unchanged. The next deploy publishes it again."],
      data: { version: deployment.version, ...(deployment.diff ? { diff: deployment.diff } : {}) },
      next: { action: "run_command", message: "Check that the endpoint lists the restored tools.", resume: command(context, "test") },
    };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    if (error.exit === EXIT.conflict) {
      throw await explainConflict(context, link, access, error, expectedRevision, (revision) => `rollback ${version} --expected-revision ${revision}`);
    }
    if (error.code === "approval_required" || error.code === "secret_required") {
      throw new CliError(error.code, "This rollback would widen access or needs a key, so the owner has to do it in the dashboard.", EXIT.approval, {
        ...linkFields(link), state: "approval_required",
        next: { action: "open_url", message: "Give the owner this link and stop. They finish the rollback there, so there is nothing to resume.", url: `${context.api.origin}/projects/${link.projectId}/releases` },
      }, error.status);
    }
    throw error;
  }
}

/** The same rollback from the same revision is the same operation, so a retry reuses its key. UUID-shaped. */
function stableKey(...parts: (string | number)[]): string {
  const hex = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function logout(context: Context): Promise<Outcome> {
  const { origin } = context.api;
  const link = readLink(context.root, origin);
  const warnings = context.io.env.VAYRO_TOKEN ? ["VAYRO_TOKEN is still set and was not revoked."] : [];
  const attempt = context.store.attempt(origin, context.root);
  const projectId = link?.projectId ?? attempt?.deployment?.projectId;
  if (attempt?.device && Date.parse(attempt.device.expiresAt) > context.io.now()) {
    warnings.push(`A pending approval (code ${attempt.device.userCode}) was forgotten here. Do not approve it.`);
  }
  const grant = projectId ? context.store.grant(origin, projectId) : null;
  if (projectId && grant) {
    context.redactor.add(grant.token);
    try {
      await context.api.revoke(grant.grantId, grant.token);
    } catch (error) {
      // 401 means it is already dead. Otherwise keep the only copy that can still revoke it.
      if (!(error instanceof CliError)) throw error;
      if (error.exit !== EXIT.grant) {
        throw new CliError(error.code, `The grant was not revoked, so it was kept. ${error.message}`, EXIT.failed, link ? linkFields(link) : {}, error.status);
      }
    }
    context.store.deleteGrant(origin, projectId);
  }
  context.store.deleteAttempt(origin, context.root);
  return { ok: true, state: "logged_out", ...(link ? linkFields(link) : {}), warnings, data: { revoked: grant !== null } };
}

/** Local checks only. Reports whether credentials exist, never their values. */
export async function doctor(context: Context): Promise<Outcome> {
  const diagnostics: { name: string; status: "ok" | "warning" | "failed"; message: string }[] = [];
  const run = async (name: string, check: () => Promise<["ok" | "warning", string]> | ["ok" | "warning", string]) => {
    try {
      const [state, message] = await check();
      diagnostics.push({ name, status: state, message });
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      diagnostics.push({ name, status: "failed", message: error.message });
    }
  };
  const { origin } = context.api;
  await run("cli", () => ["ok", `vayro ${context.io.version}, Node ${process.versions.node}, ${process.platform}`]);
  await run("api", () => context.io.env.VAYRO_API_ORIGIN ? ["warning", `${origin}, from VAYRO_API_ORIGIN`] : ["ok", origin]);
  let loaded: Loaded | null = null;
  await run("config", async () => {
    loaded = await loadConfig(context.io.core, context.file);
    const { config } = loaded;
    return ["ok", `${config.tools.length} tools, ${config.tools.filter((tool) => tool.enabled).length} enabled`];
  });
  await run("project", () => {
    const link = readLink(context.root, origin);
    return ["ok", link ? `Linked to ${link.projectId}` : "Not linked yet"];
  });
  await run("state", () => ["ok", context.store.inspect() === "private" ? `${context.store.dir} is private` : `${context.store.dir} does not exist yet`]);
  await run("grant", () => {
    const projectId = readLink(context.root, origin)?.projectId;
    if (context.io.env.VAYRO_TOKEN) {
      findAccess(context, projectId ?? "");
      return ["ok", "Using VAYRO_TOKEN"];
    }
    const grant = projectId ? context.store.grant(origin, projectId) : null;
    if (!grant) return [projectId ? "warning" : "ok", "None stored. Deploy requests approval in the browser."];
    return Date.parse(grant.expiresAt) > context.io.now() ? ["ok", `Stored, expires ${grant.expiresAt}`] : ["warning", `Expired ${grant.expiresAt}`];
  });
  await run("approval", () => {
    const attempt = context.store.attempt(origin, context.root);
    return attempt?.device || attempt?.deployment ? ["warning", "Unfinished. Run deploy --resume."] : ["ok", "None pending"];
  });
  const live = isLinked(context);
  const waiting = diagnostics.find((item) => item.name === "approval")?.status === "warning";
  await run("tools", () => {
    if (!loaded) return ["warning", "Not checked, because there is no valid config"];
    const { config } = loaded;
    if (nothingOn(config)) return ["warning", live ? "Every tool is off. Deploying this leaves the live server with nothing to offer" : "No tool is on yet, so there is nothing to deploy"];
    const stage = stageOf(context, loaded, live);
    if (stage === "tools_not_chosen") return ["warning", `${config.tools.filter((tool) => tool.enabled).length} tools are on. A first release starts with one read the person has chosen`];
    if (stage === "needs_description") {
      return ["warning", `Placeholder description: ${config.tools.filter((tool) => tool.enabled && placeholder(tool)).map(({ name }) => name).join(", ")}`];
    }
    return stage === "needs_address" ? ["warning", `${config.upstream.baseUrl} is a placeholder address`] : ["ok", "Chosen and described"];
  });
  const failed = diagnostics.filter((item) => item.status === "failed");
  if (failed.length) {
    return {
      ok: false, state: "problems_found", data: { diagnostics },
      error: { code: "problems_found", message: failed.map((item) => `${item.name}: ${item.message}`).join("; ") },
      next: loaded ? { action: "review", message: "Fix the failed checks above, then run this again.", resume: context.retry }
        : lstatSync(context.file, { throwIfNoEntry: false }) ? { action: "edit_config", message: `Fix ${context.file}, then run this again.`, resume: context.retry }
        : { action: "run_command", message: "There is no config here yet. See what was found and what to do first.", resume: command(context, "setup") },
    };
  }
  if (waiting) {
    return {
      ok: true, state: "healthy", data: { diagnostics },
      next: { action: "run_command", message: "An approval is unfinished. See its link and code.", resume: command(context, "status") },
    };
  }
  if (!live && nothingOn(loaded!.config)) {
    return {
      ok: false, state: "no_tools_enabled", data: { diagnostics },
      error: { code: "no_tools_enabled", message: "The local setup works, but no tool is on yet, so there is nothing to deploy." },
      next: configNext(context, loaded!, false),
    };
  }
  return {
    ok: true, state: "healthy", data: { diagnostics },
    next: stageOf(context, loaded!, live) !== "ready_to_deploy" ? configNext(context, loaded!, live)
      : live ? { action: "run_command", message: "This project is live. See the release and how customers connect.", resume: command(context, "status") }
      : { action: "run_command", message: "Show the person the address, the access and the tools before anything is sent.", resume: command(context, "preview") },
  };
}

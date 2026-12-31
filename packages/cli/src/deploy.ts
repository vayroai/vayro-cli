import { randomUUID } from "node:crypto";
import type { Deployment, TokenResponse } from "../../core/src/protocol";
import { isDefinite } from "./api";
import { describe, loadConfig, type Loaded } from "./config";
import { authorised, command, explainConflict, findAccess, requireAccess, type Access, type Context } from "./context";
import { prepareLinkDirectory, readLink, writeLink, type Link } from "./files";
import { configNext, connection, nothingOn, nothingToDeploy, placeholderAddress, testNext } from "./next";
import type { Attempt } from "./state";
import { CliError, EXIT, type Next, type Outcome } from "./types";

const DEFAULT_RESUME_SECONDS = 60;
/** An attempt with an unknown outcome keeps its idempotency key this long. */
const ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;

export type DeployOptions = { dryRun: boolean; resume: boolean; open: boolean; timeout?: number; expectedRevision?: number | "latest"; project?: string };

export async function deploy(context: Context, options: DeployOptions): Promise<Outcome> {
  if (options.resume) return resume(context, options);

  const loaded = await loadConfig(context.io.core, context.file);
  let link = targetProject(context, options.project);
  if (options.dryRun) return dryRun(context, options, loaded, link);
  // Checked again below, because an earlier approval may turn out to have published already.
  const earlier = context.store.attempt(context.api.origin, context.root);
  if (!earlier?.device && !earlier?.deployment && await isEmptyFirst(context, loaded, link)) return nothingToDeploy(context, loaded);

  prepareLinkDirectory(context.root);
  const warnings = [...loaded.warnings];
  const recovered = await recoverEarlierAttempt(context, loaded, link, options);
  if (recovered.outcome) return recovered.outcome;
  warnings.push(...recovered.warnings);
  if (recovered.link) link = recovered.link;
  if (earlier && await isEmptyFirst(context, loaded, link)) return nothingToDeploy(context, loaded);
  if (nothingOn(loaded.config)) warnings.push("Every tool is off, so the live server will have nothing to offer.");

  if (!link) {
    warnings.push(...expiredWarning(context, earlier));
    if (placeholderAddress(loaded.config.upstream.baseUrl)) {
      warnings.push(`${loaded.config.upstream.baseUrl} is a placeholder address from a sample, not a real API. The owner should deny this request.`);
    }
    if (options.expectedRevision !== undefined) {
      throw new CliError("not_deployed", "--expected-revision applies to an existing project, and this directory has none.", EXIT.invalid);
    }
    return approve(context, options, loaded, null, null, warnings);
  }
  const access = findAccess(context, link.projectId);
  const expected = await resolveRevision(context, link, access, options.expectedRevision);
  if (!access) return approve(context, options, loaded, link, expected, warnings);

  const attempt = currentAttempt(context, loaded.digest, link.projectId, expected);
  // An approval for exactly this change is already waiting on the owner.
  if (attempt.device) return approve(context, options, loaded, link, expected, warnings);
  context.store.saveAttempt(attempt);
  context.progress(`Deploying to ${link.projectId} (from revision ${expected})...`);
  try {
    const target = link;
    const deployment = await authorised(context, target, access, () => context.api.publish(target.projectId, access.token, {
      config: loaded.config, expectedRevision: expected, idempotencyKey: attempt.idempotencyKey,
    }));
    return finish(context, attempt, deployment, warnings, loaded);
  } catch (error) {
    if (error instanceof CliError && (error.code === "approval_required" || error.code === "secret_required")) {
      context.progress("This change needs the owner's approval.");
      return approve(context, options, loaded, link, expected, warnings);
    }
    if (isDefinite(error)) context.store.deleteAttempt(context.api.origin, context.root);
    if (error instanceof CliError && error.exit === EXIT.conflict) {
      throw await explainConflict(context, link, access, error, expected, (revision) => `deploy --dry-run${projectFlag(options)} --expected-revision ${revision}`);
    }
    throw error;
  }
}

/**
 * True for a first release with every tool off. The same config is allowed on a live project, because that
 * is how an owner shuts one down. A project named with --project is live only if Vayro says so.
 */
async function isEmptyFirst(context: Context, { config }: Loaded, link: Link | null): Promise<boolean> {
  if (!nothingOn(config)) return false;
  if (!link) return true;
  if (link.workspaceId) return false;
  const access = findAccess(context, link.projectId);
  if (!access) return true;
  return authorised(context, link, access, () => context.api.latest(link.projectId, access.token)).then(() => false, (error) => {
    if (error instanceof CliError && error.status === 404) return true;
    throw error;
  });
}

/** `--project` adopts a project made in the dashboard. It cannot redirect a directory that is already linked. */
function targetProject(context: Context, project: string | undefined): Link | null {
  const link = readLink(context.root, context.api.origin);
  if (!project || link?.projectId === project) return link;
  if (link) throw new CliError("project_mismatch", `This directory is linked to ${link.projectId}, not ${project}.`, EXIT.invalid);
  return { projectId: project, workspaceId: "", apiOrigin: context.api.origin, endpoint: "" };
}

/** Repeated in suggested commands until the project link exists. */
const projectFlag = (options: DeployOptions) => (options.project ? ` --project ${options.project}` : "");

async function dryRun(context: Context, options: DeployOptions, loaded: Loaded, link: Link | null): Promise<Outcome> {
  const data = describe(loaded);
  if (!link) {
    const added = loaded.config.tools.filter((tool) => tool.enabled).map((tool) => tool.id);
    const plan = { newProject: true, diff: { added, removed: [], changed: [], requiresApproval: true } };
    if (!added.length) return nothingToDeploy(context, loaded, plan);
    return { ok: true, state: "dry_run", warnings: loaded.warnings, data: { ...data, ...plan }, next: configNext(context, loaded, false) };
  }
  const access = requireAccess(context, link);
  const expected = await resolveRevision(context, link, access, options.expectedRevision);
  if (await isEmptyFirst(context, loaded, link)) return nothingToDeploy(context, loaded);
  try {
    const deployment = await authorised(context, link, access, () => context.api.publish(link.projectId, access.token, {
      config: loaded.config, expectedRevision: expected, idempotencyKey: randomUUID(), dryRun: true,
    }));
    const { diff, ...current } = deployment;
    const flag = options.expectedRevision === undefined ? "" : ` --expected-revision ${expected}`;
    const step = configNext(context, loaded, true);
    const empty = nothingOn(loaded.config);
    const next: Next = step.action === "edit_config" ? step : {
      action: "ask_person",
      message: `Show the person data.diff and deploy only if they agree.${diff?.requiresApproval ? " The owner then approves it in a browser." : " It goes live without another approval."}`,
      ask: empty ? "Every tool is off. Publish this, leaving the live server with nothing to offer?" : "Publish these changes to the live server?",
      resume: command(context, `deploy${projectFlag(options)}${flag}`),
    };
    return {
      ok: true, state: "dry_run", projectId: current.projectId, revision: current.revision, endpoint: current.endpoint,
      warnings: empty ? [...loaded.warnings, "Every tool is off, so the live server will have nothing to offer."] : loaded.warnings,
      data: { ...data, newProject: false, diff: diff ?? null }, next,
    };
  } catch (error) {
    if (error instanceof CliError && error.exit === EXIT.conflict) {
      throw await explainConflict(context, link, access, error, expected, (revision) => `deploy --dry-run${projectFlag(options)} --expected-revision ${revision}`);
    }
    throw error;
  }
}

export async function resolveRevision(context: Context, link: Link, access: Access | null, requested?: number | "latest"): Promise<number> {
  if (typeof requested === "number") return requested;
  if (requested === undefined && link.revision !== undefined) return link.revision;
  if (!access) {
    throw new CliError("revision_unknown", "The project's current revision is not known here. Pass --expected-revision with the number shown in the dashboard.", EXIT.invalid);
  }
  return (await authorised(context, link, access, () => context.api.latest(link.projectId, access.token))).revision;
}

const isSame = (attempt: Attempt, digest: string, projectId: string | null, expected: number | null) =>
  attempt.digest === digest && attempt.projectId === projectId && attempt.expectedRevision === expected;

const isLive = (context: Context, attempt: Attempt) =>
  attempt.device ? Date.parse(attempt.device.expiresAt) > context.io.now() : attempt.createdAt + ATTEMPT_TTL_MS > context.io.now();

function currentAttempt(context: Context, digest: string, projectId: string | null, expected: number | null): Attempt {
  const stored = context.store.attempt(context.api.origin, context.root);
  if (stored && !stored.deployment && isSame(stored, digest, projectId, expected) && isLive(context, stored)) return stored;
  return {
    origin: context.api.origin, root: context.root, digest, projectId, expectedRevision: expected,
    idempotencyKey: randomUUID(), createdAt: context.io.now(),
  };
}

/**
 * An earlier approval may have been granted after the CLI stopped waiting. Collect that result before
 * starting a different one, otherwise a first deploy could create a second project.
 */
async function recoverEarlierAttempt(context: Context, loaded: Loaded, link: Link | null, options: DeployOptions): Promise<{ link: Link | null; warnings: string[]; outcome?: Outcome }> {
  const none = { link: null, warnings: [] };
  const attempt = context.store.attempt(context.api.origin, context.root);
  if (!attempt || (!attempt.device && !attempt.deployment)) return none;
  const known = options.expectedRevision ?? link?.revision;
  // An unresolved revision on a linked project is compared later, once it is known.
  const expected = typeof known === "number" ? known : link ? attempt.expectedRevision : null;
  if (!attempt.deployment && isSame(attempt, loaded.digest, link?.projectId ?? null, expected) && isLive(context, attempt)) return none;
  try {
    const deployment = attempt.deployment ?? (await collect(context, attempt));
    const outcome = finish(context, attempt, deployment, loaded.warnings, loaded);
    // The approved config is this one, so there is nothing left to publish.
    if (attempt.digest === loaded.digest) return { link: null, warnings: [], outcome };
    return { link: readLink(context.root, context.api.origin), warnings: ["An earlier approval had already completed. This deploy continues from it."] };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    if (error.code === "authorization_pending" || error.code === "slow_down") {
      return isLive(context, attempt)
        ? { link: null, warnings: [`The earlier approval link (code ${attempt.device?.userCode}) is replaced. Do not approve it.`] } : none;
    }
    if (isDefinite(error)) return none;
    throw error;
  }
}

async function approve(
  context: Context, options: DeployOptions, loaded: Loaded, link: Link | null, expected: number | null, warnings: string[],
): Promise<Outcome> {
  const attempt = currentAttempt(context, loaded.digest, link?.projectId ?? null, expected);
  if (!attempt.device) {
    // Saved first, so a lost reply is retried with the same key.
    context.store.saveAttempt(attempt);
    try {
      const device = await context.api.authorize({
        config: loaded.config, idempotencyKey: attempt.idempotencyKey,
        ...(link && expected !== null ? { projectId: link.projectId, expectedRevision: expected } : {}),
      });
      attempt.device = {
        deviceCode: device.deviceCode, userCode: device.userCode, url: device.verificationUriComplete,
        expiresAt: device.expiresAt, interval: device.interval,
      };
      delete attempt.expired;
    } catch (error) {
      if (isDefinite(error)) context.store.deleteAttempt(context.api.origin, context.root);
      if (link && expected !== null && error instanceof CliError && error.exit === EXIT.conflict) {
        throw await explainConflict(context, link, findAccess(context, link.projectId), error, expected, (revision) => `deploy${projectFlag(options)} --expected-revision ${revision}`);
      }
      throw error;
    }
    context.store.saveAttempt(attempt);
  }
  const { device } = attempt;
  context.redactor.add(device.deviceCode);
  if (!context.interactive) return pending(context, attempt, warnings);

  context.progress(`Approve this deploy in your browser: ${device.url}`);
  context.progress(`Check that the page shows this code: ${device.userCode}`);
  if (options.open) context.io.openBrowser(device.url);
  return wait(context, attempt, options.timeout, warnings, loaded);
}

async function resume(context: Context, options: DeployOptions): Promise<Outcome> {
  const link = readLink(context.root, context.api.origin);
  const attempt = context.store.attempt(context.api.origin, context.root);
  if (!attempt || (!attempt.device && !attempt.deployment)) {
    throw new CliError("nothing_to_resume", "No approval is pending for this directory.", EXIT.invalid, {
      ...(link ? { projectId: link.projectId, endpoint: link.endpoint } : {}),
      next: link ? { action: "run_command", message: "This folder is already linked. See where the project is and what comes next.", resume: command(context, "setup") } : {
        action: "ask_person",
        message: `This folder on this computer has no request to resume. If the approval was requested from another folder, run this there. If that folder or session is gone, do not deploy again yet, because that could make a second server. ${ADOPT(context)} If there is no such project, run the command below.`,
        ask: "Did you approve a server, and is it in your Vayro dashboard? If so, what are the project ID and revision on its Your API page?",
        url: `${context.api.origin}/dashboard`, resume: command(context, "setup"),
      },
    });
  }
  const warnings: string[] = [];
  const loaded = await loadConfig(context.io.core, context.file).catch(() => null);
  if (loaded?.digest !== attempt.digest) warnings.push("The config file has changed since approval was requested. The approved version is what gets published; deploy again for the rest.");
  prepareLinkDirectory(context.root);
  if (attempt.deployment) return finish(context, attempt, attempt.deployment, warnings, loaded);
  return wait(context, attempt, options.timeout ?? (context.interactive ? undefined : DEFAULT_RESUME_SECONDS), warnings, loaded);
}

/** Polls until the owner decides, the link expires or the timeout passes. Always asks at least once. */
async function wait(context: Context, attempt: Attempt, timeout: number | undefined, warnings: string[], loaded: Loaded | null): Promise<Outcome> {
  const device = attempt.device!;
  context.redactor.add(device.deviceCode);
  // Without a timeout, the server's expired_token ends the wait. The margin covers clock differences.
  const deadline = timeout === undefined
    ? Math.max(Date.parse(device.expiresAt) + 60_000, context.io.now()) : context.io.now() + timeout * 1000;
  context.progress("Waiting for approval...");
  for (;;) {
    try {
      return finish(context, attempt, await collect(context, attempt), warnings, loaded);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      if (error.code === "slow_down") {
        device.interval = Math.min(device.interval + 5, 60);
        context.store.saveAttempt(attempt);
      } else if (error.code !== "authorization_pending" && error.code !== "network_error" &&
          !(error.status !== undefined && !isDefinite(error))) {
        throw error;
      }
    }
    const pause = device.interval * 1000;
    if (context.io.signal?.aborted || context.io.now() + pause > deadline) return pending(context, attempt, warnings, true);
    await context.io.sleep(pause, context.io.signal);
    if (context.io.signal?.aborted) return pending(context, attempt, warnings, true);
  }
}

/** One poll. On success the grant is stored before anything else can fail. */
async function collect(context: Context, attempt: Attempt): Promise<Deployment> {
  const { deviceCode } = attempt.device!;
  context.redactor.add(deviceCode);
  let response: TokenResponse;
  try {
    response = await context.api.token(deviceCode);
  } catch (error) {
    if (!(error instanceof CliError) || !isDefinite(error) || error.code === "authorization_pending" || error.code === "slow_down") throw error;
    if (error.code === "expired_token") {
      // The owner may have approved without this CLI collecting the result. Keeping the key means
      // asking again for the same config returns that project instead of creating another.
      delete attempt.device;
      attempt.expired = true;
      context.store.saveAttempt(attempt);
    } else {
      context.store.deleteAttempt(context.api.origin, context.root);
    }
    const again = (message: string, ask: string): Partial<Outcome> =>
      ({ next: { action: "ask_person", message, ask, resume: command(context, "deploy") }, projectId: attempt.projectId });
    const retry = again("The approval could not be collected. Ask before starting a new one.", "Shall I request a new approval link?");
    if (error.code === "access_denied") throw new CliError(error.code, "The owner declined this deploy. Nothing was published.", EXIT.denied, {
      state: "denied", ...again("The owner said no. Change what they want changed before asking again.", "What should change before I ask for approval again?"),
    }, error.status);
    if (error.code === "expired_token") throw new CliError(error.code, "The approval link expired or was already used, so there is no result to collect here.", EXIT.denied, {
      state: "expired",
      ...again(attempt.projectId
        ? "Nothing is known to have been published. Ask whether they approved it. The command below asks for a new link."
        : `If they approved it, the server is already live. With the config file unchanged, the command below asks the same person for one more approval and links that same project here. ${ADOPT(context)} If they did not approve it, the command below asks for a new link.`,
      "Did you approve this before the link expired? Shall I request a new approval link?"),
    }, error.status);
    throw new CliError(error.code, error.message, error.exit, retry, error.status);
  }
  context.redactor.add(response.token);
  const { deployment } = response;
  try {
    if (attempt.projectId && deployment.projectId !== attempt.projectId) {
      throw new CliError("wrong_project", "The approval was completed for a different project, so its access was not kept.");
    }
    context.store.saveGrant({
      origin: context.api.origin, projectId: deployment.projectId, grantId: response.grantId, token: response.token, expiresAt: response.expiresAt,
    });
  } catch (error) {
    // Nobody can use a grant that was not stored, so do not leave it active.
    const revoked = await context.api.revoke(response.grantId, response.token).then(() => true, () => false);
    if (error instanceof CliError && !revoked) {
      throw new CliError(error.code, `${error.message} Revoke grant ${response.grantId} in the project's settings.`, error.exit, error.extra);
    }
    throw error;
  }
  attempt.deployment = deployment;
  delete attempt.device;
  context.store.saveAttempt(attempt);
  return deployment;
}

function finish(context: Context, attempt: Attempt, deployment: Deployment, warnings: string[], loaded: Loaded | null): Outcome {
  recordDeployment(context, deployment);
  context.store.deleteAttempt(attempt.origin, attempt.root);
  // The approved version is what is live, so an edited local file says nothing about it.
  const config = loaded?.digest === attempt.digest ? loaded.config : null;
  return {
    ok: true, state: "deployed", projectId: deployment.projectId, revision: deployment.revision, endpoint: deployment.endpoint, warnings,
    data: {
      version: deployment.version, ...(deployment.diff ? { diff: deployment.diff } : {}),
      connect: connection(context, deployment.projectId, deployment.endpoint, config),
    },
    next: testNext(context),
  };
}

export function recordDeployment(context: Context, deployment: Deployment): void {
  writeLink(context.root, {
    projectId: deployment.projectId, workspaceId: deployment.workspaceId, apiOrigin: context.api.origin,
    endpoint: deployment.endpoint, revision: deployment.revision,
  });
}

/** How a folder that lost its link finds the project again. Without it, a deploy makes a second one. */
const ADOPT = (context: Context) =>
  `If the config file is lost or has changed, the owner opens the project in the dashboard. Its Your API page shows the project ID and revision and can download vayro.json. Then run ${command(context, "deploy --project <project-id> --expected-revision <revision>")}. The owner approves that once more, and it uses the same server.`;

/** An expired first approval may have published without this folder learning of it. */
export const expiredWarning = (context: Context, attempt: Attempt | null): string[] => attempt?.expired && !attempt.projectId
  ? [`An earlier approval link from this folder expired with its result unknown. Ask the owner whether the server is already in the dashboard. ${ADOPT(context)}`] : [];

/** The time shown to the owner has passed, but an approval given before that can still be collected. */
export const overdue = (context: Context, attempt: Attempt): Outcome => ({
  ok: true, state: "approval_overdue", projectId: attempt.projectId, revision: attempt.expectedRevision,
  next: {
    action: "run_command", message: "The approval link has run out of time. The owner may have approved it before that, so collect the result before anything else. Do not start another deploy first.",
    resume: command(context, "deploy --resume"),
  },
});

/** `still` is for when the owner was asked before and has not decided. */
export function pending(context: Context, attempt: Attempt, warnings: string[], still = false): Outcome {
  const device = attempt.device!;
  return {
    ok: false, state: "approval_pending", exit: EXIT.approval, projectId: attempt.projectId, revision: attempt.expectedRevision, warnings,
    data: { userCode: device.userCode },
    next: {
      action: "open_url",
      message: still
        ? "The owner has not approved or denied this yet. Tell them so, give them the same link and code again, and stop. Do not poll and do not start another deploy."
        : "This is expected, and nothing is published yet. Give the owner this link, the code in data.userCode and the time it expires, then stop. They check the code, the address and the tools, and approve or deny. Do not poll. Run resume in this same folder only after they say they approved it.",
      url: device.url, expiresAt: device.expiresAt, resume: command(context, "deploy --resume"),
    },
  };
}

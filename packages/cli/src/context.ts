import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { readLink, type Link } from "./files";
import { isManagementToken, type Redactor } from "./safe";
import type { Api } from "./api";
import type { Attempt, Store } from "./state";
import { CliError, EXIT, type Io, type Next } from "./types";

export type Context = {
  io: Io; api: Api; store: Store; redactor: Redactor;
  /** Directory holding the config file, .vayro and nothing private. For agent, the project the command is run in. */
  root: string;
  file: string;
  /** File name to repeat in suggested commands. */
  fileFlag: string;
  /** The command being run, to repeat it. */
  retry: string;
  /** A person is at the terminal, so waiting and opening a browser make sense. */
  interactive: boolean;
  progress(message: string): void;
};

export type Access = { token: string; source: "environment" | "stored" };

export function findAccess(context: Context, projectId: string): Access | null {
  const fromEnvironment = context.io.env.VAYRO_TOKEN;
  if (fromEnvironment) {
    context.redactor.add(fromEnvironment);
    if (!isManagementToken(fromEnvironment)) {
      throw new CliError("invalid_token", "VAYRO_TOKEN must be a Vayro management token (vmg_...). It was not sent.", EXIT.grant);
    }
    return { token: fromEnvironment, source: "environment" };
  }
  const grant = context.store.grant(context.api.origin, projectId);
  if (!grant) return null;
  context.redactor.add(grant.token);
  return Date.parse(grant.expiresAt) > context.io.now() ? { token: grant.token, source: "stored" } : null;
}

export const command = (context: Pick<Context, "fileFlag">, text: string) => `vayro ${text}${context.fileFlag}`;

/** True once this directory has a live release. A link the CLI cannot use still means there is one. */
export function isLinked(context: Context): boolean {
  try {
    return readLink(context.root, context.api.origin) !== null;
  } catch {
    return true;
  }
}

/** Approval was asked for, and the outcome is not known here yet. */
export const earlierAttempt = (context: Context) => context.store.attempt(context.api.origin, context.root);
export const isWaiting = (context: Context, attempt: Attempt | null): attempt is Attempt =>
  !!attempt?.device && Date.parse(attempt.device.expiresAt) > context.io.now();
/** The link's time is up. The owner may still have approved it, which gives longer to collect the result. */
export const isOverdue = (context: Context, attempt: Attempt | null): attempt is Attempt => !!attempt?.device && !isWaiting(context, attempt);

/** For a live project whose config is not in this folder. */
export const RESTORE = "If the project's vayro.json is missing here, restore it from version control or download it from the project's Your API page.";

/**
 * Stops a command that would start or change a first config in a folder that already has a live project or an
 * approval in progress. Only a person can say which of the two they meant.
 */
export function refuseTaken(context: Context): void {
  const attempt = earlierAttempt(context);
  const link = readLink(context.root, context.api.origin);
  const next: Next = {
    action: "ask_person", resume: command(context, "setup"),
    message: `Tell the person what is already here and wait for their answer. The command below shows it and changes nothing.${link ? ` ${RESTORE}` : ""}`,
    ask: link || attempt?.deployment ? "This folder already has a live Vayro server. Do you want to change that one, or set up a different API from its own folder?"
      : "This folder already has an approval request. Do you want to finish that one first?",
  };
  if (link || attempt?.deployment) {
    throw new CliError("already_deployed", `This folder is linked to the live project ${(link ?? attempt!.deployment!).projectId}. Nothing was changed.`, EXIT.invalid,
      { ...(link ? linkFields(link) : {}), next });
  }
  if (attempt?.device) {
    throw new CliError("approval_unfinished", `An approval request from this folder is unfinished (code ${attempt.device.userCode}). Nothing was changed. To drop it, run ${command(context, "logout")} and tell the owner not to approve it.`,
      EXIT.approval, { state: "approval_unfinished", next });
  }
}

/**
 * A new vayro.json here would be deployed over the live project, and one with every tool off needs no approval.
 * Another --file is an ordinary way to import something to copy from.
 */
export function refuseNewConfig(context: Context): void {
  if (!context.fileFlag) refuseTaken(context);
}

/** Scanning from here would read far beyond one project. */
export function refuseWideScan(context: Context): void {
  const { cwd, home } = context.io;
  const same = (dir: string) => { try { return realpathSync(cwd) === realpathSync(dir); } catch { return false; } };
  const what = dirname(resolve(cwd)) === resolve(cwd) ? "the top of the file system" : same(home) ? "your home folder" : null;
  if (what) throw new CliError("not_a_project", `This is ${what}, not a project, so nothing was scanned.`, EXIT.invalid, {
    next: { action: "ask_person", message: "Change to the folder that holds the API's code, then run the same command. Do not search the home folder for it.", ask: "Which folder holds the code of your API?", resume: context.retry },
  });
}

export function requireLink(context: Context): Link {
  const link = readLink(context.root, context.api.origin);
  if (link) return link;
  throw new CliError("not_deployed", "This directory is not linked to a Vayro project yet.", EXIT.failed, {
    state: "not_deployed", next: { action: "run_command", message: "See what is missing before the first deploy.", resume: command(context, "setup") },
  });
}

export function requireAccess(context: Context, link: Link): Access {
  const access = findAccess(context, link.projectId);
  if (access) return access;
  const expired = context.store.grant(context.api.origin, link.projectId)?.expiresAt;
  if (expired) {
    // Kept, because a wrong clock here could throw away access that still works. It is not sent.
    throw new CliError("grant_expired", `This machine's access to the project expired on ${expired.slice(0, 10)}. ${renew(context)}`, EXIT.grant, {
      ...linkFields(link), next: renewNext(context),
    });
  }
  throw new CliError("grant_missing", "There is no valid access grant for this project on this machine. Run deploy to request approval, or set VAYRO_TOKEN.", EXIT.grant, {
    ...linkFields(link), next: renewNext(context),
  });
}

/** Renewing access publishes, so it is the person's decision even when they only wanted to read. */
const renewNext = (context: Context): Next => ({
  action: "ask_person", message: "The way back is a deploy the owner approves, which also publishes the local config. Show a preview and deploy only if the person agrees.",
  ask: "Shall I request access again? The owner approves it in a browser, and that also publishes the local config.",
  resume: command(context, "deploy"),
});

const renew = (context: Context) =>
  `The live endpoint is not affected. To get access again, run ${command(context, "deploy")}. The owner approves it in a browser, and that also publishes the local config.`;

export const linkFields = (link: Link) => ({
  projectId: link.projectId, endpoint: link.endpoint || null, revision: link.revision ?? null,
});

/**
 * Runs an authorised call. When Vayro refuses the grant, its local copy is deleted, even during a read:
 * Vayro has already ended it, and a dead token should not stay on disk. The message says so.
 */
export async function authorised<T>(context: Context, link: Link, access: Access, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const base = { ...linkFields(link), ...error.extra };
    if (error.exit !== EXIT.grant) throw new CliError(error.code, error.message, error.exit, base, error.status);
    if (access.source === "environment") {
      throw new CliError("grant_revoked", "VAYRO_TOKEN is expired, revoked or for another project. Set a new one, then run the command again.", EXIT.grant,
        { ...base, next: { action: "replace_token", message: "The person sets a new VAYRO_TOKEN themselves. Never ask for it in chat." } }, error.status);
    }
    const deleted = forget(context, link, access);
    if (!deleted) {
      throw new CliError("grant_revoked", "Vayro refused the access this command used, but newer access has been saved here since. Run the same command again.",
        EXIT.grant, { ...base, next: { action: "run_command", message: "Run the same command again. It will use the newer access.", resume: context.retry } }, error.status);
    }
    throw new CliError("grant_revoked", `Vayro refused this machine's access to the project because it expired, was revoked, or the person who approved it is no longer an owner. ${deleted} ${renew(context)}`,
      EXIT.grant, { ...base, next: renewNext(context) }, error.status);
  }
}

/** Says what happened to the refused copy, or null when a new approval replaced it while the request was running. */
function forget(context: Context, link: Link, access: Access): string | null {
  const { origin } = context.api;
  try {
    const saved = context.store.grant(origin, link.projectId);
    if (saved && saved.token !== access.token) return null;
    context.store.deleteGrant(origin, link.projectId);
    return "The saved copy was deleted from this machine.";
  } catch {
    return `The saved copy could not be deleted. Remove it from ${context.store.dir}.`;
  }
}

/** Reports the current revision so the caller can review it and opt in to replacing it. */
export async function explainConflict(context: Context, link: Link, access: Access | null, error: CliError, expected: number, retry: (revision: string) => string): Promise<CliError> {
  let current: number | null = null;
  if (access) current = await context.api.latest(link.projectId, access.token).then((value) => value.revision, () => null);
  const message = current === null || current === expected ? error.message
    : `The project is at revision ${current}, but this change was based on revision ${expected}. Someone else changed it. Nothing was published.`;
  return new CliError(error.code, message, EXIT.conflict, {
    ...linkFields(link), revision: current, state: "revision_conflict",
    next: { action: "review", message: "Someone else changed the project. Show the person what differs before replacing it.", resume: command(context, retry(current === null ? "<revision>" : String(current))) },
  }, error.status);
}

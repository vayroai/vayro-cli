import { randomBytes } from "node:crypto";
import {
  accessSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isObject, isId, isRevision, parseSafeUrl } from "./safe";
import { CliError, EXIT } from "./types";

export const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

/** Write beside the target, then rename, so readers never see a partial file and symlinks are replaced, not followed. */
export function writeAtomic(path: string, text: string, mode: number): void {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = openSync(temp, "wx", mode);
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Creates a file that must not exist yet. An existing file or link is never replaced or followed. */
export function writeNew(path: string, text: string): void {
  try {
    writeFileSync(path, text, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (errno(error) === "EEXIST") {
      throw new CliError("file_exists", `${path} already exists and was not changed. Edit it, or choose an unused --file path.`, EXIT.invalid);
    }
    throw new CliError("draft_unwritable", `Could not create ${path}. Choose a writable --file path.`, EXIT.invalid);
  }
}

const MAX_INPUT_BYTES = 5 * 1024 * 1024;

export const readInput = (path: string): string => readBytes(path).toString("utf8");

/** Reads UTF-8 text and refuses a path that is, or passes through, a symbolic link. */
export function readUnlinked(path: string): string {
  const bytes = readBytes(path, true);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CliError("invalid_input", `${path} is not UTF-8 text.`, EXIT.invalid);
  }
}

function readBytes(path: string, refuseLinks = false): Buffer {
  const linked = () => new CliError("symlink_refused", `${path} is or passes through a symbolic link. Use the real path.`, EXIT.invalid);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (refuseLinks ? constants.O_NOFOLLOW ?? 0 : 0));
  } catch (error) {
    if (refuseLinks && errno(error) === "ELOOP") throw linked();
    if (errno(error) === "ENOENT") throw new CliError("file_not_found", `File not found: ${path}`, EXIT.invalid);
    throw new CliError("file_unreadable", `Could not read ${path} (${errno(error) ?? "unknown error"}).`, EXIT.invalid);
  }
  try {
    const stat = fstatSync(fd);
    if (refuseLinks && realpathSync(path) !== path) throw linked();
    if (!stat.isFile()) throw new CliError("file_unreadable", `Not a regular file: ${path}`, EXIT.invalid);
    if (stat.size > MAX_INPUT_BYTES) throw new CliError("file_too_large", `${path} is larger than 5 MB.`, EXIT.invalid);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Contents of .vayro/project.json. Not secret, and not trusted: it may come from someone else's repository. */
export type Link = {
  projectId: string; workspaceId: string; apiOrigin: string; endpoint: string;
  /** Last revision this checkout deployed; the base for the next compare-and-swap. */
  revision?: number;
};

const linkPath = (root: string) => join(root, ".vayro", "project.json");

export function readLink(root: string, origin: string): Link | null {
  const path = linkPath(root);
  let text: string;
  try {
    text = readInput(path);
  } catch (error) {
    if (error instanceof CliError && error.code === "file_not_found") return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  if (!isObject(value) || !isId(value.projectId) || !isId(value.workspaceId) || typeof value.apiOrigin !== "string" ||
      !parseSafeUrl(value.endpoint) || (value.revision !== undefined && !isRevision(value.revision))) {
    throw new CliError("invalid_project_link", `${path} is not a valid project link.`, EXIT.invalid);
  }
  if (value.apiOrigin !== origin) {
    throw new CliError(
      "untrusted_api_origin",
      `.vayro/project.json names ${value.apiOrigin}, but this CLI is using ${origin}. No request was sent. If you trust that origin, set VAYRO_API_ORIGIN yourself.`,
      EXIT.invalid,
    );
  }
  return {
    projectId: value.projectId, workspaceId: value.workspaceId, apiOrigin: origin, endpoint: value.endpoint as string,
    ...(value.revision === undefined ? {} : { revision: value.revision as number }),
  };
}

/** Fails before any approval starts if the result could not be recorded afterwards. */
export function prepareLinkDirectory(root: string): void {
  const dir = dirname(linkPath(root));
  try {
    mkdirSync(dir, { recursive: true });
    if (!lstatSync(dir).isDirectory()) throw new Error("not a directory");
    accessSync(dir, constants.W_OK);
  } catch {
    throw new CliError("project_link_unwritable", `${dir} must be a writable directory, not a link.`, EXIT.failed);
  }
}

export function writeLink(root: string, link: Link): void {
  prepareLinkDirectory(root);
  writeAtomic(linkPath(root), `${JSON.stringify(link, null, 2)}\n`, 0o644);
}

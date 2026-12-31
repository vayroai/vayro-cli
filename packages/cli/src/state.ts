import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Deployment } from "../../core/src/protocol";
import { errno, writeAtomic } from "./files";
import { isManagementToken, isObject } from "./safe";
import { CliError } from "./types";

export type Grant = { origin: string; projectId: string; grantId: string; token: string; expiresAt: string };

/** One deploy attempt. It keeps its idempotency key until the outcome is known, so a retry cannot publish twice. */
export type Attempt = {
  origin: string; root: string; digest: string;
  projectId: string | null; expectedRevision: number | null;
  idempotencyKey: string; createdAt: number;
  device?: { deviceCode: string; userCode: string; url: string; expiresAt: string; interval: number };
  /** The last link expired with its outcome unknown. The owner may have approved it. */
  expired?: boolean;
  /** Set once approved, in case writing the project link fails. */
  deployment?: Deployment;
};

const key = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** Private state in ~/.config/vayro. Directories are 0700 and files 0600. */
export class Store {
  readonly dir: string;
  constructor(home: string) {
    this.dir = join(home, ".config", "vayro");
  }

  grant(origin: string, projectId: string): Grant | null {
    const value = this.read("grants", key(origin, projectId));
    // The file names its origin and project too, so a moved or copied file is never sent elsewhere.
    if (!isObject(value) || value.origin !== origin || value.projectId !== projectId ||
        !isManagementToken(value.token) || typeof value.grantId !== "string" || typeof value.expiresAt !== "string") return null;
    return value as Grant;
  }
  saveGrant(grant: Grant): void {
    this.write("grants", key(grant.origin, grant.projectId), grant);
  }
  deleteGrant(origin: string, projectId: string): void {
    this.remove("grants", key(origin, projectId));
  }

  attempt(origin: string, root: string): Attempt | null {
    const value = this.read("pending", key(origin, root));
    if (!isObject(value) || value.origin !== origin || value.root !== root || typeof value.idempotencyKey !== "string") return null;
    return value as Attempt;
  }
  saveAttempt(attempt: Attempt): void {
    this.write("pending", key(attempt.origin, attempt.root), attempt);
  }
  deleteAttempt(origin: string, root: string): void {
    this.remove("pending", key(origin, root));
  }

  /**
   * The tools a person chose with `setup`, so that several tools that are on in a file nobody has gone
   * through are not taken for a choice. Only a hint: without it the question is asked once more.
   */
  rememberChoice(file: string, tools: string[]): void {
    try {
      this.write("choices", key(file), { file, tools });
    } catch { /* see above */ }
  }
  choice(file: string): string[] {
    try {
      const value = this.read("choices", key(file));
      return isObject(value) && value.file === file && Array.isArray(value.tools) ? value.tools : [];
    } catch {
      return [];
    }
  }

  /** Throws when the directory is unsafe; creates nothing. */
  inspect(): "absent" | "private" {
    return this.checkDirectory(this.dir) ? "private" : "absent";
  }

  private checkDirectory(dir: string): boolean {
    let stat;
    try {
      stat = lstatSync(dir);
    } catch (error) {
      if (errno(error) === "ENOENT") return false;
      throw this.unsafe(dir);
    }
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw this.unsafe(dir);
    if (process.platform !== "win32" && stat.mode & 0o077) chmodSync(dir, 0o700);
    return true;
  }

  private path(kind: string, name: string): string {
    return join(this.dir, kind, `${name}.json`);
  }

  private read(kind: string, name: string): unknown {
    if (!this.checkDirectory(this.dir) || !this.checkDirectory(join(this.dir, kind))) return null;
    const path = this.path(kind, name);
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    } catch (error) {
      if (errno(error) === "ENOENT") return null;
      throw this.unsafe(path);
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) ||
          (process.platform !== "win32" && stat.mode & 0o077)) throw this.unsafe(path);
      return JSON.parse(readFileSync(fd, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    } finally {
      closeSync(fd);
    }
  }

  private write(kind: string, name: string, value: unknown): void {
    try {
      for (const dir of [this.dir, join(this.dir, kind)]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        this.checkDirectory(dir);
      }
      writeAtomic(this.path(kind, name), JSON.stringify(value), 0o600);
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError("state_unwritable", `Could not write private state in ${this.dir} (${errno(error) ?? "unknown error"}).`);
    }
  }

  private remove(kind: string, name: string): void {
    if (!this.checkDirectory(this.dir) || !this.checkDirectory(join(this.dir, kind))) return;
    rmSync(this.path(kind, name), { force: true });
  }

  private unsafe(path: string): CliError {
    return new CliError("unsafe_state", `${path} must be owned by you, private (chmod 600 for files) and not a link. It was not used.`);
  }
}

import { execFileSync } from "node:child_process";

/** A message that is safe to show: it never contains text from the pull request. */
export class ActionError extends Error {}

const MAX_BYTES = 5 * 1024 * 1024;

/**
 * Reads commits from the object database only. The working tree, which the pull request
 * controls, is never opened, and none of these commands runs hooks, filters or a pager.
 */
export class Repository {
  constructor(private readonly directory: string, private readonly path = process.env.PATH ?? "", private readonly home = process.env.HOME ?? "") {}

  /** Base and result of the merge commit GitHub made for the pull request. */
  mergeCommit(sha: string, headSha: string): { base: string; merged: string } {
    if (![sha, headSha].every((value) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value))) throw new ActionError("GitHub did not supply valid commit ids.");
    let commit: string;
    try {
      commit = this.git(["cat-file", "commit", sha]).toString("utf8");
    } catch {
      throw new ActionError("The merge commit is missing. Run actions/checkout first, without a ref.");
    }
    const parents = commit.split("\n\n", 1)[0].split("\n").flatMap((line) => (line.startsWith("parent ") ? [line.slice(7)] : []));
    if (parents.length !== 2 || parents[1] !== headSha) throw new ActionError("This is not the merge commit of the pull request.");
    try {
      this.git(["cat-file", "-e", `${parents[0]}^{commit}`]);
    } catch {
      throw new ActionError("The base commit is missing. Set fetch-depth: 2 on actions/checkout.");
    }
    return { base: parents[0], merged: sha };
  }

  /** The file's bytes, or null when the commit does not have it. */
  read(commit: string, path: string): Buffer | null {
    const entry = this.git(["--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", path]).toString("utf8");
    if (!entry) return null;
    const [, mode, oid] = /^(\d+) \w+ ([0-9a-f]+)\t/.exec(entry) ?? [];
    if (mode !== "100644" && mode !== "100755") throw new ActionError("The config path must be a regular file, not a link or directory.");
    if (Number(this.git(["cat-file", "-s", oid]).toString("utf8")) > MAX_BYTES) throw new ActionError("The config is larger than 5 MB.");
    return this.git(["cat-file", "blob", oid]);
  }

  private git(args: string[]): Buffer {
    return execFileSync("git", args, {
      cwd: this.directory, maxBuffer: MAX_BYTES + 1024, timeout: 30_000, stdio: ["ignore", "pipe", "ignore"],
      // No inherited variables. A missing object is an error here, never a download.
      env: { PATH: this.path, HOME: this.home, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" } as unknown as NodeJS.ProcessEnv,
    });
  }
}

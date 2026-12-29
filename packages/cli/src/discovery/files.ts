import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { CliError, EXIT } from "../types";
import type { Skipped } from "./types";

export type Limits = { files: number; fileBytes: number; totalBytes: number; depth: number };
export const DEFAULT_LIMITS: Limits = { files: 10_000, fileBytes: 512 * 1024, totalBytes: 64 * 1024 * 1024, depth: 32 };

export type Tree = {
  /** Relative POSIX path to source text. */
  files: Map<string, string>;
  skipped: Skipped[];
  complete: boolean;
};

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx|py)$/;
const MANIFEST = /^(?:package|tsconfig|jsconfig)\.json$/;
const NEVER = new Set(["node_modules", "bower_components", "__pycache__", "site-packages", "venv", "virtualenv"]);
// Usually output or tests. Inside a Next.js app directory these are ordinary URL segments, so they are kept there.
const USUALLY_NOISE = new Set([
  "env", "dist", "build", "out", "coverage", "vendor", "target", "generated", "__generated__",
  "test", "tests", "__tests__", "__mocks__", "e2e", "cypress",
]);
const NOISE_FILE = /(?:\.d\.[cm]?ts|\.min\.[cm]?js|\.(?:test|spec|stories|generated|gen)\.[^.]+|_pb2(?:_grpc)?\.py|^test_.*\.py|_test\.py|^conftest\.py)$/;
const SENSITIVE_FILE = /^(?:secrets?|credentials?|\.env.*)\.[^.]+$/i;
const GENERATED = /@generated\b|\bcode generated\b.{0,80}\bdo not edit\b|\b(?:auto-?generated|automatically generated)\b/i;

/** Only source files, package.json, tsconfig.json and jsconfig.json are ever opened. Links are never followed, including the root itself. */
export function readTree(rootInput: string, limits: Limits): Tree {
  let root = resolve(rootInput);
  let real = false;
  try {
    real = lstatSync(root).isDirectory();
    if (real) root = realpathSync(root);
  } catch { /* reported below */ }
  if (!real) throw new CliError("invalid_scan_root", "The folder to scan must exist and must not be a symbolic link.", EXIT.invalid);

  const files = new Map<string, string>();
  const skipped: Skipped[] = [];
  let complete = true;
  let total = 0;
  const skip = (path: string, reason: Skipped["reason"]) => {
    if (reason === "too_large" || reason === "unreadable") complete = false;
    skipped.push({ path, reason });
  };

  const read = (path: string) => {
    const full = join(root, path);
    let fd: number | undefined;
    try {
      fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const stat = fstatSync(fd);
      // A parent folder swapped for a link after it was listed would resolve elsewhere.
      if (!stat.isFile() || realpathSync(full) !== full) return skip(path, "unreadable");
      if (stat.size > limits.fileBytes) return skip(path, "too_large");
      if (files.size >= limits.files || total + stat.size > limits.totalBytes) {
        complete = false;
        return;
      }
      const text = readFileSync(fd, "utf8");
      total += stat.size;
      if (GENERATED.test(text.slice(0, 600).split("\n", 12).join("\n"))) return skip(path, "generated");
      files.set(path, text);
    } catch {
      skip(path, "unreadable");
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };

  const walk = (dir: string, depth: number, inApp: boolean) => {
    if (depth > limits.depth) {
      complete = false;
      return;
    }
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      return skip(dir || ".", "unreadable");
    }
    const names = new Set(entries.map((entry) => entry.name));
    const nextProject = names.has("package.json") || [...names].some((name) => /^next\.config\./.test(name));
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        skip(path, "symlink");
      } else if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || NEVER.has(entry.name) || (!inApp && USUALLY_NOISE.has(entry.name))) {
          if (!entry.name.startsWith(".")) skip(path, "ignored");
          continue;
        }
        walk(path, depth + 1, inApp || (entry.name === "app" && (nextProject || /(?:^|\/)src$/.test(dir))));
      } else if (entry.isFile()) {
        if (MANIFEST.test(entry.name)) read(path);
        else if (!SOURCE.test(entry.name)) continue;
        else if (SENSITIVE_FILE.test(entry.name)) skip(path, "sensitive_name");
        else if (NOISE_FILE.test(entry.name)) skip(path, "ignored");
        else read(path);
      }
    }
  };
  walk("", 0, false);
  return { files, skipped, complete };
}

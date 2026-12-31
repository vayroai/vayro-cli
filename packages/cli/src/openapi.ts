import { closeSync, constants, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { readUnlinked } from "./files";
import { isObject } from "./safe";
import { parseText } from "./structured";

export type OpenApiFile = { file: string; title: string | null; address: string | null; operations: number };

const NAMED = /^(?:.*[-_.])?(?:openapi|swagger)(?:[-_.].*)?\.(?:json|ya?ml)$/i;
/** Any other JSON or YAML file counts when its first lines say it is OpenAPI 3, as with api.yaml or docs/v1.json. */
const DATA_FILE = /\.(?:json|ya?ml)$/i;
const PRIVATE = /secret|credential|password|token|^\./i;
const DECLARES = /(?:^|[{,\s])["']?openapi["']?\s*:\s*["']?3\.\d/;
const HEAD_BYTES = 4_096, MAX_HEADS = 500;
const SKIP = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor", "target", "venv", "test", "tests", "__tests__", "fixtures"]);
const METHODS = ["get", "post", "put", "patch", "delete"];
const MAX_DEPTH = 4, MAX_FOLDERS = 2_000, MAX_FILES = 10;

/** OpenAPI 3 documents under a folder, those named as one first. Offline, and links are not followed. */
export function findOpenApi(root: string): OpenApiFile[] {
  const found: OpenApiFile[] = [];
  let folders = [""];
  const other: string[] = [];
  let visited = 0;
  for (let depth = 0; depth <= MAX_DEPTH && folders.length; depth++) {
    const deeper: string[] = [];
    for (const folder of folders) {
      if (++visited > MAX_FOLDERS || found.length >= MAX_FILES) return [...found, ...declared(root, other, MAX_FILES - found.length)];
      let entries;
      try {
        entries = readdirSync(join(root, folder), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const file = folder ? `${folder}/${entry.name}` : entry.name;
        if (entry.isDirectory() && !entry.name.startsWith(".") && !SKIP.has(entry.name)) deeper.push(file);
        if (!entry.isFile() || found.length >= MAX_FILES) continue;
        if (!NAMED.test(entry.name)) {
          if (DATA_FILE.test(entry.name) && !PRIVATE.test(entry.name) && other.length < MAX_HEADS) other.push(file);
          continue;
        }
        const summary = summarise(root, file);
        if (summary) found.push(summary);
      }
    }
    folders = deeper;
  }
  return [...found, ...declared(root, other, MAX_FILES - found.length)];
}

function declared(root: string, files: string[], limit: number): OpenApiFile[] {
  const found: OpenApiFile[] = [];
  for (const file of files) {
    if (found.length >= limit) break;
    const summary = DECLARES.test(head(join(root, file))) ? summarise(root, file) : null;
    if (summary) found.push(summary);
  }
  return found;
}

function head(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const buffer = Buffer.alloc(HEAD_BYTES);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, HEAD_BYTES, 0));
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function summarise(root: string, file: string): OpenApiFile | null {
  let document: unknown;
  try {
    document = parseText(readUnlinked(join(root, file)), file);
  } catch {
    return null;
  }
  if (!isObject(document) || typeof document.openapi !== "string" || !document.openapi.startsWith("3.") || !isObject(document.paths)) return null;
  const server = Array.isArray(document.servers) ? document.servers[0] : undefined;
  const url = isObject(server) && typeof server.url === "string" ? server.url : null;
  return {
    file,
    title: isObject(document.info) && typeof document.info.title === "string" ? document.info.title.slice(0, 100) : null,
    // A relative or templated address is not one Vayro can call.
    address: url && /^https:\/\/[^{}]+$/.test(url) ? url : null,
    operations: Object.values(document.paths).filter(isObject).reduce((sum, path) => sum + METHODS.filter((method) => isObject(path[method])).length, 0),
  };
}

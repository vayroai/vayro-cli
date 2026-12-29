import { readdirSync } from "node:fs";
import { join } from "node:path";
import { readUnlinked } from "./files";
import { isObject } from "./safe";
import { parseText } from "./structured";

export type OpenApiFile = { file: string; title: string | null; address: string | null; operations: number };

const NAMED = /^(?:.*[-_.])?(?:openapi|swagger)(?:[-_.].*)?\.(?:json|ya?ml)$/i;
const SKIP = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor", "target", "venv", "test", "tests", "__tests__", "fixtures"]);
const METHODS = ["get", "post", "put", "patch", "delete"];
const MAX_DEPTH = 4, MAX_FOLDERS = 2_000, MAX_FILES = 10;

/** OpenAPI 3 documents under a folder, found by name. Offline, and links are not followed. */
export function findOpenApi(root: string): OpenApiFile[] {
  const found: OpenApiFile[] = [];
  let folders = [""];
  let visited = 0;
  for (let depth = 0; depth <= MAX_DEPTH && folders.length; depth++) {
    const deeper: string[] = [];
    for (const folder of folders) {
      if (++visited > MAX_FOLDERS || found.length >= MAX_FILES) return found;
      let entries;
      try {
        entries = readdirSync(join(root, folder), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const file = folder ? `${folder}/${entry.name}` : entry.name;
        if (entry.isDirectory() && !entry.name.startsWith(".") && !SKIP.has(entry.name)) deeper.push(file);
        if (!entry.isFile() || !NAMED.test(entry.name) || found.length >= MAX_FILES) continue;
        const summary = summarise(root, file);
        if (summary) found.push(summary);
      }
    }
    folders = deeper;
  }
  return found;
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

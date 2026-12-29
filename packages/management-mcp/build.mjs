import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
// Tests build into a temporary folder.
const dist = process.argv[2] ? resolve(process.argv[2]) : join(root, "dist");
const version = (path) => JSON.stringify(JSON.parse(readFileSync(join(root, path), "utf8")).version);

if (!process.argv[2]) rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
const shared = { absWorkingDir: root, bundle: true, platform: "node", format: "esm", target: "node20", logLevel: "warning" };
await build({
  ...shared,
  entryPoints: ["src/bin.ts"],
  outfile: join(dist, "server.js"),
  banner: { js: "#!/usr/bin/env node" },
  define: { __MANAGEMENT_VERSION__: version("package.json") },
});
// The matching CLI ships beside the server, so a different vayro on PATH is never run.
await build({
  ...shared,
  entryPoints: ["../cli/src/bin.ts"],
  outfile: join(dist, "vayro-cli.js"),
  nodePaths: [join(root, "node_modules")],
  banner: {
    js: '/* eslint-disable */\nimport { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);',
  },
  define: { __VAYRO_VERSION__: version("../cli/package.json") },
});
chmodSync(join(dist, "server.js"), 0o755);
copyFileSync(join(root, "node_modules/yaml/LICENSE"), join(dist, "LICENSE-yaml.txt"));

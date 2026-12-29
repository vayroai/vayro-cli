import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "dist");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
await build({
  absWorkingDir: root,
  entryPoints: ["src/bin.ts"],
  outfile: "dist/vayro.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // The YAML parser is published as CommonJS and calls require() for Node built-ins.
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);',
  },
  define: { __VAYRO_VERSION__: JSON.stringify(version) },
  logLevel: "warning",
});
chmodSync(join(dist, "vayro.js"), 0o755);
copyFileSync(join(root, "node_modules/yaml/LICENSE"), join(dist, "LICENSE-yaml.txt"));

// `vayro agent add` copies the skill from here. A partial checkout can build without it, but a package cannot.
const skill = join(root, "../../skills/vayro");
if (existsSync(join(skill, "SKILL.md"))) cpSync(skill, join(dist, "skill/vayro"), { recursive: true, filter: (path) => !/(?:^|\/)\.[^/]+$/.test(path.slice(skill.length)) });
else if (process.argv.includes("--release")) throw new Error(`The skill is missing from ${skill}, so this package cannot be released.`);
else console.warn(`Built without the skill, which is missing from ${skill}. "vayro agent add" will not work in this build.`);

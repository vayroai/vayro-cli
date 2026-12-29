import { defineConfig } from "vitest/config";

export default defineConfig({
  root: import.meta.dirname,
  // The parser is shared with the CLI. Use the copy installed here.
  resolve: { alias: { yaml: `${import.meta.dirname}/node_modules/yaml/browser/index.js` } },
  test: { environment: "node", include: ["test/**/*.test.ts"], testTimeout: 20_000, hookTimeout: 60_000 },
});

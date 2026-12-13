import { defineConfig } from "vitest/config";
import { readFileSync } from "node:fs";

// Mirror esbuild's `text` loader for .md so tests import prompts as strings.
export default defineConfig({
  test: {
    testTimeout: 30000,
    hookTimeout: 30000,
    // git/ssh/process-heavy suites contend badly on Windows when run in parallel.
    fileParallelism: false,
  },
  plugins: [
    {
      name: "md-as-text",
      enforce: "pre",
      load(id) {
        if (id.endsWith(".md")) return `export default ${JSON.stringify(readFileSync(id, "utf8"))};`;
      },
    },
  ],
});

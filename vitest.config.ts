import { defineConfig } from "vitest/config";
import { readFileSync } from "node:fs";

// Mirror esbuild's `text` loader for .md so tests import prompts as strings.
export default defineConfig({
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

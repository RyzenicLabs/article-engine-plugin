import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("cli smoke", () => {
  it("prints the version", () => {
    const out = execFileSync("node", ["dist/cli.mjs", "--version"], { encoding: "utf8" });
    expect(out.trim()).toBe("0.1.0");
  });
});

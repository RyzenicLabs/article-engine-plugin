import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { engineHome, loadConfig, paths, saveConfig, type Config } from "../src/config.js";

let tmp: string;
const saved = process.env.ARTICLE_ENGINE_HOME;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "ae-config-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (saved === undefined) delete process.env.ARTICLE_ENGINE_HOME;
  else process.env.ARTICLE_ENGINE_HOME = saved;
});

describe("engineHome", () => {
  it("uses ARTICLE_ENGINE_HOME when set", () => {
    process.env.ARTICLE_ENGINE_HOME = tmp;
    expect(engineHome()).toBe(tmp);
  });
  it("defaults to ~/.article-engine", () => {
    delete process.env.ARTICLE_ENGINE_HOME;
    expect(engineHome()).toBe(join(homedir(), ".article-engine"));
  });
});

describe("config", () => {
  const cfg: Config = {
    machineId: "11111111-2222-3333-4444-555555555555",
    repoSshUrl: "git@github.com:RyzenicLabsDev/article-engine.git",
    authorName: "Tester",
    authorEmail: "t@example.com",
    salt: "abc",
    model: "haiku",
  };
  it("round-trips through saveConfig/loadConfig, creating dirs", () => {
    const home = join(tmp, "nested", "home");
    saveConfig(home, cfg);
    expect(loadConfig(home)).toEqual(cfg);
  });
  it("returns null for an empty dir", () => {
    expect(loadConfig(tmp)).toBeNull();
  });
});

describe("paths", () => {
  it("joins entries onto home", () => {
    expect(paths(tmp)).toEqual({
      config: join(tmp, "config.json"),
      terms: join(tmp, "sensitive-terms.txt"),
      key: join(tmp, "key", "id_ed25519"),
      repo: join(tmp, "repo"),
      outbox: join(tmp, "outbox"),
      state: join(tmp, "state.json"),
      lock: join(tmp, "harvest.lock"),
      log: join(tmp, "logs", "harvest.log"),
    });
  });
});

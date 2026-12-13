import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { paths } from "../src/config.js";
import type { Signal } from "../src/extract.js";
import { denyHashes } from "../src/terms.js";
import { ensureClone, pushOutbox, writeOutbox } from "../src/sync.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();

function globalConfig(): string {
  try {
    return execFileSync("git", ["config", "--global", "--list"], { encoding: "utf8", windowsHide: true });
  } catch {
    return "";
  }
}

const sig = (id: string): Signal => ({
  id, machine: "m1", date: "2026-12-13", source: "session",
  concept: "c " + id, category: "x", why_relevant: "w", depth_hint: "d", tech: ["ts"],
});

const savedEnv = { g: process.env.GIT_CONFIG_GLOBAL, n: process.env.GIT_CONFIG_NOSYSTEM };
let isoDir: string;
beforeAll(() => {
  vi.setConfig({ testTimeout: 60000 });
  isoDir = mkdtempSync(join(tmpdir(), "ae-gitcfg-"));
  writeFileSync(join(isoDir, "gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = join(isoDir, "gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterAll(() => {
  if (savedEnv.g === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = savedEnv.g;
  if (savedEnv.n === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = savedEnv.n;
  rmSync(isoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

let tmp: string, bare: string, home: string, cfg: Config;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "ae-sync-"));
  bare = join(tmp, "remote.git");
  git(tmp, "init", "--bare", "-b", "main", bare);
  const seed = join(tmp, "seed");
  mkdirSync(seed);
  git(seed, "init", "-b", "main");
  git(seed, "config", "user.name", "s");
  git(seed, "config", "user.email", "s@x.test");
  writeFileSync(join(seed, "README.md"), "hi\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "init");
  git(seed, "push", bare, "main");
  home = join(tmp, "home dir");
  mkdirSync(home);
  cfg = { machineId: "m1", repoSshUrl: bare, authorName: "Tester", authorEmail: "t@x.test", salt: "salty", model: "haiku" };
});
afterEach(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

describe("sync", () => {
  it("ensureClone clones and sets repo-local config only", async () => {
    const before = globalConfig();
    await ensureClone(home, cfg);
    const p = paths(home);
    expect(existsSync(join(p.repo, "README.md"))).toBe(true);
    expect(git(p.repo, "config", "--local", "user.name")).toBe("Tester");
    expect(git(p.repo, "config", "--local", "user.email")).toBe("t@x.test");
    const key = p.key.replace(/\\/g, "/");
    expect(git(p.repo, "config", "--local", "core.sshCommand")).toBe(
      `ssh -i "${key}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes`,
    );
    await ensureClone(home, { ...cfg, authorName: "Other" });
    expect(git(p.repo, "config", "--local", "user.name")).toBe("Other");
    expect(globalConfig()).toBe(before);
  });

  it("pushOutbox pushes signals and denyhashes, then empties the outbox", async () => {
    await ensureClone(home, cfg);
    writeOutbox(home, [sig("a1"), sig("a2")]);
    const r = await pushOutbox(home, cfg);
    expect(r).toEqual({ pushed: 2 });
    expect(readdirSync(paths(home).outbox)).toEqual([]);
    const check = join(tmp, "check");
    git(tmp, "clone", bare, check);
    expect(readdirSync(join(check, "signals", "m1")).sort()).toEqual(["a1.json", "a2.json"]);
    const dh = readFileSync(join(check, "denyhashes", "m1.txt"), "utf8").split(/\r?\n/);
    expect(dh[0]).toBe("salt:salty");
    expect(dh.at(-1)).toBe("");
    expect(git(check, "log", "-1", "--format=%s")).toBe("signals: m1 +2");
  });

  it("returns pushed 0 without committing when nothing changed", async () => {
    await ensureClone(home, cfg);
    await pushOutbox(home, cfg); // first run commits denyhashes only
    const head = git(paths(home).repo, "rev-parse", "HEAD");
    expect(await pushOutbox(home, cfg)).toEqual({ pushed: 0 });
    expect(git(paths(home).repo, "rev-parse", "HEAD")).toBe(head);
  });

  it("includes deny hashes from the terms file", async () => {
    await ensureClone(home, cfg);
    writeFileSync(paths(home).terms, "Secret Project\n");
    writeOutbox(home, [sig("b1")]);
    await pushOutbox(home, cfg);
    const check = join(tmp, "check");
    git(tmp, "clone", bare, check);
    const dh = readFileSync(join(check, "denyhashes", "m1.txt"), "utf8");
    expect(dh).toContain(denyHashes("salty", ["Secret Project"])[0]);
  });

  it("succeeds when another clone pushed first", async () => {
    await ensureClone(home, cfg);
    const other = join(tmp, "other");
    git(tmp, "clone", bare, other);
    git(other, "config", "user.name", "o");
    git(other, "config", "user.email", "o@x.test");
    writeFileSync(join(other, "other.txt"), "x\n");
    git(other, "add", ".");
    git(other, "commit", "-m", "other");
    git(other, "push", "origin", "main");
    writeOutbox(home, [sig("c1")]);
    expect(await pushOutbox(home, cfg)).toEqual({ pushed: 1 });
    const check = join(tmp, "check");
    git(tmp, "clone", bare, check);
    expect(existsSync(join(check, "other.txt"))).toBe(true);
    expect(existsSync(join(check, "signals", "m1", "c1.json"))).toBe(true);
  });

  it("rejects offline and keeps the outbox", async () => {
    await ensureClone(home, cfg);
    renameSync(bare, bare + "-gone");
    writeOutbox(home, [sig("d1")]);
    await expect(pushOutbox(home, cfg)).rejects.toThrow();
    expect(readdirSync(paths(home).outbox)).toEqual(["d1.json"]);
  });

  it("sets neutralizing repo-local config", async () => {
    await ensureClone(home, cfg);
    const r = paths(home).repo;
    expect(git(r, "config", "--local", "commit.gpgsign")).toBe("false");
    expect(git(r, "config", "--local", "core.autocrlf")).toBe("false");
    expect(git(r, "config", "--local", "pull.rebase")).toBe("true");
    const hp = git(r, "config", "--local", "core.hooksPath");
    expect(hp.replace(/\\/g, "/").startsWith(home.replace(/\\/g, "/"))).toBe(true);
    expect(existsSync(hp) && readdirSync(hp).length === 0).toBe(true);
  });

  it("recovers from a dirty working tree", async () => {
    await ensureClone(home, cfg);
    writeOutbox(home, [sig("a1")]);
    await pushOutbox(home, cfg);
    const r = paths(home).repo;
    writeFileSync(join(r, "signals", "m1", "a1.json"), "tampered\n");
    writeFileSync(join(r, "signals", "m1", "stray.json"), "x\n");
    writeOutbox(home, [sig("b1")]);
    expect(await pushOutbox(home, cfg)).toEqual({ pushed: 1 });
    expect(existsSync(join(r, "signals", "m1", "stray.json"))).toBe(false);
  });

  it("recovers from a stuck rebase", async () => {
    await ensureClone(home, cfg);
    const r = paths(home).repo;
    const other = join(tmp, "other");
    git(tmp, "clone", bare, other);
    git(other, "config", "user.name", "o");
    git(other, "config", "user.email", "o@x.test");
    writeFileSync(join(other, "f.txt"), "one\n");
    git(other, "add", ".");
    git(other, "commit", "-m", "o1");
    git(other, "push", "origin", "main");
    writeFileSync(join(r, "f.txt"), "two\n");
    git(r, "add", ".");
    git(r, "commit", "-m", "local");
    try { git(r, "pull", "--rebase"); } catch { /* conflict expected */ }
    expect(existsSync(join(r, ".git", "rebase-merge")) || existsSync(join(r, ".git", "rebase-apply"))).toBe(true);
    writeOutbox(home, [sig("z1")]);
    // local conflicting commit is kept as unpushed, so rebase conflicts again: must reject cleanly, not stay mid-rebase
    await expect(pushOutbox(home, cfg)).rejects.toThrow();
    expect(existsSync(join(r, ".git", "rebase-merge")) || existsSync(join(r, ".git", "rebase-apply"))).toBe(false);
    expect(readdirSync(paths(home).outbox)).toEqual(["z1.json"]);
  });

  it("pushes to an empty remote", async () => {
    const empty = join(tmp, "empty.git");
    git(tmp, "init", "--bare", "-b", "main", empty);
    const c = { ...cfg, repoSshUrl: empty };
    await ensureClone(home, c);
    writeOutbox(home, [sig("e1")]);
    expect(await pushOutbox(home, c)).toEqual({ pushed: 1 });
    expect(git(empty, "ls-tree", "-r", "--name-only", "main").split(/\r?\n/)).toContain("signals/m1/e1.json");
    expect(readdirSync(paths(home).outbox)).toEqual([]);
  });

  it("clears outbox files already committed when nothing is staged", async () => {
    await ensureClone(home, cfg);
    writeOutbox(home, [sig("a1")]);
    await pushOutbox(home, cfg);
    writeOutbox(home, [sig("a1")]);
    expect(await pushOutbox(home, cfg)).toEqual({ pushed: 0 });
    expect(readdirSync(paths(home).outbox)).toEqual([]);
  });

  it("retries the push when the remote advances after the pull", async () => {
    await ensureClone(home, cfg);
    writeOutbox(home, [sig("r1")]);
    const other = join(tmp, "other");
    const r = await pushOutbox(home, cfg, {
      beforePush: async () => {
        git(tmp, "clone", bare, other);
        git(other, "config", "user.name", "o");
        git(other, "config", "user.email", "o@x.test");
        writeFileSync(join(other, "late.txt"), "x\n");
        git(other, "add", ".");
        git(other, "commit", "-m", "late");
        git(other, "push", "origin", "main");
      },
    });
    expect(r).toEqual({ pushed: 1 });
    const check = join(tmp, "check");
    git(tmp, "clone", bare, check);
    expect(existsSync(join(check, "late.txt"))).toBe(true);
    expect(existsSync(join(check, "signals", "m1", "r1.json"))).toBe(true);
  });
});

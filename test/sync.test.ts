import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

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
});

import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paths, saveConfig, type Config } from "../src/config.js";
import { harvestDigest, harvestSession } from "../src/harvest.js";
import { loadState, saveState, withLock } from "../src/state.js";
import { log } from "../src/log.js";

const cfg: Config = {
  machineId: "m-test", repoSshUrl: "git@example.invalid:x/y.git", authorName: "a", authorEmail: "a@b.c",
  salt: "salt", model: "haiku-test",
};
const userLine = (t: string) =>
  JSON.stringify({ type: "user", message: { role: "user", content: t }, sessionId: "s1" }) + "\n";
const good = (concept: string) => ({
  concept, category: "devops", why_relevant: "general", depth_hint: "intro", tech: ["docker"],
});

let home: string;
let tpath: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ae-harvest-"));
  saveConfig(home, cfg);
  writeFileSync(paths(home).terms, "acmecorp\n");
  tpath = join(home, "t.jsonl");
});
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const outboxFiles = () => (existsSync(paths(home).outbox) ? readdirSync(paths(home).outbox) : []);
const logText = () => readFileSync(paths(home).log, "utf8");

describe("harvestSession", () => {
  it("skips with fewer than 2 prompts and advances the offset", async () => {
    writeFileSync(tpath, userLine("only one"));
    const r = await harvestSession({ home, transcriptPath: tpath, sessionId: "s1", push: false, run: async () => { throw new Error("no"); } });
    expect(r.status).toBe("skipped");
    expect(loadState(home).sessions.s1).toBe(statSync(tpath).size);
  });

  it("keeps clean, drops sensitive, writes outbox, advances offset", async () => {
    writeFileSync(tpath, userLine("first prompt") + userLine("second prompt"));
    const run = async () => JSON.stringify([good("Retry with backoff"), good("Deploying AcmeCorp widget")]);
    const r = await harvestSession({ home, transcriptPath: tpath, sessionId: "s1", push: false, run });
    expect(r).toEqual({ status: "ok", kept: 1, dropped: 1 });
    expect(outboxFiles()).toHaveLength(1);
    expect(loadState(home).sessions.s1).toBe(statSync(tpath).size);
    expect(logText()).toContain("term:acmecorp");
  });

  it("errors on prose, leaves offset unchanged and logs the reason", async () => {
    writeFileSync(tpath, userLine("first prompt") + userLine("second prompt"));
    const r = await harvestSession({ home, transcriptPath: tpath, sessionId: "s1", push: false, run: async () => "Sure! Here are signals." });
    expect(r.status).toBe("error");
    expect(loadState(home).sessions.s1).toBeUndefined();
    expect(logText()).toMatch(/status=error .*reason=ParseError/);
  });

  it("releases the lock after an error", async () => {
    writeFileSync(tpath, userLine("a") + userLine("b"));
    const r = await harvestSession({ home, transcriptPath: tpath, sessionId: "s1", push: false, run: async () => "prose" });
    expect(r.status).toBe("error");
    expect(existsSync(paths(home).lock)).toBe(false);
  });

  it("logs a push failure and keeps status ok", async () => {
    writeFileSync(tpath, userLine("a") + userLine("b"));
    const pushFn = async () => { throw new Error("offline"); };
    const r = await harvestSession({ home, transcriptPath: tpath, sessionId: "s1", run: async () => JSON.stringify([good("Backoff")]), pushFn });
    expect(r.status).toBe("ok");
    expect(logText()).toContain("push failed: offline");
    expect(loadState(home).sessions.s1).toBe(statSync(tpath).size);
  });

  it("errors with 'no config' when config is missing", async () => {
    rmSync(paths(home).config);
    writeFileSync(tpath, userLine("a") + userLine("b"));
    const r = await harvestSession({ home, transcriptPath: tpath, sessionId: "s1", push: false, run: async () => "[]" });
    expect(r.status).toBe("error");
    expect(logText()).toContain("no config");
  });

  it("returns locked while the lock is held", async () => {
    writeFileSync(tpath, userLine("a") + userLine("b"));
    let inner: Awaited<ReturnType<typeof harvestSession>> | undefined;
    const run = async () => {
      inner = await harvestSession({ home, transcriptPath: tpath, sessionId: "s1", push: false, run: async () => "[]", lockWaitMs: 0 });
      return "[]";
    };
    const r = await harvestSession({ home, transcriptPath: tpath, sessionId: "s1", push: false, run });
    expect(inner?.status).toBe("locked");
    expect(r.status).toBe("ok");
  });

  it("digests only new lines on a second harvest", async () => {
    writeFileSync(tpath, userLine("old one") + userLine("old two"));
    await harvestSession({ home, transcriptPath: tpath, sessionId: "s1", push: false, run: async () => "[]" });
    appendFileSync(tpath, userLine("new three") + userLine("new four"));
    let seen = "";
    await harvestSession({ home, transcriptPath: tpath, sessionId: "s1", push: false, run: async (p) => { seen = p; return "[]"; } });
    expect(seen).toContain("new three");
    expect(seen).not.toContain("old one");
  });
});

describe("harvestDigest", () => {
  it("runs on a prebuilt digest without touching state", async () => {
    const digest = { sessionId: "s2", title: null, userPrompts: ["a", "b"], assistantText: [], tools: {}, extensions: [] };
    const r = await harvestDigest({ home, digest, sessionId: "s2", source: "prompts-only", run: async () => JSON.stringify([good("Idempotency keys")]), push: false });
    expect(r).toEqual({ status: "ok", kept: 1, dropped: 0 });
    expect(loadState(home).sessions).toEqual({});
    const f = JSON.parse(readFileSync(join(paths(home).outbox, outboxFiles()[0]), "utf8"));
    expect(f.source).toBe("prompts-only");
    expect(f.machine).toBe("m-test");
  });
});

describe("withLock / state / log", () => {
  it("removes a stale lock and retakes it", async () => {
    const lock = paths(home).lock;
    writeFileSync(lock, "old");
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(lock, old, old);
    expect(await withLock(home, async () => "ran")).toBe("ran");
    expect(existsSync(lock)).toBe(false);
  });
  it("releases the lock when fn throws", async () => {
    await expect(withLock(home, async () => { throw new Error("x"); })).rejects.toThrow("x");
    expect(existsSync(paths(home).lock)).toBe(false);
  });
  it("a slow holder whose lock was taken over does not delete the new owner's lock", async () => {
    const lock = paths(home).lock;
    const r = await withLock(home, async () => {
      rmSync(lock);
      writeFileSync(lock, "someone-else-token");
      return "ran";
    });
    expect(r).toBe("ran");
    expect(readFileSync(lock, "utf8")).toBe("someone-else-token");
  });
  it("two contenders on a stale lock end with exactly one owner", async () => {
    const lock = paths(home).lock;
    writeFileSync(lock, "old");
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(lock, old, old);
    let running = 0, maxRunning = 0;
    const fn = async () => {
      running++; maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 100));
      running--;
      return "ran";
    };
    const res = await Promise.all([withLock(home, fn), withLock(home, fn)]);
    expect(res.filter((x) => x === "ran")).toHaveLength(1);
    expect(res.filter((x) => x === "locked")).toHaveLength(1);
    expect(maxRunning).toBe(1);
  });
  it("waits for a held lock when waitMs is given", async () => {
    const first = withLock(home, async () => { await new Promise((r) => setTimeout(r, 300)); return "a"; });
    await new Promise((r) => setTimeout(r, 20));
    const second = await withLock(home, async () => "b", 3000);
    expect(second).toBe("b");
    expect(await first).toBe("a");
  });
  it("returns locked after waitMs elapses", async () => {
    const first = withLock(home, async () => { await new Promise((r) => setTimeout(r, 1500)); return "a"; });
    await new Promise((r) => setTimeout(r, 20));
    expect(await withLock(home, async () => "b", 200)).toBe("locked");
    await first;
  });
  it("loadState tolerates missing/corrupt files; saveState round-trips", () => {
    expect(loadState(home)).toEqual({ sessions: {} });
    writeFileSync(paths(home).state, "{bad");
    expect(loadState(home)).toEqual({ sessions: {} });
    saveState(home, { sessions: { a: 5 } });
    expect(loadState(home).sessions.a).toBe(5);
  });
  it("log appends ISO-timestamped lines", () => {
    log(home, "hello");
    log(home, "again");
    const lines = logText().trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z hello$/);
  });
});

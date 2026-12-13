import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, paths, saveConfig } from "../src/config.js";
import { main } from "../src/cli.js";
import { loadState } from "../src/state.js";
import { backfill } from "../src/backfill.js";

let home: string;
let claudeHome: string;
let outs: string[];
let errs: string[];
const io = () => ({ home, claudeHome, out: (s: string) => outs.push(s), err: (s: string) => errs.push(s) });
const cfg = { machineId: "mid-123", repoSshUrl: "git@example.com:x/y.git", authorName: "N", authorEmail: "e@x.io", salt: "s", model: "haiku" };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ae-home-"));
  claudeHome = mkdtempSync(join(tmpdir(), "ae-claude-"));
  outs = [];
  errs = [];
  delete process.env.ARTICLE_ENGINE_HARVESTING;
});
afterEach(() => {
  for (const d of [home, claudeHome]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  delete process.env.ARTICLE_ENGINE_HARVESTING;
});

const stdin = (o: object) => async () => JSON.stringify(o);
const fakeSpawn = () => {
  const unref = vi.fn();
  const spawn = vi.fn(() => ({ unref, on: vi.fn() }));
  return { spawn: spawn as never, spy: spawn, unref };
};

describe("hook-session-end", () => {
  it("does nothing when the guard env is set", async () => {
    saveConfig(home, cfg);
    process.env.ARTICLE_ENGINE_HARVESTING = "1";
    const f = fakeSpawn();
    expect(await main(["hook-session-end"], { ...io(), spawn: f.spawn, readStdin: stdin({ session_id: "a", transcript_path: "/t" }) })).toBe(0);
    expect(f.spy).not.toHaveBeenCalled();
  });
  it("exits 0 without config and spawns nothing", async () => {
    const f = fakeSpawn();
    expect(await main(["hook-session-end"], { ...io(), spawn: f.spawn, readStdin: stdin({ session_id: "a", transcript_path: "/t" }) })).toBe(0);
    expect(f.spy).not.toHaveBeenCalled();
  });
  it("spawns a detached harvest child and unrefs it", async () => {
    saveConfig(home, cfg);
    const f = fakeSpawn();
    expect(await main(["hook-session-end"], { ...io(), cliPath: "/x/cli.mjs", spawn: f.spawn, readStdin: stdin({ session_id: "s1", transcript_path: "/t.jsonl" }) })).toBe(0);
    const call = f.spy.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    expect(call[0]).toBe(process.execPath);
    expect(call[1]).toEqual(["/x/cli.mjs", "harvest", "--transcript", "/t.jsonl", "--session", "s1"]);
    expect(call[2]).toMatchObject({ detached: true, stdio: "ignore", windowsHide: true });
    expect(f.unref).toHaveBeenCalled();
  });
  it("exits 0 on bad stdin or spawn failure", async () => {
    saveConfig(home, cfg);
    expect(await main(["hook-session-end"], { ...io(), readStdin: async () => "not json" })).toBe(0);
    const boom = (() => {
      throw new Error("x");
    }) as never;
    expect(await main(["hook-session-end"], { ...io(), spawn: boom, readStdin: stdin({ session_id: "a", transcript_path: "/t" }) })).toBe(0);
  });
});

describe("setup", () => {
  const args = ["setup", "--repo", "git@github.com:o/r.git", "--email", "me@x.io", "--name", "Me"];
  it("creates config, key, terms and cli-path, prints pubkey", async () => {
    mkdirSync(join(claudeHome, "projects"), { recursive: true });
    writeFileSync(join(claudeHome, "history.jsonl"), JSON.stringify({ display: "hi", project: "C:\\dev\\acmewidgets", sessionId: "q" }) + "\n");
    mkdirSync(join(claudeHome, "projects", "p1"));
    const toolUse = { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "C:\\w\\Globex.Payments.Api\\Startup.cs" } }] } };
    writeFileSync(join(claudeHome, "projects", "p1", "s.jsonl"), JSON.stringify(toolUse) + "\n");
    expect(await main(args, { ...io(), cliPath: "/abs/cli.mjs" })).toBe(0);
    const c = loadConfig(home)!;
    expect(c.machineId).toMatch(/^[0-9a-f-]{36}$/);
    expect(c.salt).toMatch(/^[0-9a-f]{64}$/);
    expect(c.model).toBe("haiku");
    const p = paths(home);
    const pub = readFileSync(p.key + ".pub", "utf8");
    expect(pub).toContain(`article-engine-${c.machineId.slice(0, 8)}`);
    expect(outs.join("\n")).toContain(pub.trim());
    const terms = readFileSync(p.terms, "utf8");
    expect(terms.startsWith("#")).toBe(true);
    expect(terms).toContain("acmewidgets");
    expect(terms.split(/\r?\n/)).toEqual(expect.arrayContaining(["Globex", "Globex.Payments"]));
    expect(readFileSync(join(home, "cli-path"), "utf8").trim()).toBe("/abs/cli.mjs");
  });
  it("is idempotent and --force regenerates", async () => {
    await main(args, io());
    const first = loadConfig(home)!;
    const pub1 = readFileSync(paths(home).key + ".pub", "utf8");
    outs = [];
    expect(await main(args, io())).toBe(0);
    expect(outs[0]).toBe("already set up");
    expect(outs.join("\n")).toContain(pub1.trim());
    expect(loadConfig(home)).toEqual(first);
    expect(await main([...args, "--force"], io())).toBe(0);
    expect(loadConfig(home)!.machineId).not.toBe(first.machineId);
    expect(readFileSync(paths(home).key + ".pub", "utf8")).not.toBe(pub1);
  });
  it("fails on Node < 20", async () => {
    expect(await main(args, { ...io(), nodeVersion: "18.19.0" })).toBe(1);
    expect(errs.join("")).toMatch(/Node 20/);
    expect(loadConfig(home)).toBeNull();
  });
  it("fails without required flags", async () => {
    expect(await main(["setup"], io())).toBe(1);
    expect(errs.join("")).toMatch(/--repo/);
  });
});

describe("deny / status / errors", () => {
  it("deny appends terms, creating the file", async () => {
    expect(await main(["deny", "foo", "bar"], io())).toBe(0);
    expect(readFileSync(paths(home).terms, "utf8")).toBe("foo\nbar\n");
    await main(["deny", "baz"], io());
    expect(readFileSync(paths(home).terms, "utf8")).toBe("foo\nbar\nbaz\n");
  });
  it("deny with no terms fails", async () => {
    expect(await main(["deny"], io())).toBe(1);
  });
  it("status prints id, outbox, sessions and last 5 log lines", async () => {
    saveConfig(home, cfg);
    mkdirSync(paths(home).outbox, { recursive: true });
    writeFileSync(join(paths(home).outbox, "a.json"), "{}");
    writeFileSync(join(home, "state.json"), JSON.stringify({ sessions: { a: 1, b: 2 } }));
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(paths(home).log, Array.from({ length: 8 }, (_, i) => `line${i}`).join("\n") + "\n");
    expect(await main(["status"], io())).toBe(0);
    const t = outs.join("\n");
    expect(t).toContain("mid-123");
    expect(t).toContain("outbox: 1");
    expect(t).toContain("sessions tracked: 2");
    expect(t).toContain("line7");
    expect(t).toContain("line3");
    expect(t).not.toContain("line2");
  });
  it("status without config says not set up", async () => {
    await main(["status"], io());
    expect(outs.join("")).toContain("not set up");
  });
  it("push without config and unknown command fail with exit 1", async () => {
    expect(await main(["push"], io())).toBe(1);
    expect(errs.join("")).toMatch(/not set up/);
    expect(await main(["nope"], io())).toBe(1);
  });
});

describe("push", () => {
  it("waits for a held harvest lock before touching the clone", async () => {
    const bare = join(home, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { windowsHide: true });
    saveConfig(home, { ...cfg, repoSshUrl: bare });
    writeFileSync(paths(home).lock, "someone-else\n1 now\n");
    let settled = false;
    const p = main(["push"], io()).then((c) => ((settled = true), c));
    await new Promise((r) => setTimeout(r, 2500));
    expect(settled).toBe(false);
    expect(existsSync(paths(home).repo)).toBe(false);
    rmSync(paths(home).lock);
    expect(await p).toBe(0);
    expect(outs).toContain("pushed 0");
    expect(existsSync(paths(home).lock)).toBe(false);
  }, 60_000);
});

describe("backfill", () => {
  const sig = JSON.stringify([{ concept: "Idempotent retries", category: "pattern", why_relevant: "Retries needed to be safe.", depth_hint: "relied on it", tech: ["HTTP"] }]);
  const line = (t: string) => JSON.stringify({ type: "user", message: { role: "user", content: t } });
  const transcript = (name: string, tag: string, mtimeSec: number) => {
    const dir = join(claudeHome, "projects", "p1");
    mkdirSync(dir, { recursive: true });
    const f = join(dir, name + ".jsonl");
    writeFileSync(f, [line(`${tag} question one please`), line(`${tag} question two please`)].join("\n") + "\n");
    utimesSync(f, mtimeSec, mtimeSec);
  };
  const outboxSignals = () => readdirSync(paths(home).outbox).map((f) => JSON.parse(readFileSync(join(paths(home).outbox, f), "utf8")));
  const unreachable = () => saveConfig(home, { ...cfg, repoSshUrl: join(home, "nonexistent-remote") });

  it("harvests transcripts oldest first, then prompts-only history with right sources", async () => {
    unreachable();
    transcript("newer", "NEWER", 2_000_000);
    transcript("older", "OLDER", 1_000_000);
    writeFileSync(
      join(claudeHome, "history.jsonl"),
      [
        { display: "has transcript prompt one", sessionId: "older" },
        { display: "orphan prompt number one", sessionId: "orph" },
        { display: "/clear", sessionId: "orph" },
        { display: "orphan prompt number two", sessionId: "orph" },
      ].map((h) => JSON.stringify(h)).join("\n") + "\n",
    );
    const prompts: string[] = [];
    // Distinct concept per call so signal ids differ and none overwrite each other.
    const run = vi.fn(async (p: string) => {
      prompts.push(p);
      return JSON.stringify([{ concept: `Concept ${prompts.length}`, category: "pattern", why_relevant: "Relevant to the work.", depth_hint: "relied on it", tech: ["HTTP"] }]);
    });
    const r = await backfill({ home, claudeHome, run, out: (s) => outs.push(s) });
    expect(r.failedPush).toBeTruthy();
    expect(r.ok).toBe(true);
    expect(outs).toContain("3/3");
    expect(outs).toContain("done: ok=3 skipped=0 error=0 locked=0");
    expect(run).toHaveBeenCalledTimes(3);
    expect(prompts[0]).toContain("OLDER");
    expect(prompts[1]).toContain("NEWER");
    expect(prompts[2]).toContain("orphan prompt number two");
    expect(prompts[2]).not.toContain("/clear");
    expect(prompts[2]).not.toContain("has transcript prompt");
    const sources = outboxSignals().map((s) => s.source).sort();
    expect(sources).toEqual(["prompts-only", "session", "session"]);
    const st = loadState(home);
    expect(st.sessions["history:orph"]).toBe(1);
    expect(st.sessions["history:older"]).toBeUndefined();
    const run2 = vi.fn(async () => sig);
    await backfill({ home, claudeHome, run: run2, out: () => {} });
    expect(run2).not.toHaveBeenCalled();
  });

  it("does not hide failures: all-rejecting run gives error counts and exit 1", async () => {
    unreachable();
    transcript("a", "AAA", 1_000_000);
    transcript("b", "BBB", 2_000_000);
    const run = async () => {
      throw new Error("claude missing");
    };
    const code = await main(["backfill"], { ...io(), run });
    expect(code).toBe(1);
    expect(outs).toContain("done: ok=0 skipped=0 error=2 locked=0");
    expect(errs.join("\n")).toMatch(/error=2/);
  });
});

describe("dist bundle", () => {
  it("contains the bundled extract prompt", () => {
    const md = readFileSync("src/prompts/extract.md", "utf8");
    const distinctive = md.split("\n").find((l) => l.startsWith("The digest follows the line"))!;
    expect(distinctive).toBeTruthy();
    const dist = readFileSync("dist/cli.mjs", "utf8");
    expect(dist).toContain(distinctive.slice(0, 60));
  });
  it("runs as an executable (status, not set up)", () => {
    const out = execFileSync("node", ["dist/cli.mjs", "status"], { encoding: "utf8", env: { ...process.env, ARTICLE_ENGINE_HOME: home } });
    expect(out).toContain("not set up");
  });
});

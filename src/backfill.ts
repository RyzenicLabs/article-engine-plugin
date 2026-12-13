import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename, join } from "node:path";
import { loadConfig } from "./config.js";
import { runClaude, type RunClaude } from "./extract.js";
import { harvestDigest, harvestSession } from "./harvest.js";
import { log } from "./log.js";
import { loadState, saveState, withLock } from "./state.js";
import { pushOutbox } from "./sync.js";
import type { Digest } from "./transcript.js";

export type Tally = { ok: number; skipped: number; error: number; locked: number };

const LOCK_WAIT_MS = 10 * 60_000;

function transcripts(claudeHome: string): { file: string; mtime: number }[] {
  const root = join(claudeHome, "projects");
  const out: { file: string; mtime: number }[] = [];
  if (!existsSync(root)) return out;
  for (const d of readdirSync(root)) {
    let files: string[] = [];
    try {
      files = readdirSync(join(root, d)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const file = join(root, d, f);
      try {
        out.push({ file, mtime: statSync(file).mtimeMs });
      } catch {
        /* vanished */
      }
    }
  }
  return out.sort((a, b) => a.mtime - b.mtime);
}

async function historyGroups(claudeHome: string, skip: Set<string>): Promise<Map<string, string[]>> {
  const groups = new Map<string, string[]>();
  const file = join(claudeHome, "history.jsonl");
  if (!existsSync(file)) return groups;
  const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    try {
      const e = JSON.parse(line) as { display?: unknown; sessionId?: unknown };
      if (typeof e.sessionId !== "string" || typeof e.display !== "string" || skip.has(e.sessionId)) continue;
      const d = e.display.trim();
      if (!d || d.startsWith("/")) continue;
      (groups.get(e.sessionId) ?? groups.set(e.sessionId, []).get(e.sessionId)!).push(d);
    } catch {
      /* skip malformed line */
    }
  }
  return groups;
}

export async function backfill(o: {
  home: string;
  claudeHome: string;
  run?: RunClaude;
  out: (s: string) => void;
}): Promise<{ failedPush: string | null; tally: Tally; ok: boolean }> {
  const { home, claudeHome, out } = o;
  const run = o.run ?? runClaude;
  const files = transcripts(claudeHome);
  const stems = new Set(files.map((f) => basename(f.file, ".jsonl")));
  const doneState = loadState(home);
  const groups = [...(await historyGroups(claudeHome, stems))].filter(([id]) => doneState.sessions[`history:${id}`] === undefined);
  const total = files.length + groups.length;
  let n = 0;
  const tally: Tally = { ok: 0, skipped: 0, error: 0, locked: 0 };

  for (const f of files) {
    const r = await harvestSession({ home, transcriptPath: f.file, sessionId: basename(f.file, ".jsonl"), run, push: false });
    tally[r.status]++;
    out(`${++n}/${total}`);
  }

  for (const [id, prompts] of groups) {
    const digest: Digest = { sessionId: id, title: null, userPrompts: prompts, assistantText: [], tools: {}, extensions: [] };
    const res = await withLock(
      home,
      async () => {
        if (loadState(home).sessions[`history:${id}`] !== undefined) return { status: "skipped" as const };
        const r = await harvestDigest({ home, digest, sessionId: id, source: "prompts-only", run, push: false });
        if (r.status !== "error") {
          const state = loadState(home);
          state.sessions[`history:${id}`] = 1;
          saveState(home, state);
        }
        return r;
      },
      LOCK_WAIT_MS,
    );
    if (res === "locked") {
      log(home, `session=history:${id} status=locked`);
      tally.locked++;
    } else tally[res.status]++;
    out(`${++n}/${total}`);
  }

  out(`done: ok=${tally.ok} skipped=${tally.skipped} error=${tally.error} locked=${tally.locked}`);
  const attempted = tally.ok + tally.error;
  const ok = tally.error === 0 && tally.locked === 0 && !(attempted > 0 && tally.error === attempted);
  const cfg = loadConfig(home);
  if (!cfg) return { failedPush: "no config", tally, ok };
  try {
    // Runs after every per-item lock above is released, so taking the lock here cannot self-deadlock.
    const r = await withLock(home, () => pushOutbox(home, cfg), LOCK_WAIT_MS);
    if (r === "locked") throw new Error("another harvest still holds the lock");
    out(`pushed ${r.pushed}`);
    return { failedPush: null, tally, ok };
  } catch (e) {
    const msg = (e as Error).message;
    log(home, `backfill push failed: ${msg}`);
    return { failedPush: msg, tally, ok };
  }
}

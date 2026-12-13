import { existsSync } from "node:fs";
import { loadConfig, paths } from "./config.js";
import { buildExtractionPrompt, parseSignals, runClaude, toSignal, type RunClaude, type Signal } from "./extract.js";
import { gateSignals } from "./gate.js";
import { log } from "./log.js";
import { loadState, saveState, withLock } from "./state.js";
import { pushOutbox, writeOutbox } from "./sync.js";
import { loadTerms } from "./terms.js";
import { digestTranscript, renderDigest, type Digest } from "./transcript.js";

export type HarvestResult = { status: "ok" | "skipped" | "locked" | "error"; kept: number; dropped: number };

const LOCK_WAIT_MS = 10 * 60_000;

const today = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/** Pipeline from the skip check onward. Takes no lock and never touches state offsets. */
export async function harvestDigest(opts: {
  home: string;
  digest: Digest;
  sessionId: string;
  source: Signal["source"];
  run?: RunClaude;
  push?: boolean;
  /** Test seam; defaults to pushOutbox. */
  pushFn?: typeof pushOutbox;
}): Promise<{ status: "ok" | "skipped" | "error"; kept: number; dropped: number }> {
  const { home, digest, sessionId, source } = opts;
  const fail = (reason: string) => {
    log(home, `session=${sessionId} status=error kept=0 dropped=0 reason=${reason}`);
    return { status: "error" as const, kept: 0, dropped: 0 };
  };
  try {
    const cfg = loadConfig(home);
    if (!cfg) return fail("no config");
    const termsFile = paths(home).terms;
    const terms = existsSync(termsFile) ? loadTerms(termsFile) : [];

    if (digest.userPrompts.length < 2) {
      log(home, `session=${sessionId} status=skipped kept=0 dropped=0`);
      return { status: "skipped", kept: 0, dropped: 0 };
    }

    const prompt = buildExtractionPrompt(renderDigest(digest));
    const raw = await (opts.run ?? runClaude)(prompt, cfg.model);
    const signals = parseSignals(raw).map((r) => toSignal(r, { machine: cfg.machineId, sessionId, date: today(), source }));
    const { kept, dropped } = gateSignals(signals, terms);
    writeOutbox(home, kept);
    // Reasons may include sensitive terms: this log is local-only and never pushed.
    const reasons = dropped.map((d) => `${d.id}:${d.reason}`).join(",");
    log(home, `session=${sessionId} status=ok kept=${kept.length} dropped=${dropped.length} reasons=[${reasons}]`);

    if (opts.push ?? true) {
      try {
        const { pushed } = await (opts.pushFn ?? pushOutbox)(home, cfg);
        log(home, `session=${sessionId} push ok pushed=${pushed}`);
      } catch (e) {
        log(home, `session=${sessionId} push failed: ${(e as Error).message}`);
      }
    }
    return { status: "ok", kept: kept.length, dropped: dropped.length };
  } catch (e) {
    return fail(`${(e as Error).name}: ${(e as Error).message}`);
  }
}

export async function harvestSession(opts: {
  home: string;
  transcriptPath: string;
  sessionId: string;
  run?: RunClaude;
  push?: boolean;
  pushFn?: typeof pushOutbox;
  /** How long to wait for another harvest to finish before giving up. Default 10 min. */
  lockWaitMs?: number;
}): Promise<HarvestResult> {
  const { home, transcriptPath, sessionId } = opts;
  const res = await withLock(home, async (): Promise<HarvestResult> => {
    try {
      const offset = loadState(home).sessions[sessionId] ?? 0;
      const { digest, endOffset } = await digestTranscript(transcriptPath, offset);
      const r = await harvestDigest({ home, digest, sessionId, source: "session", run: opts.run, push: opts.push, pushFn: opts.pushFn });
      if (r.status !== "error") {
        const state = loadState(home);
        state.sessions[sessionId] = endOffset;
        saveState(home, state);
      }
      return r;
    } catch (e) {
      log(home, `session=${sessionId} status=error kept=0 dropped=0 reason=${(e as Error).message}`);
      return { status: "error", kept: 0, dropped: 0 };
    }
  }, opts.lockWaitMs ?? LOCK_WAIT_MS);
  if (res === "locked") {
    log(home, `session=${sessionId} status=locked kept=0 dropped=0`);
    return { status: "locked", kept: 0, dropped: 0 };
  }
  return res;
}

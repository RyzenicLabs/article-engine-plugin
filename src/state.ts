import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { paths } from "./config.js";

export type State = { sessions: Record<string, number> };

const STALE_LOCK_MS = 10 * 60_000;

export function loadState(home: string): State {
  try {
    const s = JSON.parse(readFileSync(paths(home).state, "utf8"));
    if (s && typeof s === "object" && s.sessions && typeof s.sessions === "object") return s as State;
  } catch {
    /* missing or corrupt: start fresh */
  }
  return { sessions: {} };
}

export function saveState(home: string, s: State): void {
  mkdirSync(home, { recursive: true });
  const file = paths(home).state;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Creates the lock with our token. EEXIST/EPERM/EBUSY (Windows) all mean "held". */
function tryCreate(lock: string, token: string): boolean {
  try {
    const fd = openSync(lock, "wx");
    try {
      writeFileSync(fd, `${token}\n${process.pid} ${new Date().toISOString()}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "EPERM" || code === "EBUSY") return false;
    throw e;
  }
}

/** Atomically moves a stale lock aside (only one contender wins the rename), then deletes it. */
function takeOverStale(lock: string): void {
  let mtime: number;
  try {
    mtime = statSync(lock).mtimeMs;
  } catch {
    return; // vanished; the caller retries the create
  }
  if (Date.now() - mtime <= STALE_LOCK_MS) return;
  const aside = `${lock}.stale.${randomUUID()}`;
  try {
    renameSync(lock, aside);
  } catch {
    return; // someone else won the rename
  }
  try {
    // We may have moved a fresh lock created just after our stat: put it back if the slot is free.
    if (Date.now() - statSync(aside).mtimeMs <= STALE_LOCK_MS && !existsSync(lock)) renameSync(aside, lock);
    else rmSync(aside, { force: true });
  } catch {
    rmSync(aside, { force: true });
  }
}

function release(lock: string, token: string): void {
  try {
    if (readFileSync(lock, "utf8").split("\n")[0] === token) rmSync(lock, { force: true });
  } catch {
    /* already gone */
  }
}

const POLL_MS = 1000;

export async function withLock<T>(home: string, fn: () => Promise<T>, waitMs = 0): Promise<T | "locked"> {
  mkdirSync(home, { recursive: true });
  const lock = paths(home).lock;
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (tryCreate(lock, token)) break;
    takeOverStale(lock);
    if (tryCreate(lock, token)) break;
    if (Date.now() + POLL_MS > deadline) return "locked";
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  try {
    return await fn();
  } finally {
    release(lock, token);
  }
}

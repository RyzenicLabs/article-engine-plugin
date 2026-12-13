import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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

function tryCreate(lock: string): boolean {
  try {
    const fd = openSync(lock, "wx");
    try {
      writeFileSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

export async function withLock<T>(home: string, fn: () => Promise<T>): Promise<T | "locked"> {
  mkdirSync(home, { recursive: true });
  const lock = paths(home).lock;
  if (!tryCreate(lock)) {
    let stale = false;
    try {
      stale = Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS;
    } catch {
      /* vanished: retry below */
    }
    if (!stale) return "locked";
    rmSync(lock, { force: true });
    if (!tryCreate(lock)) return "locked";
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

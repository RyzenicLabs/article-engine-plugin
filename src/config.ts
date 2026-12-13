import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Config = {
  machineId: string;
  repoSshUrl: string;
  authorName: string;
  authorEmail: string;
  salt: string;
  model: string;
};

export function engineHome(): string {
  return process.env.ARTICLE_ENGINE_HOME || join(homedir(), ".article-engine");
}

export function paths(home: string) {
  return {
    config: join(home, "config.json"),
    terms: join(home, "sensitive-terms.txt"),
    key: join(home, "key", "id_ed25519"),
    repo: join(home, "repo"),
    outbox: join(home, "outbox"),
    state: join(home, "state.json"),
    lock: join(home, "harvest.lock"),
    log: join(home, "logs", "harvest.log"),
  };
}

export function loadConfig(home: string): Config | null {
  try {
    return JSON.parse(readFileSync(paths(home).config, "utf8")) as Config;
  } catch {
    return null;
  }
}

/** Creates the home dir owner-only (0700; best-effort, ignored on Windows). */
export function ensureHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
}

/** Atomic (temp file + rename) and owner-only (0600): the config holds the salt. */
export function saveConfig(home: string, c: Config): void {
  ensureHome(home);
  const file = paths(home).config;
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

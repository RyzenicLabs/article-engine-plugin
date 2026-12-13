import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

export function saveConfig(home: string, c: Config): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(paths(home).config, JSON.stringify(c, null, 2) + "\n");
}

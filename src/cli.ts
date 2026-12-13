import { spawn as nodeSpawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { backfill } from "./backfill.js";
import { engineHome, ensureHome, loadConfig, paths } from "./config.js";
import type { RunClaude } from "./extract.js";
import { harvestSession } from "./harvest.js";
import { loadState, withLock } from "./state.js";
import { pushOutbox } from "./sync.js";
import { setup } from "./setup.js";

const VERSION = "0.1.0";
const STDIN_CAP_MS = 2000;
const LOCK_WAIT_MS = 10 * 60_000;

export type Deps = {
  home?: string;
  claudeHome?: string;
  cliPath?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  spawn?: typeof nodeSpawn;
  readStdin?: () => Promise<string>;
  run?: RunClaude;
  nodeVersion?: string;
};

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function readStdinCapped(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(t);
      process.stdin.pause();
      resolve(data);
    };
    const t = setTimeout(done, STDIN_CAP_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

async function hookSessionEnd(d: Required<Pick<Deps, "home" | "cliPath">> & Deps): Promise<void> {
  try {
    if (process.env.ARTICLE_ENGINE_HARVESTING) return;
    if (!loadConfig(d.home)) return;
    const input = JSON.parse(await (d.readStdin ?? readStdinCapped)()) as { session_id?: string; transcript_path?: string };
    if (!input.session_id || !input.transcript_path) return;
    const child = (d.spawn ?? nodeSpawn)(
      process.execPath,
      [d.cliPath, "harvest", "--transcript", input.transcript_path, "--session", input.session_id],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.on?.("error", () => {});
    child.unref();
  } catch {
    /* the hook must never fail or slow session exit */
  }
}

function status(home: string, out: (s: string) => void): void {
  const cfg = loadConfig(home);
  if (!cfg) return out("not set up");
  const p = paths(home);
  const outbox = existsSync(p.outbox) ? readdirSync(p.outbox).filter((f) => f.endsWith(".json")).length : 0;
  out(`machine id: ${cfg.machineId}`);
  out(`repo: ${cfg.repoSshUrl}`);
  out(`outbox: ${outbox}`);
  out(`sessions tracked: ${Object.keys(loadState(home).sessions).length}`);
  let lines: string[] = [];
  try {
    lines = readFileSync(p.log, "utf8").split(/\r?\n/).filter(Boolean).slice(-5);
  } catch {
    /* no log yet */
  }
  out("last log lines:");
  for (const l of lines) out(`  ${l}`);
}

/** Returns the process exit code. */
export async function main(argv: string[], deps: Deps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const home = deps.home ?? engineHome();
  const cliPath = deps.cliPath ?? fileURLToPath(import.meta.url);
  const [cmd, ...args] = argv;

  if (cmd === "--version") {
    out(VERSION);
    return 0;
  }
  if (cmd === "hook-session-end") {
    await hookSessionEnd({ ...deps, home, cliPath });
    return 0;
  }
  try {
    switch (cmd) {
      case "harvest": {
        const transcriptPath = flag(args, "--transcript");
        const sessionId = flag(args, "--session");
        if (!transcriptPath || !sessionId) throw new Error("harvest requires --transcript <path> --session <id>");
        const r = await harvestSession({ home, transcriptPath, sessionId, run: deps.run });
        out(`${r.status} kept=${r.kept} dropped=${r.dropped}`);
        return r.status === "error" ? 1 : 0;
      }
      case "setup":
        for (const l of await setup({
          home,
          claudeHome: deps.claudeHome ?? join(homedir(), ".claude"),
          cliPath,
          repo: flag(args, "--repo"),
          email: flag(args, "--email"),
          name: flag(args, "--name"),
          force: args.includes("--force"),
          nodeVersion: deps.nodeVersion,
        }))
          out(l);
        return 0;
      case "deny": {
        if (args.length === 0) throw new Error("deny requires at least one term");
        ensureHome(home);
        const f = paths(home).terms;
        const cur = existsSync(f) ? readFileSync(f, "utf8") : "";
        const prefix = cur !== "" && !cur.endsWith("\n") ? "\n" : "";
        appendFileSync(f, prefix + args.join("\n") + "\n");
        out(`added ${args.length} term(s)`);
        return 0;
      }
      case "status":
        status(home, out);
        return 0;
      case "push": {
        const cfg = loadConfig(home);
        if (!cfg) throw new Error("not set up; run setup first");
        // All git use on the shared clone is serialized under the harvest lock.
        const r = await withLock(home, () => pushOutbox(home, cfg), LOCK_WAIT_MS);
        if (r === "locked") throw new Error("another harvest still holds the lock; try push again later");
        out(`pushed ${r.pushed}`);
        return 0;
      }
      case "backfill": {
        if (!loadConfig(home)) throw new Error("not set up; run setup first");
        const { failedPush, ok, tally } = await backfill({ home, claudeHome: deps.claudeHome ?? join(homedir(), ".claude"), run: deps.run, out });
        if (!ok) err(`backfill had failures (error=${tally.error} locked=${tally.locked}); see ${paths(home).log}`);
        if (failedPush) err(`push failed (signals stay in the outbox; run push later): ${failedPush}`);
        return !ok || failedPush ? 1 : 0;
      }
      default:
        err("usage: article-engine <hook-session-end|harvest|setup|deny|status|push|backfill|--version>");
        return 1;
    }
  } catch (e) {
    err((e as Error).message);
    return 1;
  }
}

function isEntry(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  // exitCode, not exit(): lets piped stdout/stderr flush before the process ends.
  main(process.argv.slice(2)).then((c) => {
    process.exitCode = c;
  });
}

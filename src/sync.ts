import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "./config.js";
import { ensureHome, paths } from "./config.js";
import type { Signal } from "./extract.js";
import { gateSignals } from "./gate.js";
import { log } from "./log.js";
import { denyHashes, loadTerms } from "./terms.js";

const GIT_TIMEOUT_MS = 60_000;

/**
 * The env for every git child: the user's env minus anything that can redirect git or ssh
 * (all GIT_* vars, askpass helpers), with global and system config replaced by an empty file
 * so user-level url.insteadOf, credential helpers, includes etc. cannot touch the clone.
 */
export function gitEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^GIT_/i.test(k) || /^SSH_ASKPASS$/i.test(k)) continue;
    env[k] = v;
  }
  ensureHome(home);
  const empty = join(home, "gitconfig-empty");
  if (!existsSync(empty)) writeFileSync(empty, "");
  env.GIT_CONFIG_GLOBAL = empty;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function git(home: string, cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf8",
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        env: gitEnv(home),
      },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`git ${args.join(" ")} failed: ${stderr || err.message}`));
        else resolve(stdout);
      },
    );
  });
}

function sshCommand(home: string): string {
  const key = paths(home).key.replace(/\\/g, "/");
  const knownHosts = join(home, "known_hosts").replace(/\\/g, "/");
  // -F none: the user's ~/.ssh/config Host blocks never apply; known_hosts is private to us.
  return (
    `ssh -F none -i "${key}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new ` +
    `-o UserKnownHostsFile="${knownHosts}" -o BatchMode=yes`
  );
}

export function writeOutbox(home: string, signals: Signal[]): void {
  const dir = paths(home).outbox;
  mkdirSync(dir, { recursive: true });
  for (const s of signals) writeFileSync(join(dir, `${s.id}.json`), JSON.stringify(s, null, 2) + "\n");
}

export async function ensureClone(home: string, cfg: Config): Promise<void> {
  const { repo } = paths(home);
  const ssh = sshCommand(home);
  if (!existsSync(join(repo, ".git"))) {
    mkdirSync(dirname(repo), { recursive: true });
    await git(home, dirname(repo), ["clone", "-c", `core.sshCommand=${ssh}`, cfg.repoSshUrl, repo]);
  }
  const hooks = join(home, "empty-hooks");
  mkdirSync(hooks, { recursive: true });
  const local: [string, string][] = [
    ["user.name", cfg.authorName],
    ["user.email", cfg.authorEmail],
    ["core.sshCommand", ssh],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", hooks.replace(/\\/g, "/")],
    ["core.autocrlf", "false"],
    ["pull.rebase", "true"],
  ];
  for (const [k, v] of local) await git(home, repo, ["config", "--local", k, v]);
}

export type PushOptions = { beforePush?: () => Promise<void> };

async function ok(home: string, repo: string, args: string[]): Promise<boolean> {
  try {
    await git(home, repo, args);
    return true;
  } catch {
    return false;
  }
}

async function abortRebase(home: string, repo: string): Promise<void> {
  if (existsSync(join(repo, ".git", "rebase-merge")) || existsSync(join(repo, ".git", "rebase-apply"))) {
    await ok(home, repo, ["rebase", "--abort"]);
  }
}

async function pull(home: string, repo: string): Promise<void> {
  try {
    await git(home, repo, ["pull", "--rebase", "--autostash"]);
  } catch (e) {
    await abortRebase(home, repo);
    throw e;
  }
}

async function unpushedCount(home: string, repo: string): Promise<number> {
  for (const args of [["rev-list", "--count", "@{u}..HEAD"], ["rev-list", "--count", "HEAD"]]) {
    try {
      return parseInt((await git(home, repo, args)).trim(), 10) || 0;
    } catch {
      /* try next */
    }
  }
  return 0;
}

async function pushWithRetry(home: string, repo: string, remoteHasBranch: boolean): Promise<void> {
  const args = remoteHasBranch ? ["push", "origin", "HEAD"] : ["push", "-u", "origin", "HEAD:main"];
  try {
    await git(home, repo, args);
  } catch {
    await pull(home, repo);
    await git(home, repo, args);
  }
}

/**
 * Re-runs the gate on every queued signal against the CURRENT terms file, so terms added
 * after a signal was queued still apply. Failing or unreadable files are deleted and their
 * reasons logged locally. Returns the outbox file names that may be pushed.
 */
function regateOutbox(home: string, terms: string[]): string[] {
  const { outbox } = paths(home);
  const files = existsSync(outbox) ? readdirSync(outbox).filter((f) => f.endsWith(".json")) : [];
  const keep: string[] = [];
  const dropped: string[] = [];
  for (const f of files) {
    const id = f.slice(0, -".json".length);
    let reason: string | null;
    try {
      const s = JSON.parse(readFileSync(join(outbox, f), "utf8")) as Signal;
      if (!s || typeof s !== "object") throw new Error("not an object");
      reason = gateSignals([s], terms).dropped[0]?.reason ?? null;
    } catch {
      reason = "unparseable";
    }
    if (reason === null) keep.push(f);
    else {
      rmSync(join(outbox, f), { force: true });
      dropped.push(`${id}:${reason}`);
    }
  }
  // Reasons may name sensitive terms: this log is local-only and never pushed.
  if (dropped.length > 0) log(home, `push dropped ${dropped.length} queued signal(s) reasons=[${dropped.join(",")}]`);
  return keep;
}

export async function pushOutbox(home: string, cfg: Config, opts: PushOptions = {}): Promise<{ pushed: number }> {
  const p = paths(home);
  const terms = existsSync(p.terms) ? loadTerms(p.terms) : [];
  const files = regateOutbox(home, terms);
  await ensureClone(home, cfg);
  const repo = p.repo;

  // Self-heal a clone left mid-rebase or dirty by an earlier failed run.
  await abortRebase(home, repo);
  const remoteHasBranch = (await git(home, repo, ["ls-remote", "--heads", "origin"])).trim().length > 0;
  if (remoteHasBranch && (await ok(home, repo, ["rev-parse", "--verify", "-q", "HEAD"]))) {
    if ((await unpushedCount(home, repo)) === 0) await ok(home, repo, ["reset", "--hard", "@{u}"]);
    await ok(home, repo, ["clean", "-fdq", "--", "signals", "denyhashes"]);
    await pull(home, repo);
  } else {
    await ok(home, repo, ["clean", "-fdq", "--", "signals", "denyhashes"]);
  }

  const sigDir = join(repo, "signals", cfg.machineId);
  if (files.length > 0) {
    mkdirSync(sigDir, { recursive: true });
    for (const f of files) copyFileSync(join(p.outbox, f), join(sigDir, f));
  }

  const dhRel = `denyhashes/${cfg.machineId}.txt`;
  mkdirSync(join(repo, "denyhashes"), { recursive: true });
  writeFileSync(join(repo, dhRel), [`salt:${cfg.salt}`, ...denyHashes(cfg.salt, terms)].join("\n") + "\n");

  const sigRel = `signals/${cfg.machineId}`;
  await git(home, repo, ["add", "--", dhRel, ...(existsSync(sigDir) ? [sigRel] : [])]);

  const staged = (await git(home, repo, ["diff", "--cached", "--name-only"])).split("\n").filter(Boolean);
  const clearOutbox = () => {
    for (const f of files) rmSync(join(p.outbox, f), { force: true });
  };
  if (staged.length === 0) {
    // Identical copies are already committed; a previous run may not have pushed them.
    if ((await unpushedCount(home, repo)) > 0) {
      if (opts.beforePush) await opts.beforePush();
      await pushWithRetry(home, repo, remoteHasBranch);
    }
    clearOutbox();
    return { pushed: 0 };
  }

  const added = staged.filter((f) => f.startsWith(`${sigRel}/`)).length;
  await git(home, repo, ["-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", `signals: ${cfg.machineId} +${added}`]);
  if (opts.beforePush) await opts.beforePush();
  await pushWithRetry(home, repo, remoteHasBranch);
  clearOutbox();
  return { pushed: added };
}

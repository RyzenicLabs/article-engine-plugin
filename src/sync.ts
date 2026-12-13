import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "./config.js";
import { paths } from "./config.js";
import type { Signal } from "./extract.js";
import { denyHashes, loadTerms } from "./terms.js";

const GIT_TIMEOUT_MS = 60_000;

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf8",
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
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
  return `ssh -i "${key}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes`;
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
    await git(dirname(repo), ["clone", "-c", `core.sshCommand=${ssh}`, cfg.repoSshUrl, repo]);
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
  for (const [k, v] of local) await git(repo, ["config", "--local", k, v]);
}

export type PushOptions = { beforePush?: () => Promise<void> };

async function ok(repo: string, args: string[]): Promise<boolean> {
  try {
    await git(repo, args);
    return true;
  } catch {
    return false;
  }
}

async function abortRebase(repo: string): Promise<void> {
  if (existsSync(join(repo, ".git", "rebase-merge")) || existsSync(join(repo, ".git", "rebase-apply"))) {
    await ok(repo, ["rebase", "--abort"]);
  }
}

async function pull(repo: string): Promise<void> {
  try {
    await git(repo, ["pull", "--rebase", "--autostash"]);
  } catch (e) {
    await abortRebase(repo);
    throw e;
  }
}

async function unpushedCount(repo: string): Promise<number> {
  for (const args of [["rev-list", "--count", "@{u}..HEAD"], ["rev-list", "--count", "HEAD"]]) {
    try {
      return parseInt((await git(repo, args)).trim(), 10) || 0;
    } catch {
      /* try next */
    }
  }
  return 0;
}

async function pushWithRetry(repo: string, remoteHasBranch: boolean): Promise<void> {
  const args = remoteHasBranch ? ["push", "origin", "HEAD"] : ["push", "-u", "origin", "HEAD:main"];
  try {
    await git(repo, args);
  } catch {
    await pull(repo);
    await git(repo, args);
  }
}

export async function pushOutbox(home: string, cfg: Config, opts: PushOptions = {}): Promise<{ pushed: number }> {
  const p = paths(home);
  await ensureClone(home, cfg);
  const repo = p.repo;

  // Self-heal a clone left mid-rebase or dirty by an earlier failed run.
  await abortRebase(repo);
  const remoteHasBranch = (await git(repo, ["ls-remote", "--heads", "origin"])).trim().length > 0;
  if (remoteHasBranch && (await ok(repo, ["rev-parse", "--verify", "-q", "HEAD"]))) {
    if ((await unpushedCount(repo)) === 0) await ok(repo, ["reset", "--hard", "@{u}"]);
    await ok(repo, ["clean", "-fdq", "--", "signals", "denyhashes"]);
    await pull(repo);
  } else {
    await ok(repo, ["clean", "-fdq", "--", "signals", "denyhashes"]);
  }

  const files = existsSync(p.outbox) ? readdirSync(p.outbox).filter((f) => f.endsWith(".json")) : [];
  const sigDir = join(repo, "signals", cfg.machineId);
  if (files.length > 0) {
    mkdirSync(sigDir, { recursive: true });
    for (const f of files) copyFileSync(join(p.outbox, f), join(sigDir, f));
  }

  const terms = existsSync(p.terms) ? loadTerms(p.terms) : [];
  const dhRel = `denyhashes/${cfg.machineId}.txt`;
  mkdirSync(join(repo, "denyhashes"), { recursive: true });
  writeFileSync(join(repo, dhRel), [`salt:${cfg.salt}`, ...denyHashes(cfg.salt, terms)].join("\n") + "\n");

  const sigRel = `signals/${cfg.machineId}`;
  await git(repo, ["add", "--", dhRel, ...(existsSync(sigDir) ? [sigRel] : [])]);

  const staged = (await git(repo, ["diff", "--cached", "--name-only"])).split("\n").filter(Boolean);
  const clearOutbox = () => {
    for (const f of files) rmSync(join(p.outbox, f), { force: true });
  };
  if (staged.length === 0) {
    // Identical copies are already committed; a previous run may not have pushed them.
    if ((await unpushedCount(repo)) > 0) {
      if (opts.beforePush) await opts.beforePush();
      await pushWithRetry(repo, remoteHasBranch);
    }
    clearOutbox();
    return { pushed: 0 };
  }

  const added = staged.filter((f) => f.startsWith(`${sigRel}/`)).length;
  await git(repo, ["-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", `signals: ${cfg.machineId} +${added}`]);
  if (opts.beforePush) await opts.beforePush();
  await pushWithRetry(repo, remoteHasBranch);
  clearOutbox();
  return { pushed: added };
}

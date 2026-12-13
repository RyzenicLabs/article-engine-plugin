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
  await git(repo, ["config", "--local", "user.name", cfg.authorName]);
  await git(repo, ["config", "--local", "user.email", cfg.authorEmail]);
  await git(repo, ["config", "--local", "core.sshCommand", ssh]);
}

async function pushWithRetry(repo: string): Promise<void> {
  try {
    await git(repo, ["push", "origin", "HEAD"]);
  } catch {
    await git(repo, ["pull", "--rebase"]);
    await git(repo, ["push", "origin", "HEAD"]);
  }
}

async function hasUnpushedCommits(repo: string): Promise<boolean> {
  try {
    return parseInt((await git(repo, ["rev-list", "--count", "@{u}..HEAD"])).trim(), 10) > 0;
  } catch {
    return false;
  }
}

export async function pushOutbox(home: string, cfg: Config): Promise<{ pushed: number }> {
  const p = paths(home);
  await ensureClone(home, cfg);
  await git(p.repo, ["pull", "--rebase"]);

  const files = existsSync(p.outbox) ? readdirSync(p.outbox).filter((f) => f.endsWith(".json")) : [];
  const sigDir = join(p.repo, "signals", cfg.machineId);
  if (files.length > 0) {
    mkdirSync(sigDir, { recursive: true });
    for (const f of files) copyFileSync(join(p.outbox, f), join(sigDir, f));
  }

  const terms = existsSync(p.terms) ? loadTerms(p.terms) : [];
  const dhRel = `denyhashes/${cfg.machineId}.txt`;
  mkdirSync(join(p.repo, "denyhashes"), { recursive: true });
  writeFileSync(
    join(p.repo, dhRel),
    [`salt:${cfg.salt}`, ...denyHashes(cfg.salt, terms)].join("\n") + "\n",
  );

  const sigRel = `signals/${cfg.machineId}`;
  const addPaths = [dhRel];
  if (existsSync(sigDir)) addPaths.push(sigRel);
  await git(p.repo, ["add", "--", ...addPaths]);

  const staged = (await git(p.repo, ["diff", "--cached", "--name-only"])).split("\n").filter(Boolean);
  if (staged.length === 0) {
    // A previous run may have committed but failed to push.
    if (await hasUnpushedCommits(p.repo)) {
      await pushWithRetry(p.repo);
      for (const f of files) rmSync(join(p.outbox, f), { force: true });
    }
    return { pushed: 0 };
  }

  const added = staged.filter((f) => f.startsWith(`${sigRel}/`)).length;
  await git(p.repo, ["commit", "-m", `signals: ${cfg.machineId} +${added}`]);
  await pushWithRetry(p.repo);
  for (const f of files) rmSync(join(p.outbox, f), { force: true });
  return { pushed: added };
}

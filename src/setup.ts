import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, paths, saveConfig } from "./config.js";
import { collectSeedPaths, remoteUrlsFor, seedTerms } from "./seed.js";

export type SetupOptions = {
  home: string;
  claudeHome: string;
  cliPath: string;
  repo?: string;
  email?: string;
  name?: string;
  force?: boolean;
  /** Test seam; defaults to process.versions.node. */
  nodeVersion?: string;
};

const TERMS_HEADER = [
  "# Sensitive terms: one per line. Any signal mentioning one of these is dropped.",
  "# Add client names, project names, internal hostnames, anything you never want in an article.",
  "# Lines starting with # are comments. Matching ignores case and punctuation.",
  "",
];

function keygen(keyPath: string, comment: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("ssh-keygen", ["-t", "ed25519", "-N", "", "-C", comment, "-f", keyPath], { windowsHide: true }, (err, _o, stderr) =>
      err ? reject(new Error(`ssh-keygen failed: ${stderr || err.message}`)) : resolve(),
    );
  });
}

/** Returns the lines to print. Throws on failure. */
export async function setup(o: SetupOptions): Promise<string[]> {
  const major = parseInt((o.nodeVersion ?? process.versions.node).split(".")[0], 10);
  if (!(major >= 20)) throw new Error(`Node 20 or newer is required (found ${o.nodeVersion ?? process.versions.node})`);

  const p = paths(o.home);
  const existing = loadConfig(o.home);
  if (existing && !o.force) {
    writeFileSync(join(o.home, "cli-path"), o.cliPath + "\n");
    const pub = existsSync(p.key + ".pub") ? readFileSync(p.key + ".pub", "utf8").trim() : "(public key missing; run setup --force)";
    return ["already set up", `machine id: ${existing.machineId}`, `public key: ${pub}`, `terms file: ${p.terms}`];
  }
  if (!o.repo || !o.email || !o.name) throw new Error("setup requires --repo <sshUrl> --email <email> --name <name>");

  const machineId = randomUUID();
  mkdirSync(dirname(p.key), { recursive: true, mode: 0o700 });
  rmSync(p.key, { force: true });
  rmSync(p.key + ".pub", { force: true });
  await keygen(p.key, `article-engine-${machineId.slice(0, 8)}`);

  saveConfig(o.home, {
    machineId,
    repoSshUrl: o.repo,
    authorName: o.name,
    authorEmail: o.email,
    salt: randomBytes(32).toString("hex"),
    model: "haiku",
  });

  if (!existsSync(p.terms)) {
    const { projectPaths, filePaths } = await collectSeedPaths(o.claudeHome);
    const terms = seedTerms({
      projectPaths,
      filePaths,
      remoteUrls: remoteUrlsFor(projectPaths),
      hostname: hostname(),
      username: userInfo().username,
    });
    writeFileSync(p.terms, [...TERMS_HEADER, ...terms].join("\n") + "\n");
  }
  writeFileSync(join(o.home, "cli-path"), o.cliPath + "\n");

  const pub = readFileSync(p.key + ".pub", "utf8").trim();
  return [
    `machine id: ${machineId}`,
    `public key: ${pub}`,
    `terms file: ${p.terms}`,
    "next: review the terms file, add the public key as a deploy key (with write access) to the repo, then run: push",
  ];
}

import { execFileSync } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { normalize } from "./terms.js";

const STOPLIST = new Set(
  ("src dev repos app apps api web server client test tests docs users home main lib packages " +
    "_git solution code projects mywork desktop documents").split(" "),
);

function keep(term: string): boolean {
  const t = term.trim();
  const norm = normalize(t).join("");
  if (t.length < 3 || norm.length < 3) return false;
  return !STOPLIST.has(t.toLowerCase());
}

function fromPath(p: string): string[] {
  const segs = p.split(/[\\/]+/).filter((s) => s.length > 0).slice(-3);
  const out: string[] = [];
  for (const seg of segs) {
    out.push(seg);
    if (seg.includes(".")) out.push(...seg.split("."));
  }
  return out;
}

function fromRemote(url: string): string[] {
  let rest = url.trim().replace(/\.git\/?$/i, "").replace(/\/+$/, "");
  rest = rest.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\//i, ""); // scheme://host/
  rest = rest.replace(/^(?:[^@/:]+@)?[^@/:]+:(?!\/)/, ""); // [user@]host:
  return rest.split("/").filter((s) => s.length > 0).flatMap((s) => (s.includes(".") ? [s, ...s.split(".")] : [s]));
}

export function seedTerms(input: {
  projectPaths: string[];
  remoteUrls: string[];
  hostname: string;
  username: string;
}): string[] {
  const candidates = [
    ...input.projectPaths.flatMap(fromPath),
    ...input.remoteUrls.flatMap(fromRemote),
    input.hostname,
    input.username,
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of candidates) {
    if (!keep(c)) continue;
    const key = c.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

async function eachLine(file: string, max: number, fn: (line: string) => void): Promise<void> {
  const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const line of rl) {
      fn(line);
      if (++n >= max) break;
    }
  } finally {
    rl.close();
  }
}

function field(line: string, key: string, into: Set<string>): void {
  try {
    const v = (JSON.parse(line) as Record<string, unknown>)?.[key];
    if (typeof v === "string" && v.length > 0) into.add(v);
  } catch {
    /* skip malformed line */
  }
}

export async function collectProjectPaths(claudeHome: string): Promise<string[]> {
  const found = new Set<string>();
  try {
    await eachLine(join(claudeHome, "history.jsonl"), Infinity, (l) => field(l, "project", found));
  } catch {
    /* missing or unreadable */
  }
  let dirs: string[] = [];
  try {
    dirs = await readdir(join(claudeHome, "projects"));
  } catch {
    return [...found];
  }
  for (const d of dirs) {
    let files: string[] = [];
    try {
      files = (await readdir(join(claudeHome, "projects", d))).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        await eachLine(join(claudeHome, "projects", d, f), 50, (l) => field(l, "cwd", found));
      } catch {
        /* unreadable */
      }
    }
  }
  return [...found];
}

export function remoteUrlsFor(paths: string[]): string[] {
  const urls = new Set<string>();
  for (const p of paths) {
    if (!existsSync(p)) continue;
    try {
      const out = execFileSync("git", ["-C", p, "remote", "-v"], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of out.split(/\r?\n/)) {
        const m = /^\S+\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
        if (m) urls.add(m[1]);
      }
    } catch {
      /* not a repo / git missing */
    }
  }
  return [...urls];
}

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

const PUBLIC_HOST_LABELS = new Set(
  ("github gitlab bitbucket com org net io dev visualstudio azure ssh www git vs-ssh co uk cloud " +
    "amazonaws codecommit").split(" "),
);
const AWS_REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/i;

function isPublicLabel(label: string): boolean {
  const l = label.toLowerCase();
  if (PUBLIC_HOST_LABELS.has(l) || AWS_REGION.test(l)) return true;
  // e.g. "git-codecommit": every hyphen part is public, short or numeric.
  return l.split("-").every((p) => PUBLIC_HOST_LABELS.has(p) || p.length < 3 || /^\d+$/.test(p));
}

/** The host of a remote URL (scheme://[user@]host[:port]/... or scp-style [user@]host:path), or null. */
function remoteHost(url: string): string | null {
  const u = url.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)/i.exec(u);
  if (scheme) return /^file$/i.test(u.split(":")[0]) ? null : scheme[1];
  const scp = /^(?:[^@/:]+@)?([^@/:]+):(?!\/)/.exec(u);
  return scp && scp[1].length > 1 ? scp[1] : null; // length 1 = Windows drive letter
}

function hostLabels(url: string): string[] {
  const host = remoteHost(url);
  if (!host) return [];
  return host.split(".").filter((l) => l.length >= 3 && !/^\d+$/.test(l) && !isPublicLabel(l));
}

function fromRemote(url: string): string[] {
  let rest = url.trim().replace(/\.git\/?$/i, "").replace(/\/+$/, "");
  rest = rest.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\//i, ""); // scheme://host/
  rest = rest.replace(/^(?:[^@/:]+@)?[^@/:]+:(?!\/)/, ""); // [user@]host:
  return rest.split("/").filter((s) => s.length > 0).flatMap((s) => (s.includes(".") ? [s, ...s.split(".")] : [s]));
}

// Paths under these hold third-party code whose dotted names are public, not ours.
const VENDOR_DIRS = new Set(
  "node_modules .nuget site-packages dist-packages vendor .venv venv .cargo .gradle .m2".split(" "),
);
// "vite.config.ts", "app.test.ts", "jquery.min.js": tooling suffixes, not namespaces.
const TOOLING_PARTS = new Set(
  ("config conf rc test tests spec min d module stories story setup mock mocks e2e prod local example " +
    "lock override types generated designer g").split(" "),
);
const PUBLIC_ROOTS = new Set(["system", "microsoft", "windows"]);

/** Namespace roots from a dotted name: "PEMS.AutoIssueService.Shared" -> PEMS, PEMS.AutoIssueService. */
function fromDotted(name: string, isBasename: boolean): string[] {
  const parts = name.split(".");
  if (parts.length < 2 || !parts.slice(0, 2).every((x) => /^\p{L}/u.test(x))) return [];
  if (PUBLIC_ROOTS.has(parts[0].toLowerCase())) return [];
  if (isBasename && TOOLING_PARTS.has(parts[1].toLowerCase())) return [];
  return [parts[0], `${parts[0]}.${parts[1]}`];
}

function fromFilePath(p: string): string[] {
  const segs = p.split(/[\\/]+/).filter((s) => s.length > 0);
  if (segs.some((s) => VENDOR_DIRS.has(s.toLowerCase()))) return [];
  const out: string[] = [];
  segs.forEach((seg, i) => {
    if (seg.startsWith(".") || /^[A-Za-z]:$/.test(seg)) return;
    const isBase = i === segs.length - 1;
    const dot = seg.lastIndexOf(".");
    out.push(...fromDotted(isBase && dot > 0 ? seg.slice(0, dot) : seg, isBase));
  });
  return out;
}

export function seedTerms(input: {
  projectPaths: string[];
  remoteUrls: string[];
  hostname: string;
  username: string;
  /** File paths seen in tool_use inputs: only dotted namespace roots are seeded from these. */
  filePaths?: string[];
}): string[] {
  const candidates = [
    ...input.projectPaths.flatMap(fromPath),
    ...(input.filePaths ?? []).flatMap(fromFilePath),
    ...input.remoteUrls.flatMap(fromRemote),
    ...input.remoteUrls.flatMap(hostLabels),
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

const TOOL_PATH_KEYS = ["file_path", "path", "notebook_path"];
const TRANSCRIPT_SCAN_LINES = 2000;

/** Collects the line's cwd and any tool_use input file paths. */
function transcriptLine(line: string, cwds: Set<string>, files: Set<string>): void {
  let e: { cwd?: unknown; message?: { content?: unknown } };
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  if (!e || typeof e !== "object") return;
  if (typeof e.cwd === "string" && e.cwd.length > 0) cwds.add(e.cwd);
  const content = e.message?.content;
  if (!Array.isArray(content)) return;
  for (const c of content) {
    if (!c || c.type !== "tool_use" || !c.input || typeof c.input !== "object") continue;
    for (const k of TOOL_PATH_KEYS) {
      const v = (c.input as Record<string, unknown>)[k];
      if (typeof v === "string" && v.length > 0) files.add(v);
    }
  }
}

export async function collectProjectPaths(claudeHome: string): Promise<string[]> {
  return (await collectSeedPaths(claudeHome)).projectPaths;
}

/** Project dirs (history + transcript cwd) and tool_use file paths from the head of each transcript. */
export async function collectSeedPaths(claudeHome: string): Promise<{ projectPaths: string[]; filePaths: string[] }> {
  const found = new Set<string>();
  const files = new Set<string>();
  const result = () => ({ projectPaths: [...found], filePaths: [...files] });
  try {
    await eachLine(join(claudeHome, "history.jsonl"), Infinity, (l) => field(l, "project", found));
  } catch {
    /* missing or unreadable */
  }
  let dirs: string[] = [];
  try {
    dirs = await readdir(join(claudeHome, "projects"));
  } catch {
    return result();
  }
  for (const d of dirs) {
    let jsonl: string[] = [];
    try {
      jsonl = (await readdir(join(claudeHome, "projects", d))).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of jsonl) {
      try {
        await eachLine(join(claudeHome, "projects", d, f), TRANSCRIPT_SCAN_LINES, (l) => transcriptLine(l, found, files));
      } catch {
        /* unreadable */
      }
    }
  }
  return result();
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

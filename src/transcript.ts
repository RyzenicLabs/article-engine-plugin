import { createReadStream, openSync, readSync, closeSync, statSync } from "node:fs";

export type Digest = {
  sessionId: string;
  title: string | null;
  userPrompts: string[];
  assistantText: string[];
  tools: Record<string, number>;
  extensions: string[];
};

const NL = 0x0a;
const PROMPT_MAX = 800;
const ASSISTANT_MAX = 600;
const COLLECT_BUDGET = 30000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function cleanPrompt(s: string): string {
  return s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<(local-command-[\w-]+|command-[\w-]+)>[\s\S]*?<\/\1>/g, "")
    .trim();
}

function firstToken(command: string): string | null {
  const cmd = command.trim();
  // Env-prefixed commands (FOO=secret cmd) are not parsed: values may hold quotes/secrets.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd)) return null;
  const word = cmd.match(/(?:"[^"]*"|'[^']*'|\S)+/)?.[0] ?? "";
  const stripped = word.replace(/^["']+|["']+$/g, "");
  const base = stripped.slice(Math.max(stripped.lastIndexOf("/"), stripped.lastIndexOf("\\")) + 1).toLowerCase();
  return /^[a-z0-9][a-z0-9._+-]{0,39}$/.test(base) ? base : null;
}

function extensionOf(p: string): string | null {
  const name = p.slice(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  const ext = name.slice(dot).toLowerCase();
  return /^\.[a-z0-9_+-]{1,12}$/.test(ext) ? ext : null;
}

function bump(tools: Record<string, number>, key: string): void {
  tools[key] = (tools[key] ?? 0) + 1;
}

export async function digestTranscript(
  path: string,
  fromOffset = 0,
): Promise<{ digest: Digest; endOffset: number }> {
  const digest: Digest = { sessionId: "", title: null, userPrompts: [], assistantText: [], tools: {}, extensions: [] };
  const exts = new Set<string>();
  let promptChars = 0;
  let assistantChars = 0;

  const handle = (line: string): void => {
    if (!line.trim()) return;
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObj(rec)) return;
    if (!digest.sessionId && typeof rec.sessionId === "string") digest.sessionId = rec.sessionId;
    const type = rec.type;
    if (type === "ai-title") {
      if (typeof rec.aiTitle === "string" && rec.aiTitle.trim()) digest.title = rec.aiTitle.trim();
      return;
    }
    if (type !== "user" && type !== "assistant") return;
    if (rec.isMeta === true || rec.isSidechain === true) return;
    const msg = rec.message;
    if (!isObj(msg)) return;
    const content = msg.content;

    if (type === "user") {
      const texts: string[] = [];
      if (typeof content === "string") texts.push(content);
      else if (Array.isArray(content)) {
        for (const b of content) if (isObj(b) && b.type === "text" && typeof b.text === "string") texts.push(b.text);
      }
      for (const t of texts) {
        const c = cleanPrompt(t);
        if (c && promptChars < COLLECT_BUDGET) {
          const t2 = c.slice(0, PROMPT_MAX);
          digest.userPrompts.push(t2);
          promptChars += t2.length;
        }
      }
      return;
    }

    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (!isObj(b)) continue;
      if (b.type === "text" && typeof b.text === "string") {
        const t = b.text.trim();
        if (t && assistantChars < COLLECT_BUDGET) {
          const t2 = t.slice(0, ASSISTANT_MAX);
          digest.assistantText.push(t2);
          assistantChars += t2.length;
        }
      } else if (b.type === "tool_use" && typeof b.name === "string") {
        bump(digest.tools, b.name);
        const input = isObj(b.input) ? b.input : {};
        if ((b.name === "Bash" || b.name === "PowerShell") && typeof input.command === "string") {
          const tok = firstToken(input.command);
          if (tok) bump(digest.tools, `${b.name.toLowerCase()}:${tok}`);
        }
        for (const k of ["file_path", "path", "notebook_path"]) {
          const v = input[k];
          if (typeof v === "string") {
            const e = extensionOf(v);
            if (e) exts.add(e);
          }
        }
      }
    }
  };

  const size = statSync(path).size;
  if (fromOffset > size) return { digest, endOffset: size };

  // If fromOffset is mid-line, the partial first line must be discarded.
  let skipPartial = false;
  if (fromOffset > 0) {
    const fd = openSync(path, "r");
    try {
      const b = Buffer.alloc(1);
      skipPartial = readSync(fd, b, 0, 1, fromOffset - 1) === 1 && b[0] !== NL;
    } finally {
      closeSync(fd);
    }
  }

  let offset = fromOffset; // bytes read so far
  let endOffset = fromOffset; // just past the last newline-terminated line
  let pending: Buffer[] = [];
  const flush = (): void => {
    const line = Buffer.concat(pending).toString("utf8").replace(/\r$/, "");
    pending = [];
    if (skipPartial) skipPartial = false;
    else handle(line);
  };

  const stream = createReadStream(path, { start: fromOffset });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    const base = offset;
    offset += chunk.length;
    let start = 0;
    let i: number;
    while ((i = chunk.indexOf(NL, start)) !== -1) {
      pending.push(chunk.subarray(start, i));
      flush();
      start = i + 1;
      endOffset = base + start;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  }
  // An unterminated trailing line is left for the next run.

  digest.extensions = [...exts].sort();
  return { digest, endOffset };
}

export function renderDigest(d: Digest, maxChars = 30000): string {
  const head: string[] = [];
  if (d.title) head.push(`Title: ${d.title}`);
  const toolStr = Object.entries(d.tools)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k}:${v}`)
    .join(", ");
  if (toolStr) head.push(`Tools: ${toolStr}`);
  if (d.extensions.length) head.push(`Extensions: ${d.extensions.join(", ")}`);

  let out = head.join("\n");
  if (out.length > maxChars) return out.slice(0, maxChars);

  const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);
  const n = Math.max(d.userPrompts.length, d.assistantText.length);
  for (let i = 0; i < n; i++) {
    for (const [label, arr, max] of [
      ["User", d.userPrompts, PROMPT_MAX],
      ["Assistant", d.assistantText, ASSISTANT_MAX],
    ] as const) {
      if (i >= arr.length) continue;
      const piece = `${label}: ${trunc(arr[i], max).replace(/\s*\n\s*/g, " ")}`;
      const next = out ? `${out}\n${piece}` : piece;
      if (next.length > maxChars) return out;
      out = next;
    }
  }
  return out;
}

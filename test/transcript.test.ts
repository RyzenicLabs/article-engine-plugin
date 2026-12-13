import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { digestTranscript, renderDigest, type Digest } from "../src/transcript.js";

const fixture = join(import.meta.dirname, "fixtures", "session.jsonl");
const tmp = mkdtempSync(join(tmpdir(), "ae-transcript-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

describe("digestTranscript", () => {
  it("captures title and sessionId", async () => {
    const { digest } = await digestTranscript(fixture);
    expect(digest.title).toBe("Set up containers for the sample service");
    expect(digest.sessionId).toBe("sess-1234");
  });

  it("strips reminder/command blocks, ignores tool_result, meta and sidechain", async () => {
    const { digest } = await digestTranscript(fixture);
    expect(digest.userPrompts).toEqual([
      "How do I run the services with docker?",
      "Now explain the retry strategy.",
    ]);
  });

  it("keeps only assistant text blocks", async () => {
    const { digest } = await digestTranscript(fixture);
    expect(digest.assistantText).toEqual([
      "Compose the stack and then edit the model class.",
      "Use exponential backoff with jitter.",
    ]);
    expect(JSON.stringify(digest)).not.toContain("SECRET-THINKING");
  });

  it("counts tools, first tokens and extensions without leaking paths", async () => {
    const { digest } = await digestTranscript(fixture);
    expect(digest.tools).toEqual({ Bash: 1, Edit: 1, "bash:docker": 1 });
    expect(digest.extensions).toEqual([".cs"]);
    const out = renderDigest(digest);
    expect(out).toContain(".cs");
    expect(out).not.toMatch(/Foo|C:\\|secretproj/);
    expect(JSON.stringify(digest)).not.toMatch(/Foo|secretproj/);
  });

  it("records powershell first tokens and strips path prefixes", async () => {
    const f = join(tmp, "ps.jsonl");
    const rec = (name: string, command: string) =>
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input: { command } }] } });
    writeFileSync(
      f,
      [
        rec("PowerShell", "Get-ChildItem -Recurse"),
        rec("Bash", "/usr/bin/git status"),
        rec("Bash", "C:\\x\\node.exe app.js"),
        rec("Bash", "./local/script.sh"),
      ].join("\n") + "\n",
    );
    const { digest } = await digestTranscript(f);
    expect(digest.tools).toEqual({
      PowerShell: 1,
      "powershell:get-childitem": 1,
      Bash: 3,
      "bash:git": 1,
      "bash:node.exe": 1,
      "bash:script.sh": 1,
    });
  });

  it("endOffset equals the file size", async () => {
    const { endOffset } = await digestTranscript(fixture);
    expect(endOffset).toBe(statSync(fixture).size);
  });

  it("digests only later lines when fromOffset is mid-file", async () => {
    const full = await digestTranscript(fixture);
    const text = readFileSync(fixture, "utf8");
    const cut = text.indexOf("Now explain");
    const lineStart = text.lastIndexOf("\n", cut) + 1;
    const off = Buffer.byteLength(text.slice(0, lineStart));
    const part = await digestTranscript(fixture, off);
    expect(part.digest.userPrompts).toEqual(["Now explain the retry strategy."]);
    expect(part.digest.assistantText).toEqual(["Use exponential backoff with jitter."]);
    expect(part.endOffset).toBe(full.endOffset);
    // landing mid-line discards the partial line
    const mid = await digestTranscript(fixture, off + 10);
    expect(mid.digest.userPrompts).toEqual([]);
    expect(mid.digest.assistantText).toEqual(["Use exponential backoff with jitter."]);
  });

  it("returns empty digest and same offset when nothing new", async () => {
    const size = statSync(fixture).size;
    const r = await digestTranscript(fixture, size);
    expect(r.endOffset).toBe(size);
    expect(r.digest.userPrompts).toEqual([]);
  });

  it("handles CRLF line endings with exact offsets", async () => {
    const f = join(tmp, "crlf.jsonl");
    const lines = [
      JSON.stringify({ type: "user", message: { content: "one" }, sessionId: "s" }),
      JSON.stringify({ type: "user", message: { content: "two" } }),
    ];
    writeFileSync(f, lines.join("\r\n") + "\r\n");
    const r = await digestTranscript(f);
    expect(r.digest.userPrompts).toEqual(["one", "two"]);
    expect(r.endOffset).toBe(statSync(f).size);
  });
});

describe("renderDigest", () => {
  it("orders title, summary, then prompts and assistant text", async () => {
    const { digest } = await digestTranscript(fixture);
    const out = renderDigest(digest);
    const iTitle = out.indexOf("Set up containers");
    const iTools = out.indexOf("bash:docker");
    const iPrompt = out.indexOf("How do I run");
    const iAssist = out.indexOf("Compose the stack");
    expect(iTitle).toBeGreaterThanOrEqual(0);
    expect(iTools).toBeGreaterThan(iTitle);
    expect(iPrompt).toBeGreaterThan(iTools);
    expect(iAssist).toBeGreaterThan(iPrompt);
  });

  it("truncates prompts to 800 and assistant text to 600 chars", () => {
    const d: Digest = {
      sessionId: "s", title: null, tools: {}, extensions: [],
      userPrompts: ["p".repeat(2000)], assistantText: ["a".repeat(2000)],
    };
    const out = renderDigest(d);
    expect(out).toContain("p".repeat(800));
    expect(out).not.toContain("p".repeat(801));
    expect(out).toContain("a".repeat(600));
    expect(out).not.toContain("a".repeat(601));
  });

  it("digests a 50k-line transcript under 30k chars", async () => {
    const f = join(tmp, "big.jsonl");
    const out: string[] = [JSON.stringify({ type: "ai-title", aiTitle: "Big", sessionId: "big" })];
    for (let i = 0; i < 25000; i++) {
      out.push(JSON.stringify({ type: "user", message: { content: `question number ${i} ` + "x".repeat(300) } }));
      out.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `answer ${i} ` + "y".repeat(300) }] } }));
    }
    writeFileSync(f, out.join("\n") + "\n");
    const t0 = Date.now();
    const { digest, endOffset } = await digestTranscript(f);
    const rendered = renderDigest(digest);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(endOffset).toBe(statSync(f).size);
    expect(rendered.length).toBeLessThanOrEqual(30000);
    expect(rendered.length).toBeGreaterThan(20000);
    expect(renderDigest(digest, 1000).length).toBeLessThanOrEqual(1000);
  });
});

describe("bounds and offset edge cases", () => {
  const u = (t: string) => JSON.stringify({ type: "user", message: { content: t } });

  it("bounds collected prompt/assistant text on huge transcripts", async () => {
    const f = join(tmp, "huge.jsonl");
    const lines: string[] = [];
    for (let i = 0; i < 5000; i++) {
      lines.push(u("q".repeat(5000)));
      lines.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "a".repeat(5000) }, { type: "tool_use", name: "Edit", input: { file_path: "/x/y.ts" } }] } }));
    }
    writeFileSync(f, lines.join("\n") + "\n");
    const { digest } = await digestTranscript(f);
    const total = (a: string[]) => a.reduce((n, s) => n + s.length, 0);
    expect(total(digest.userPrompts)).toBeLessThanOrEqual(30000 + 800);
    expect(total(digest.assistantText)).toBeLessThanOrEqual(30000 + 600);
    expect(digest.userPrompts.every((s) => s.length <= 800)).toBe(true);
    expect(digest.tools.Edit).toBe(5000);
  });

  it("does not consume an unterminated trailing line", async () => {
    const f = join(tmp, "trail.jsonl");
    const first = u("one") + "\n";
    writeFileSync(f, first + u("two"));
    const r = await digestTranscript(f);
    expect(r.digest.userPrompts).toEqual(["one"]);
    expect(r.endOffset).toBe(Buffer.byteLength(first));
    appendFileSync(f, "\n" + u("three") + "\n");
    const r2 = await digestTranscript(f, r.endOffset);
    expect(r2.digest.userPrompts).toEqual(["two", "three"]);
    expect(r2.endOffset).toBe(statSync(f).size);
  });

  it("skips env assignments when taking the first token", async () => {
    const f = join(tmp, "env.jsonl");
    writeFileSync(f, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "API_KEY=hunter2 FOO=bar npm test" } }] } }) + "\n");
    const { digest } = await digestTranscript(f);
    expect(digest.tools).toEqual({ Bash: 1 });
    expect(JSON.stringify(digest)).not.toContain("hunter2");
  });

  it("records no first token for env-prefixed commands or odd tokens", async () => {
    const f = join(tmp, "quote.jsonl");
    const rec = (command: string) =>
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] } });
    writeFileSync(f, [rec('PASS="a b" npm test'), rec("X='p q' Y=z git status"), rec('"weird token" arg'), rec('PASS="a\\"b c" npm test'), rec("git status")].join("\n") + "\n");
    const { digest } = await digestTranscript(f);
    expect(digest.tools).toEqual({ Bash: 5, "bash:git": 1 });
  });

  it("returns empty digest and size when fromOffset exceeds file size", async () => {
    const size = statSync(fixture).size;
    const r = await digestTranscript(fixture, size + 1000);
    expect(r.endOffset).toBe(size);
    expect(r.digest.userPrompts).toEqual([]);
    expect(r.digest.assistantText).toEqual([]);
  });

  it("handles multi-byte characters in offsets", async () => {
    const f = join(tmp, "mb.jsonl");
    const l1 = u("héllo ✓ one") + "\n";
    const l2 = u("wörld ✓ two") + "\n";
    writeFileSync(f, l1 + l2);
    const all = await digestTranscript(f);
    expect(all.digest.userPrompts).toEqual(["héllo ✓ one", "wörld ✓ two"]);
    expect(all.endOffset).toBe(statSync(f).size);
    const part = await digestTranscript(f, Buffer.byteLength(l1));
    expect(part.digest.userPrompts).toEqual(["wörld ✓ two"]);
    expect(part.endOffset).toBe(statSync(f).size);
  });
});

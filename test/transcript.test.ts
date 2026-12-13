import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { digestTranscript, renderDigest, type Digest } from "../src/transcript.js";

const fixture = join(import.meta.dirname, "fixtures", "session.jsonl");
const tmp = mkdtempSync(join(tmpdir(), "ae-transcript-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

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
    const text = (await import("node:fs")).readFileSync(fixture, "utf8");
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

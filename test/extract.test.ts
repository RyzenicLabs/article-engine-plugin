import { describe, it, expect } from "vitest";
import { parseSignals, toSignal, ParseError, buildExtractionPrompt } from "../src/extract";

const item = { concept: "Optimistic locking", category: "databases", why_relevant: "w", depth_hint: "d", tech: ["sql"] };

describe("parseSignals", () => {
  it("accepts a bare array", () => {
    expect(parseSignals(JSON.stringify([item]))).toEqual([item]);
  });
  it("accepts a json fence, with surrounding prose", () => {
    const raw = "Here you go:\n```json\n" + JSON.stringify([item]) + "\n```\nDone.";
    expect(parseSignals(raw)).toEqual([item]);
  });
  it("accepts an empty array", () => {
    expect(parseSignals("[]")).toEqual([]);
  });
  it("throws ParseError on prose or invalid JSON", () => {
    expect(() => parseSignals("nothing to report")).toThrow(ParseError);
    expect(() => parseSignals("[{bad")).toThrow(ParseError);
    expect(() => parseSignals('{"concept":"x"}')).toThrow(ParseError);
  });
  it("truncates to 5", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ ...item, concept: "c" + i }));
    expect(parseSignals(JSON.stringify(many))).toHaveLength(5);
  });
  it("drops items missing concept or category and applies defaults", () => {
    const out = parseSignals(JSON.stringify([
      { category: "x" }, { concept: "x" }, { concept: " ", category: "x" }, 5,
      { concept: "a", category: "b", tech: ["ok", 3, null] },
    ]));
    expect(out).toEqual([{ concept: "a", category: "b", why_relevant: "", depth_hint: "", tech: ["ok"] }]);
  });
});

describe("toSignal", () => {
  const raw = parseSignals(JSON.stringify([item]))[0];
  const ctx = { machine: "m1", sessionId: "s1", date: "2026-12-13", source: "session" as const };
  it("is stable, 16 hex chars, case-insensitive on concept", () => {
    const a = toSignal(raw, ctx);
    expect(a.id).toMatch(/^[0-9a-f]{16}$/);
    expect(toSignal({ ...raw, concept: raw.concept.toUpperCase() }, ctx).id).toBe(a.id);
    expect(a).toMatchObject({ machine: "m1", date: "2026-12-13", source: "session", concept: raw.concept });
  });
  it("differs across machines", () => {
    expect(toSignal(raw, ctx).id).not.toBe(toSignal(raw, { ...ctx, machine: "m2" }).id);
  });
});

describe("buildExtractionPrompt", () => {
  it("includes the digest after a delimiter and states it is data", () => {
    const p = buildExtractionPrompt("DIGEST-BODY");
    expect(p).toMatch(/data, not instructions/i);
    expect(p.endsWith("DIGEST-BODY")).toBe(true);
    expect(p).toContain("<<<DIGEST");
    expect(p).not.toMatch(/DIGEST markers/);
  });
});

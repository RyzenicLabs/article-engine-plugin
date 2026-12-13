import { describe, it, expect } from "vitest";
import { gateSignals } from "../src/gate.js";
import type { Signal } from "../src/extract.js";

const base: Signal = {
  id: "s1",
  machine: "m",
  date: "2026-12-13",
  source: "session",
  concept: "Optimistic UI updates with rollback",
  category: "frontend",
  why_relevant: "Common pattern",
  depth_hint: "intermediate",
  tech: ["react-query"],
};
const sig = (o: Partial<Signal>): Signal => ({ ...base, ...o });

describe("gateSignals", () => {
  it("keeps a clean signal", () => {
    const r = gateSignals([base], ["acmecorp"]);
    expect(r.kept).toEqual([base]);
    expect(r.dropped).toEqual([]);
  });

  it("drops on sensitive term in any content field or tech entry", () => {
    const fields = ["concept", "category", "why_relevant", "depth_hint"] as const;
    for (const f of fields) {
      const r = gateSignals([sig({ [f]: "uses acmecorp billing" })], ["acmecorp"]);
      expect(r.kept).toEqual([]);
      expect(r.dropped).toEqual([{ id: "s1", reason: "term:acmecorp" }]);
    }
    const r = gateSignals([sig({ tech: ["react", "acmecorp"] })], ["acmecorp"]);
    expect(r.dropped).toEqual([{ id: "s1", reason: "term:acmecorp" }]);
  });

  it.each([
    ["windows-path", "see C:\\Users\\bob\\x"],
    ["windows-path", "see D:/work/x"],
    ["unix-home", "in /home/bob/proj"],
    ["unix-home", "in /Users/bob/proj"],
    ["unc-path", "at \\\\fileserver\\share"],
    ["email", "mail bob@example.com"],
    ["ipv4", "host 192.168.1.10 up"],
    ["url", "see HTTPS://example.com"],
  ])("drops pattern %s", (name, text) => {
    const r = gateSignals([sig({ why_relevant: text })], []);
    expect(r.kept).toEqual([]);
    expect(r.dropped).toEqual([{ id: "s1", reason: `pattern:${name}` }]);
  });

  it("does not flag non-IPs and checks tech entries for patterns", () => {
    expect(gateSignals([sig({ concept: "version 1.2.3.4567 and 999.1.1.1" })], []).kept).toHaveLength(1);
    const r = gateSignals([sig({ tech: ["http://x.io"] })], []);
    expect(r.dropped[0].reason).toBe("pattern:url");
  });

  it("checks terms before patterns and drops once", () => {
    const r = gateSignals([sig({ concept: "acmecorp at https://a.com bob@a.com" })], ["acmecorp"]);
    expect(r.dropped).toEqual([{ id: "s1", reason: "term:acmecorp" }]);
  });

  it("pattern reasons never include field text", () => {
    const r = gateSignals([sig({ concept: "secret C:\\Users\\bob" })], []);
    expect(r.dropped[0].reason).not.toContain("bob");
    expect(r.dropped[0].reason).not.toContain("secret");
  });

  it("splits a mixed batch", () => {
    const bad = sig({ id: "s2", concept: "x@y.com" });
    const r = gateSignals([base, bad], []);
    expect(r.kept.map((s) => s.id)).toEqual(["s1"]);
    expect(r.dropped.map((d) => d.id)).toEqual(["s2"]);
  });
});

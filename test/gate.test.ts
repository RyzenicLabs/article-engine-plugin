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

  it("matches patterns through NFKC and invisible characters", () => {
    for (const text of ["\uFF48\uFF54\uFF54\uFF50\uFF53\uFF1A\uFF0F\uFF0Fx.io", "https:/\u200B/x.io", "bob@exa\u00ADmple.com", "C\u2060:\\x"]) {
      expect(gateSignals([sig({ concept: text })], []).kept).toEqual([]);
    }
  });

  it.each([
    ["home-tilde", "open ~/proj now"],
    ["home-tilde", "~\\proj"],
    ["root-path", "in /root/.ssh"],
    ["local-email", "bob@localhost"],
    ["ipv6", "addr fe80::1 up"],
    ["ipv6", "addr 2001:db8:0:0:0:0:0:1"],
    ["ipv6", "loopback ::1"],
    ["ipv6", "2001:db8::ff00:42:8329"],
  ])("drops extra pattern %s", (name, text) => {
    const r = gateSignals([sig({ tech: [text] })], []);
    expect(r.dropped).toEqual([{ id: "s1", reason: `pattern:${name}` }]);
  });

  it("does not flag times, ratios, or scopes", () => {
    for (const text of ["at 12:30", "ratio 16:9", "time 12:30:45", "std::vector", "approx ~5/10"]) {
      expect(gateSignals([sig({ concept: text })], []).kept).toHaveLength(1);
    }
  });

  it("drops non-string fields as invalid-field", () => {
    for (const bad of [{ concept: 5 }, { tech: ["ok", 3] }, { tech: undefined }, { why_relevant: null }]) {
      const r = gateSignals([sig(bad as unknown as Partial<Signal>)], []);
      expect(r.dropped).toEqual([{ id: "s1", reason: "invalid-field" }]);
    }
  });

  it("round 2: home-tilde matches anywhere", () => {
    for (const text of ["Config in `~/.claude` dir", "path=~/x", "[~/notes] file", "a~/b"]) {
      expect(gateSignals([sig({ concept: text })], []).dropped).toEqual([{ id: "s1", reason: "pattern:home-tilde" }]);
    }
  });

  it("round 2: strips all format characters before patterns", () => {
    for (const text of ["C:\u202E\\x", "C:\u200E\\x", "C:\u180E\\x"]) {
      expect(gateSignals([sig({ concept: text })], []).dropped).toEqual([{ id: "s1", reason: "pattern:windows-path" }]);
    }
  });

  it("round 2: local-email exempts package@version tokens", () => {
    for (const text of ["npm i react@18", "create-next-app@latest", "@types/node@20", "x@Next and y@RC1", "`@types/node@20`"]) {
      expect(gateSignals([sig({ concept: text })], []).kept).toHaveLength(1);
    }
    expect(gateSignals([sig({ concept: "bob@devbox" })], []).dropped).toEqual([{ id: "s1", reason: "pattern:local-email" }]);
    expect(gateSignals([sig({ concept: "use react@18 and bob@devbox" })], []).dropped).toEqual([{ id: "s1", reason: "pattern:local-email" }]);
  });
});

describe("gateSignals shape limits", () => {
  const x = (n: number) => "a".repeat(n);
  it.each([
    ["concept", 120],
    ["category", 60],
    ["why_relevant", 300],
    ["depth_hint", 200],
  ] as const)("%s: keeps at %i chars, drops one over with too-long", (f, max) => {
    expect(gateSignals([sig({ [f]: x(max) })], []).kept).toHaveLength(1);
    const r = gateSignals([sig({ [f]: x(max + 1) })], []);
    expect(r.kept).toEqual([]);
    expect(r.dropped).toEqual([{ id: "s1", reason: `too-long:${f}` }]);
  });
  it("tech: at most 8 entries of at most 40 chars", () => {
    expect(gateSignals([sig({ tech: Array.from({ length: 8 }, (_, i) => `t${i}`) })], []).kept).toHaveLength(1);
    expect(gateSignals([sig({ tech: [x(40)] })], []).kept).toHaveLength(1);
    expect(gateSignals([sig({ tech: Array.from({ length: 9 }, (_, i) => `t${i}`) })], []).dropped).toEqual([{ id: "s1", reason: "too-long:tech" }]);
    expect(gateSignals([sig({ tech: ["ok", x(41)] })], []).dropped).toEqual([{ id: "s1", reason: "too-long:tech" }]);
  });
  it.each(["concept", "category", "why_relevant", "depth_hint"] as const)("drops %s containing a newline as multiline", (f) => {
    for (const nl of ["a\nb", "a\r\nb", "a\rb"]) {
      expect(gateSignals([sig({ [f]: nl })], []).dropped).toEqual([{ id: "s1", reason: "multiline" }]);
    }
  });
  it("drops a tech entry containing a newline as multiline", () => {
    expect(gateSignals([sig({ tech: ["react\nvue"] })], []).dropped).toEqual([{ id: "s1", reason: "multiline" }]);
  });
});

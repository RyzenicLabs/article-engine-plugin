import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { denyHashes, findSensitive, hashTerm, loadTerms, ngrams, normalize } from "../src/terms.js";

describe("normalize", () => {
  it("splits on non-alphanumerics and lowercases", () => {
    expect(normalize("PEMS.AutoIssue-Service")).toEqual(["pems", "autoissue", "service"]);
  });
  it("applies NFKC and drops empty tokens", () => {
    expect(normalize("  ＰＥＭＳ -- x ")).toEqual(["pems", "x"]);
    expect(normalize("...")).toEqual([]);
  });
});

describe("ngrams", () => {
  it("joins 1..maxN grams with a space", () => {
    expect(ngrams(["a", "b", "c", "d"], 2)).toEqual(["a", "b", "c", "d", "a b", "b c", "c d"]);
    expect(ngrams(["a", "b", "c", "d"])).toContain("a b c");
    expect(ngrams(["a", "b", "c", "d"])).not.toContain("a b c d");
  });
});

describe("hashTerm / denyHashes", () => {
  it("is 16 hex chars and stable", () => {
    const h = hashTerm("s", "pems");
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(hashTerm("s", "pems")).toBe(h);
    expect(hashTerm("t", "pems")).not.toBe(h);
  });
  it("normalizes, sorts and dedupes", () => {
    const out = denyHashes("salt", ["Budget-Tracker-AI", "budget tracker ai", "PEMS", "..."]);
    expect(out).toContain(hashTerm("salt", "budget tracker ai"));
    expect(out).toContain(hashTerm("salt", "pems"));
    expect(out).toHaveLength(2);
    expect(out).toEqual([...out].sort());
  });
});

describe("findSensitive", () => {
  it("finds a single-word term", () => {
    expect(findSensitive("We used pems auto issue", ["PEMS"])).toBe("PEMS");
  });
  it("requires multi-word terms to match contiguously", () => {
    expect(findSensitive("Budget tracking basics", ["budget-tracker-ai"])).toBeNull();
    expect(findSensitive("the budget tracker ai app", ["budget-tracker-ai"])).toBe("budget-tracker-ai");
  });
  it("matches whole tokens only", () => {
    expect(findSensitive("pemsx rocks", ["pems"])).toBeNull();
  });
  it("is case/Unicode-insensitive via NFKC", () => {
    expect(findSensitive("we shipped ＰＥＭＳ today", ["pems"])).toBe("pems");
  });
  it("ignores terms with zero tokens", () => {
    expect(findSensitive("anything", ["---", ""])).toBeNull();
  });
});

describe("hardening", () => {
  it("pins a known hash answer", () => {
    expect(hashTerm("s", "pems")).toBe("da85fc789623c75f");
  });
  it("strips zero-width chars and soft hyphen", () => {
    expect(normalize("pe\u200Bms")).toEqual(["pems"]);
    expect(findSensitive("pe\u200Bms and \u00ADx", ["pems"])).toBe("pems");
  });
  it("matches spacing variants both ways", () => {
    expect(findSensitive("we use autoissue daily", ["auto issue"])).toBe("auto issue");
    expect(findSensitive("we use auto issue daily", ["AutoIssue"])).toBe("AutoIssue");
    expect(findSensitive("pemsx rocks", ["pems"])).toBeNull();
    expect(findSensitive("pe ms", ["pems"])).toBe("pems");
  });
  it("caps the window at 6 tokens", () => {
    expect(findSensitive("a b c d e f", ["abcdef"])).toBe("abcdef");
    expect(findSensitive("a b c d e f g", ["abcdefg"])).toBeNull();
  });
});

describe("loadTerms", () => {
  it("skips comments and blank lines", () => {
    const d = mkdtempSync(join(tmpdir(), "ae-terms-"));
    try {
      const f = join(d, "terms.txt");
      writeFileSync(f, "# c\n\nPEMS\r\n  budget-tracker-ai  \n  # x\n");
      expect(loadTerms(f)).toEqual(["PEMS", "budget-tracker-ai"]);
      writeFileSync(f, "PEMS # the project\nc#sharp\n  # only\n");
      expect(loadTerms(f)).toEqual(["PEMS", "c#sharp"]);
    } finally {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

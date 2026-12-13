import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** NFKC, lowercase, split on non letter/number runs, drop empties. */
export function normalize(text: string): string[] {
  return text
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
}

/** All 1..maxN grams of the tokens, each joined by a single space. */
export function ngrams(tokens: string[], maxN = 3): string[] {
  const out: string[] = [];
  for (let n = 1; n <= maxN; n++) {
    for (let i = 0; i + n <= tokens.length; i++) out.push(tokens.slice(i, i + n).join(" "));
  }
  return out;
}

/** sha256(salt + ":" + term), hex, first 16 chars. */
export function hashTerm(salt: string, term: string): string {
  return createHash("sha256").update(`${salt}:${term}`).digest("hex").slice(0, 16);
}

/** Hashes of normalized terms (tokens joined by a space); sorted and unique. */
export function denyHashes(salt: string, terms: string[]): string[] {
  const set = new Set<string>();
  for (const term of terms) {
    const tokens = normalize(term);
    if (tokens.length > 0) set.add(hashTerm(salt, tokens.join(" ")));
  }
  return [...set].sort();
}

const MAX_WINDOW = 6;

/** First term whose token sequence appears contiguously (whole tokens) in text. */
export function findSensitive(text: string, terms: string[]): string | null {
  const tokens = normalize(text);
  for (const term of terms) {
    const t = normalize(term);
    if (t.length === 0) continue;
    for (let i = 0; i + t.length <= tokens.length; i++) {
      if (t.every((tok, j) => tokens[i + j] === tok)) return term;
    }
    // Spacing variants: concatenations must match, over a bounded window.
    const joined = t.join("");
    for (let i = 0; i < tokens.length; i++) {
      let acc = "";
      for (let n = 0; n < MAX_WINDOW && i + n < tokens.length; n++) {
        acc += tokens[i + n];
        if (acc === joined) return term;
        if (acc.length >= joined.length) break;
      }
    }
  }
  return null;
}

/** One term per line; `#` comment lines and blank lines are ignored. */
export function loadTerms(file: string): string[] {
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((l) => l.replace(/(^|\s)#.*$/, "").trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
}

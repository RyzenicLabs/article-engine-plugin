import type { Signal } from "./extract.js";
import { findSensitive } from "./terms.js";

export type Dropped = { id: string; reason: string };

// url first: the windows-path regex also matches the "s:/" in "https://".
const PATTERNS: [string, RegExp][] = [
  ["url", /https?:\/\//i],
  ["windows-path", /[A-Za-z]:[\\/]/],
  ["unc-path", /\\\\[^\\\s]+\\/],
  ["home-tilde", /(^|[\s"'(])~[\\/]/],
  ["root-path", /\/root\//],
  ["unix-home", /\/(home|Users)\//],
  ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/],
  ["local-email", /\b[\w.+-]+@[A-Za-z0-9-]+\b/],
  ["ipv6", /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?|::[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}|(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4})(?![\w:])/i],
  ["ipv4", /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/],
];

const INVISIBLES = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;
const normalizeForPatterns = (t: string) => t.normalize("NFKC").replace(INVISIBLES, "");

function contentFields(s: Signal): unknown[] {
  return [s.concept, s.category, s.why_relevant, s.depth_hint, ...(Array.isArray(s.tech) ? s.tech : [s.tech])];
}

function reasonFor(s: Signal, terms: string[]): string | null {
  const fields = contentFields(s);
  // Fail closed: a non-string content field is never skipped.
  if (!fields.every((f) => typeof f === "string")) return "invalid-field";
  const texts = fields as string[];
  for (const f of texts) {
    const term = findSensitive(f, terms);
    // The reason names the term. Reasons are only logged locally, never pushed.
    if (term !== null) return `term:${term}`;
  }
  for (const f of texts) {
    const n = normalizeForPatterns(f);
    for (const [name, re] of PATTERNS) if (re.test(n)) return `pattern:${name}`;
  }
  return null;
}

export function gateSignals(
  signals: Signal[],
  terms: string[],
): { kept: Signal[]; dropped: Dropped[] } {
  const kept: Signal[] = [];
  const dropped: Dropped[] = [];
  for (const s of signals) {
    const reason = reasonFor(s, terms);
    if (reason) dropped.push({ id: s.id, reason });
    else kept.push(s);
  }
  return { kept, dropped };
}

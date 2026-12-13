import type { Signal } from "./extract.js";
import { findSensitive } from "./terms.js";

export type Dropped = { id: string; reason: string };

// url first: the windows-path regex also matches the "s:/" in "https://".
const PATTERNS: [string, RegExp][] = [
  ["url", /https?:\/\//i],
  ["windows-path", /[A-Za-z]:[\\/]/],
  ["unc-path", /\\\\[^\\\s]+\\/],
  ["unix-home", /\/(home|Users)\//],
  ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/],
  ["ipv4", /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/],
];

function contentFields(s: Signal): string[] {
  return [s.concept, s.category, s.why_relevant, s.depth_hint, ...s.tech];
}

function reasonFor(s: Signal, terms: string[]): string | null {
  const fields = contentFields(s).filter((f): f is string => typeof f === "string");
  for (const f of fields) {
    const term = findSensitive(f, terms);
    // The reason names the term. Reasons are only logged locally, never pushed.
    if (term !== null) return `term:${term}`;
  }
  for (const f of fields) {
    for (const [name, re] of PATTERNS) if (re.test(f)) return `pattern:${name}`;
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

import type { Signal } from "./extract.js";
import { findSensitive } from "./terms.js";

export type Dropped = { id: string; reason: string };

// user@host with no dot. Skips package@version tokens (react@18, pkg@latest, @scope/pkg@x).
const VERSIONISH = /^(\d|(latest|next|canary|beta|alpha|rc|lts|stable)(?![A-Za-z]))/i;
function hasLocalEmail(text: string): boolean {
  for (const raw of text.match(/\S+/g) ?? []) {
    if (/^[`"'(\[<]*@/.test(raw)) continue;
    for (const m of raw.matchAll(/\b[\w.+-]+@([A-Za-z0-9-]+)\b/g)) {
      if (!VERSIONISH.test(m[1])) return true;
    }
  }
  return false;
}

// url first: the windows-path regex also matches the "s:/" in "https://".
const PATTERNS: [string, RegExp | ((t: string) => boolean)][] = [
  ["url", /https?:\/\//i],
  ["windows-path", /[A-Za-z]:[\\/]/],
  ["unc-path", /\\\\[^\\\s]+\\/],
  ["home-tilde", /~[\\/]/],
  ["root-path", /\/root\//],
  ["unix-home", /\/(home|Users)\//],
  ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/],
  ["local-email", hasLocalEmail],
  ["ipv6", /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?|::[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}|(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4})(?![\w:])/i],
  ["ipv4", /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/],
];

const INVISIBLES = /\p{Cf}/gu;
const normalizeForPatterns = (t: string) => t.normalize("NFKC").replace(INVISIBLES, "");

function contentFields(s: Signal): unknown[] {
  return [s.concept, s.category, s.why_relevant, s.depth_hint, ...(Array.isArray(s.tech) ? s.tech : [s.tech])];
}

// Upper bounds on field size. Longer fields could carry verbatim transcript text: drop, never truncate.
const MAX_LEN = { concept: 120, category: 60, why_relevant: 300, depth_hint: 200 } as const;
const MAX_TECH = 8;
const MAX_TECH_LEN = 40;
const NEWLINE = /[\r\n\u2028\u2029]/;

function shapeReason(s: Signal, texts: string[]): string | null {
  if (texts.some((t) => NEWLINE.test(t))) return "multiline";
  for (const f of Object.keys(MAX_LEN) as (keyof typeof MAX_LEN)[]) {
    if ((s[f] as string).length > MAX_LEN[f]) return `too-long:${f}`;
  }
  const tech = Array.isArray(s.tech) ? s.tech : [s.tech];
  if (tech.length > MAX_TECH || tech.some((t) => (t as string).length > MAX_TECH_LEN)) return "too-long:tech";
  return null;
}

function reasonFor(s: Signal, terms: string[]): string | null {
  const fields = contentFields(s);
  // Fail closed: a non-string content field is never skipped.
  if (!fields.every((f) => typeof f === "string")) return "invalid-field";
  const texts = fields as string[];
  const shape = shapeReason(s, texts);
  if (shape) return shape;
  for (const f of texts) {
    const term = findSensitive(f, terms);
    // The reason names the term. Reasons are only logged locally, never pushed.
    if (term !== null) return `term:${term}`;
  }
  for (const f of texts) {
    const n = normalizeForPatterns(f);
    for (const [name, p] of PATTERNS) if (typeof p === "function" ? p(n) : p.test(n)) return `pattern:${name}`;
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

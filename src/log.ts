import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { paths } from "./config.js";

/**
 * Appends an ISO-timestamped line to the harvest log. The log is LOCAL ONLY and
 * never pushed: dropped-signal reasons may name sensitive terms.
 */
export function log(home: string, msg: string): void {
  try {
    const file = paths(home).log;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${new Date().toISOString()} ${msg.replace(/\r?\n/g, " ")}\n`);
  } catch {
    /* logging must never break a harvest */
  }
}

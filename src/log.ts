/**
 * Plugin log: every line goes to stderr and to `<config dir>/dsh/honcho.log`.
 * Always on. The file is capped: past MAX_BYTES it keeps its newest half.
 */

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_BYTES = 256 * 1024;

export type Log = (message: string) => void;

export function createLog(dir: string, maxBytes = MAX_BYTES): Log {
  const file = join(dir, "honcho.log");
  return (message: string) => {
    console.error(`[honcho] ${message}`);
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(file, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
      if (statSync(file).size > maxBytes) {
        const text = readFileSync(file, "utf-8");
        const tail = text.slice(text.length - Math.floor(maxBytes / 2));
        writeFileSync(file, tail.slice(tail.indexOf("\n") + 1), { mode: 0o600 });
      }
    } catch {
      // A log that cannot be written must never break the plugin.
    }
  };
}

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SpendLedger, SpendRecord } from "./ledger.ts";

/**
 * A spend ledger in an append-only JSON Lines file, so the daily cap survives restarts. Meant for one process at a
 * time; records older than `keepDays` are skipped when the file is read.
 */
export function fileSpendLedger(file: string, options: { keepDays?: number; now?: () => number } = {}): SpendLedger {
  const keepMs = (options.keepDays ?? 2) * 86_400_000;
  const now = options.now ?? Date.now;
  return {
    load() {
      if (!existsSync(file)) return [];
      const out: SpendRecord[] = [];
      const cutoff = now() - keepMs;
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as SpendRecord;
          if (typeof r.at === "number" && typeof r.usd === "string" && r.at >= cutoff) out.push(r);
        } catch {
          // A torn last line after a crash is skipped.
        }
      }
      return out;
    },
    append(record) {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify(record)}\n`);
    },
  };
}

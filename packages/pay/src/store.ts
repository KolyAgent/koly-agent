import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

// Records which quotes and payments have been used. A payment is claimed BEFORE it is broadcast, so two requests
// carrying the same signed payment can never both be served, and every broadcast has a record.

export interface PaymentRecord {
  status: "claimed" | "settled" | "failed" | "pending";
  network: string;
  /** The asset paid: the zero address for native HYPE, the token contract for a token. Missing on old records (HYPE). */
  asset?: string;
  payer?: string;
  transaction?: string;
  amount?: string;
  resource?: string;
  quoteId?: string;
  at: number;
  detail?: string;
}

export interface PaymentStore {
  /** Claims every key or none. False when any key was already claimed. */
  claim(keys: string[], record: PaymentRecord): Promise<boolean>;
  get(key: string): Promise<PaymentRecord | null>;
  /** Replaces the record of keys that were claimed earlier. */
  update(keys: string[], record: PaymentRecord): Promise<void>;
}

export class MemoryStore implements PaymentStore {
  protected readonly records = new Map<string, PaymentRecord>();

  async claim(keys: string[], record: PaymentRecord): Promise<boolean> {
    // Synchronous check-and-set: no await between them, so concurrent claims in one process cannot interleave.
    if (keys.some((k) => this.records.has(k))) return false;
    for (const k of keys) this.records.set(k, record);
    this.persist(keys, record);
    return true;
  }

  async get(key: string): Promise<PaymentRecord | null> {
    return this.records.get(key) ?? null;
  }

  async update(keys: string[], record: PaymentRecord): Promise<void> {
    for (const k of keys) this.records.set(k, record);
    this.persist(keys, record);
  }

  /**
   * Every payment once, oldest first, as copies. A record sits under several keys (transaction, quote, HyperCore
   * send), and after a replay those keys may hold separate but equal objects, so records are grouped by quote id
   * (else network and transaction) and only the latest version of each is kept.
   */
  list(): PaymentRecord[] {
    const rank: Record<PaymentRecord["status"], number> = { claimed: 0, pending: 1, failed: 2, settled: 2 };
    const latest = new Map<unknown, PaymentRecord>();
    for (const r of new Set(this.records.values())) {
      const id: unknown = r.quoteId ? `quote:${r.quoteId.toLowerCase()}` : r.transaction ? `tx:${r.network}:${r.transaction.toLowerCase()}` : r;
      const prior = latest.get(id);
      if (!prior || r.at > prior.at || (r.at === prior.at && rank[r.status] >= rank[prior.status])) latest.set(id, r);
    }
    return [...latest.values()].map((r) => ({ ...r })).sort((a, b) => a.at - b.at);
  }

  protected persist(_keys: string[], _record: PaymentRecord): void {}
}

/** MemoryStore backed by an append-only JSON Lines file, replayed on start. For one process. */
export class JsonlStore extends MemoryStore {
  private readonly file: string;

  constructor(file: string) {
    super();
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const { keys, record } = JSON.parse(line) as { keys: string[]; record: PaymentRecord };
          for (const k of keys) this.records.set(k, record);
        } catch {
          // A torn last line from a crash is skipped; every complete line before it still counts.
        }
      }
    }
  }

  protected override persist(keys: string[], record: PaymentRecord): void {
    appendFileSync(this.file, `${JSON.stringify({ keys, record })}\n`);
  }
}

// Where the client keeps what it has spent, so the daily cap holds across calls (and, with a file, across restarts).

export interface SpendRecord {
  /** Unix milliseconds. */
  at: number;
  skill: string;
  /** Dollar price of the call, as quoted. */
  usd: string;
  /** HYPE paid, as a decimal string. */
  hype: string;
  network: string;
  transaction: string;
  /**
   * "settled": the seller confirmed the payment. "unconfirmed": a payment was signed and handed over but its outcome
   * is unknown (for example the transfer was broadcast and never confirmed); it counts against the daily cap.
   */
  status: "settled" | "unconfirmed";
}

export interface SpendLedger {
  /** Every record kept so far. Called once, when the client is created. */
  load(): SpendRecord[];
  append(record: SpendRecord): void;
}

/** Keeps records in memory only: the daily cap resets when the process restarts. */
export function memoryLedger(): SpendLedger {
  const records: SpendRecord[] = [];
  return {
    load: () => records.slice(),
    append: (r) => {
      records.push(r);
    },
  };
}

import { isIP } from "node:net";

/**
 * The client's IP. Behind N trusted proxies (Traefik appends the address it saw), the client is the Nth entry from
 * the right of X-Forwarded-For; anything further left was written by the client and is ignored. With no trusted
 * proxy there is no reliable address, so everyone shares one bucket.
 */
export function clientIp(req: Request, trustedHops: number): string {
  if (trustedHops <= 0) return "local";
  const parts = (req.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const ip = parts[parts.length - trustedHops];
  return ip && isIP(ip) ? ip : "unknown";
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** N free runs per address per UTC day. In memory: a restart hands out a fresh allowance, which is acceptable. */
export class TrialLimiter {
  private day = "";
  private readonly used = new Map<string, number>();
  private readonly perDay: number;
  private readonly now: () => number;

  constructor(perDay: number, now: () => number = Date.now) {
    this.perDay = perDay;
    this.now = now;
  }

  private roll(): void {
    const d = utcDay(this.now());
    if (d !== this.day) {
      this.day = d;
      this.used.clear();
    }
  }

  /** Takes one run; returns how many remain after it, or -1 when none was left. */
  take(key: string): number {
    this.roll();
    const n = this.used.get(key) ?? 0;
    if (n >= this.perDay) return -1;
    this.used.set(key, n + 1);
    if (this.used.size > 100_000) this.used.clear(); // memory guard against address spraying
    return this.perDay - n - 1;
  }

  /** Returns a run that failed through no fault of the caller. */
  giveBack(key: string): void {
    const n = this.used.get(key) ?? 0;
    if (n > 0) this.used.set(key, n - 1);
  }

  remaining(key: string): number {
    this.roll();
    return Math.max(0, this.perDay - (this.used.get(key) ?? 0));
  }

  /** Free runs handed out today, and to how many addresses. In memory, so it counts since the last restart. */
  today(): { runs: number; addresses: number } {
    this.roll();
    let runs = 0;
    let addresses = 0;
    for (const n of this.used.values()) {
      if (n > 0) addresses++;
      runs += n;
    }
    return { runs, addresses };
  }

  secondsToReset(): number {
    const now = this.now();
    const next = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1);
    return Math.ceil((next - now) / 1000);
  }
}

/** Final answers to paid requests, kept for a while so a retry of the same request gets the same answer. */
export class ResultCache<V = { status: number; body: unknown; headers: Record<string, string> }> {
  private readonly items = new Map<string, { at: number; value: V }>();
  private readonly ttlMs: number;
  private readonly max: number;
  private readonly now: () => number;

  constructor(ttlMs = 30 * 60_000, max = 5_000, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.now = now;
  }

  get(key: string): V | null {
    const it = this.items.get(key);
    if (!it) return null;
    if (this.now() - it.at > this.ttlMs) {
      this.items.delete(key);
      return null;
    }
    return it.value;
  }

  set(key: string, value: V): void {
    this.items.set(key, { at: this.now(), value });
    while (this.items.size > this.max) this.items.delete(this.items.keys().next().value!);
  }
}

/**
 * Counts failed attempts per key in a sliding window, for guarded endpoints: after `max` failures within `windowMs`
 * the key is refused until its oldest failure leaves the window. In memory.
 */
export class FailureLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(max = 10, windowMs = 15 * 60_000, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  private recent(key: string): number[] {
    const cutoff = this.now() - this.windowMs;
    const list = (this.failures.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  /** Seconds until the key may try again; 0 when it may try now. */
  blockedFor(key: string): number {
    const list = this.recent(key);
    if (list.length < this.max) return 0;
    return Math.max(1, Math.ceil((list[list.length - this.max]! + this.windowMs - this.now()) / 1000));
  }

  fail(key: string): void {
    const list = this.recent(key);
    list.push(this.now());
    this.failures.set(key, list.slice(-this.max));
    if (this.failures.size > 10_000) for (const k of [...this.failures.keys()]) this.recent(k); // memory guard
  }
}

// The HYPE/USD rate used to convert dollar prices into HYPE. Read from Hyperliquid's own order books.

export interface PriceFeed {
  /** HYPE price in US dollars as a decimal string. Throws when no sane price is available. */
  hypeUsd(): Promise<string>;
}

export interface HyperliquidPriceFeedOptions {
  apiUrl?: string;
  /** allMids keys to try in order. "@107" is the HYPE/USDC spot book on mainnet, "HYPE" the perp. */
  keys?: string[];
  cacheMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

const SANE_MIN = 0.01;
const SANE_MAX = 100_000;

export function hyperliquidPriceFeed(options: HyperliquidPriceFeedOptions = {}): PriceFeed {
  const apiUrl = options.apiUrl ?? "https://api.hyperliquid.xyz";
  const keys = options.keys ?? ["@107", "HYPE"];
  const cacheMs = options.cacheMs ?? 10_000;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let cached: { at: number; value: string } | null = null;
  let inflight: Promise<string> | null = null;

  async function load(): Promise<string> {
    const res = await fetchImpl(`${apiUrl}/info`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "allMids" }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`Hyperliquid allMids failed (HTTP ${res.status})`);
    const mids = (await res.json()) as Record<string, unknown>;
    for (const k of keys) {
      const v = mids[k];
      if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v)) {
        const n = Number(v);
        if (n >= SANE_MIN && n <= SANE_MAX) return v;
      }
    }
    throw new Error("No sane HYPE price in Hyperliquid allMids");
  }

  return {
    async hypeUsd() {
      if (cached && now() - cached.at < cacheMs) return cached.value;
      inflight ??= load().finally(() => {
        inflight = null;
      });
      const value = await inflight;
      cached = { at: now(), value };
      return value;
    },
  };
}

/** A fixed rate, for tests and local development. */
export function fixedPriceFeed(hypeUsd: string): PriceFeed {
  return { hypeUsd: async () => hypeUsd };
}

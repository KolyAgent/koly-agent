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

// ---------------------------------------------------------------------------------------------------------------
// Token price ($KOLY). $KOLY trades in a Montra pool paired with native HYPE (a Uniswap v4 pool on Elysium), so its
// dollar price is its HYPE price times the HYPE rate above. The HYPE price of the token comes from Montra's public
// API (https://montramarkets.xyz/docs/api): "price" is quote per whole token, after the pool's last trade.

export interface TokenPriceFeed {
  /** The token's price in US dollars as a decimal string. Throws when no sane price is available. */
  tokenUsd(): Promise<string>;
}

export interface MontraTokenPriceFeedOptions {
  token: string;
  /** The HYPE rate, so a HYPE-paired token is priced on the same rate as HYPE payments. */
  hype: PriceFeed;
  apiUrl?: string;
  cacheMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

const DECIMAL = /^\d+(\.\d+)?$/;

/** Multiplies two non-negative decimal strings exactly and keeps 18 decimals. */
export function multiplyDecimals(a: string, b: string): string {
  if (!DECIMAL.test(a) || !DECIMAL.test(b)) throw new Error("not a decimal");
  const scale = (s: string) => {
    const [w, f = ""] = s.split(".");
    const frac = f.slice(0, 36).padEnd(36, "0");
    return BigInt(w + frac);
  };
  const product = (scale(a) * scale(b)) / 10n ** 54n; // 36 + 36 decimals down to 18
  const base = 10n ** 18n;
  const frac = (product % base).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${product / base}.${frac}` : (product / base).toString();
}

/** Reads one token card from Montra's API and returns its dollar price. Exported for tests. */
export function tokenUsdFromMontra(card: unknown, hypeUsd: string): string {
  const c = card as { price?: unknown; priceUsd?: unknown; quote?: { native?: unknown } } | null;
  if (!c || typeof c !== "object") throw new Error("Montra returned no token");
  let usd: string;
  if (c.quote?.native === true && typeof c.price === "string" && DECIMAL.test(c.price)) {
    usd = multiplyDecimals(c.price, hypeUsd);
  } else if (typeof c.priceUsd === "number" && Number.isFinite(c.priceUsd)) {
    usd = c.priceUsd.toFixed(18).replace(/\.?0+$/, "");
  } else {
    throw new Error("Montra returned no usable price");
  }
  if (!(Number(usd) > 0)) throw new Error("Montra price is not positive");
  return usd;
}

export function montraTokenPriceFeed(options: MontraTokenPriceFeedOptions): TokenPriceFeed {
  const apiUrl = options.apiUrl ?? "https://api.montramarkets.xyz";
  const cacheMs = options.cacheMs ?? 30_000;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  if (!/^0x[0-9a-fA-F]{40}$/.test(options.token)) throw new Error("token must be an address");
  let cached: { at: number; value: string } | null = null;
  let inflight: Promise<string> | null = null;

  async function load(): Promise<string> {
    const [res, hypeUsd] = await Promise.all([fetchImpl(`${apiUrl}/api/tokens/${options.token.toLowerCase()}`, { signal: AbortSignal.timeout(8_000) }), options.hype.hypeUsd()]);
    if (!res.ok) throw new Error(`Montra token lookup failed (HTTP ${res.status})`);
    return tokenUsdFromMontra(await res.json(), hypeUsd);
  }

  return {
    async tokenUsd() {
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

/** A fixed token rate, for tests and local development. */
export function fixedTokenPriceFeed(tokenUsd: string): TokenPriceFeed {
  return { tokenUsd: async () => tokenUsd };
}

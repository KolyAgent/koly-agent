import { SkillError, type SkillContext } from "../../types.ts";
import { textTicker } from "./coins.ts";

// Hyperliquid market data for Pheme, read from the public info API through ctx.chains.hlInfo. Shapes checked
// against live answers on 2026-12-14:
//   metaAndAssetCtxs     -> [ { universe: [{ name, szDecimals, maxLeverage, isDelisted?, onlyIsolated? }...] },
//                             [{ funding, openInterest, prevDayPx, dayNtlVlm, premium, oraclePx, markPx, midPx, ... }...] ]
//                           the two arrays line up by index; delisted perps carry zero volume and a null premium.
//   spotMetaAndAssetCtxs -> [ { universe: [{ name: "@107", tokens: [base, quote], index }...], tokens: [{ name, index, fullName }...] },
//                             [{ coin: "@107", markPx, prevDayPx, dayNtlVlm, circulatingSupply, ... }...] ]
//                           the contexts do NOT line up with the universe (more entries): join on `coin`.
//   candleSnapshot       -> [{ t, T, s, i, o, c, h, l, v, n }...], v in coin units, the last candle is the open day.
// Every number arrives as a decimal string. Funding is the hourly rate: Hyperliquid settles funding every hour.

/** Hourly funding when the premium is zero: the 0.01% per 8 hours interest part, 10.95% a year. */
export const BASE_FUNDING_HOURLY = 0.0000125;
export const HOURS_PER_YEAR = 24 * 365;
export const BASE_FUNDING_APR_PCT = BASE_FUNDING_HOURLY * HOURS_PER_YEAR * 100;

export interface PerpMarket {
  coin: string;
  markPx: number;
  oraclePx: number;
  prevDayPx: number;
  change24hPct: number;
  volume24hUsd: number;
  openInterestUsd: number;
  /** 24 h volume divided by open interest: how often the open positions turned over in a day. */
  volumeToOi: number;
  fundingHourlyPct: number;
  /** Hourly funding times 8760. Positive: longs pay shorts. */
  fundingAprPct: number;
  /** Mark (impact) price against the oracle, in percent. Positive: the perp trades above spot. */
  premiumPct: number;
  maxLeverage: number;
}

export interface SpotMarket {
  /** Hyperliquid's pair id, e.g. "@107" or "PURR/USDC". */
  pair: string;
  base: string;
  quote: string;
  baseFullName: string | null;
  markPx: number;
  prevDayPx: number;
  change24hPct: number;
  /** In the quote token; every quote token on Hyperliquid spot is a dollar stablecoin (USDC, USDH, USDT0, USDE). */
  volume24hUsd: number;
  circulatingSupply: number | null;
  /** Circulating supply x spot price, only when both are trustworthy (see marketCapOf); null otherwise. */
  marketCapUsd: number | null;
  /** What marketCapUsd is, or null when it is withheld. */
  marketCapBasis: "hyperliquid-circulating-supply" | null;
  /** Why marketCapUsd is null, in plain words; null when it is given or there is no supply figure at all. */
  marketCapNote: string | null;
}

/** A pair must have traded at least this much in 24 h for its price to value a whole supply. */
export const MARKET_CAP_MIN_VOLUME_USD = 1_000;

/**
 * Market cap from Hyperliquid's own circulatingSupply, withheld where that figure does not mean "coins in
 * circulation" (checked live with tokenDetails on 2026-12-15):
 * - Unit bridge tokens (UBTC, UETH, USOL...): the bridge minted a fixed genesis supply up front (UBTC: 21,000,000 to
 *   Unit's deployer address), and Hyperliquid reports that whole amount as circulating although only the coins
 *   bridged in are backed. UBTC showed a "market cap" of about $976B this way. The real figure is the bridged amount,
 *   which the public API does not give.
 * - Placeholder supplies at the 64-bit maximum (USDT0 reports 184,467,440,737, i.e. 2^64 / 10^8).
 * - Prices from pairs that barely traded: an idle book can show any price.
 */
export function marketCapOf(o: { base: string; baseFullName: string | null; weiDecimals: number | null; circulatingSupply: number | null; markPx: number; volume24hUsd: number }): {
  marketCapUsd: number | null;
  marketCapBasis: "hyperliquid-circulating-supply" | null;
  marketCapNote: string | null;
} {
  const circ = o.circulatingSupply;
  if (circ === null || !(circ > 0)) return { marketCapUsd: null, marketCapBasis: null, marketCapNote: null };
  if (/^Unit\s/i.test(o.baseFullName ?? ""))
    return {
      marketCapUsd: null,
      marketCapBasis: null,
      marketCapNote: `${o.base} is a Unit bridge token: Hyperliquid counts the ${Math.round(circ).toLocaleString("en-US")} ${o.base} the bridge minted up front as circulating, not the coins actually bridged in, so no market cap is given.`,
    };
  if (o.weiDecimals !== null && circ >= 0.99 * (2 ** 64 / 10 ** o.weiDecimals))
    return { marketCapUsd: null, marketCapBasis: null, marketCapNote: `${o.base}'s reported supply is the 64-bit maximum, a placeholder, so no market cap is given.` };
  if (o.volume24hUsd < MARKET_CAP_MIN_VOLUME_USD)
    return {
      marketCapUsd: null,
      marketCapBasis: null,
      marketCapNote: `The ${o.base} pair traded under $${MARKET_CAP_MIN_VOLUME_USD.toLocaleString("en-US")} in 24 h, too little for its price to value the whole supply, so no market cap is given.`,
    };
  return { marketCapUsd: Math.round(circ * o.markPx), marketCapBasis: "hyperliquid-circulating-supply", marketCapNote: null };
}

const n =(v: unknown): number => (typeof v === "string" || typeof v === "number" ? Number(v) : NaN);
const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

function badShape(what: string): never {
  throw new SkillError("upstream_unavailable", `Hyperliquid answered ${what} in an unexpected shape.`);
}

/** Live (not delisted) perps of the main Hyperliquid dex with usable prices. */
export function parsePerps(raw: unknown): PerpMarket[] {
  if (!Array.isArray(raw) || raw.length < 2) badShape("metaAndAssetCtxs");
  const meta = raw[0] as { universe?: unknown };
  const ctxs = raw[1];
  if (!meta || !Array.isArray(meta.universe) || !Array.isArray(ctxs)) badShape("metaAndAssetCtxs");
  const out: PerpMarket[] = [];
  meta.universe.forEach((u: { name?: unknown; isDelisted?: unknown; maxLeverage?: unknown }, i: number) => {
    const c = ctxs[i] as Record<string, unknown> | undefined;
    if (!c || typeof u?.name !== "string" || u.isDelisted === true) return;
    const markPx = n(c.markPx);
    const prevDayPx = n(c.prevDayPx);
    const oi = n(c.openInterest);
    const vol = n(c.dayNtlVlm);
    const funding = n(c.funding);
    if (!(markPx > 0) || !(prevDayPx > 0) || !Number.isFinite(oi) || !Number.isFinite(vol) || !Number.isFinite(funding)) return;
    const oiUsd = oi * markPx;
    const premium = n(c.premium);
    out.push({
      coin: u.name,
      markPx,
      oraclePx: n(c.oraclePx),
      prevDayPx,
      change24hPct: round((markPx / prevDayPx - 1) * 100, 2),
      volume24hUsd: round(vol, 0),
      openInterestUsd: round(oiUsd, 0),
      volumeToOi: oiUsd > 0 ? round(vol / oiUsd, 2) : 0,
      fundingHourlyPct: round(funding * 100, 6),
      fundingAprPct: round(funding * HOURS_PER_YEAR * 100, 2),
      premiumPct: Number.isFinite(premium) ? round(premium * 100, 4) : 0,
      maxLeverage: Number.isFinite(n(u.maxLeverage)) ? n(u.maxLeverage) : 0,
    });
  });
  if (out.length === 0) badShape("metaAndAssetCtxs");
  return out;
}

export function parseSpot(raw: unknown): SpotMarket[] {
  if (!Array.isArray(raw) || raw.length < 2) badShape("spotMetaAndAssetCtxs");
  const meta = raw[0] as { universe?: unknown; tokens?: unknown };
  const ctxs = raw[1];
  if (!meta || !Array.isArray(meta.universe) || !Array.isArray(meta.tokens) || !Array.isArray(ctxs)) badShape("spotMetaAndAssetCtxs");
  const tokens = new Map<number, { name: string; fullName: string | null; weiDecimals: number | null }>();
  for (const t of meta.tokens as { name?: unknown; index?: unknown; fullName?: unknown; weiDecimals?: unknown }[]) {
    if (typeof t?.name === "string" && typeof t.index === "number")
      tokens.set(t.index, { name: t.name, fullName: typeof t.fullName === "string" ? t.fullName : null, weiDecimals: typeof t.weiDecimals === "number" ? t.weiDecimals : null });
  }
  const byCoin = new Map<string, Record<string, unknown>>();
  for (const c of ctxs as Record<string, unknown>[]) if (typeof c?.coin === "string") byCoin.set(c.coin, c);
  const out: SpotMarket[] = [];
  for (const p of meta.universe as { name?: unknown; tokens?: unknown }[]) {
    if (typeof p?.name !== "string" || !Array.isArray(p.tokens) || p.tokens.length !== 2) continue;
    const base = tokens.get(p.tokens[0] as number);
    const quote = tokens.get(p.tokens[1] as number);
    const c = byCoin.get(p.name);
    if (!base || !quote || !c) continue;
    const markPx = n(c.markPx);
    const prevDayPx = n(c.prevDayPx);
    if (!(markPx > 0)) continue;
    const circ = n(c.circulatingSupply);
    const volume24hUsd = Number.isFinite(n(c.dayNtlVlm)) ? round(n(c.dayNtlVlm), 0) : 0;
    const circulatingSupply = circ > 0 ? circ : null;
    out.push({
      pair: p.name,
      base: base.name,
      quote: quote.name,
      baseFullName: base.fullName,
      markPx,
      prevDayPx,
      change24hPct: prevDayPx > 0 ? round((markPx / prevDayPx - 1) * 100, 2) : 0,
      volume24hUsd,
      circulatingSupply,
      ...marketCapOf({ base: base.name, baseFullName: base.fullName, weiDecimals: base.weiDecimals, circulatingSupply, markPx, volume24hUsd }),
    });
  }
  return out;
}

/** Normalises what a caller types ("hype", "$HYPE", "pepe") to a perp name, or null when there is none. */
export function findPerp(perps: PerpMarket[], input: string): PerpMarket | null {
  const want = input.trim().replace(/^\$/, "").toUpperCase();
  return perps.find((p) => p.coin.toUpperCase() === want) ?? perps.find((p) => textTicker(p.coin).toUpperCase() === want) ?? null;
}

/** The most traded spot pair whose base token is the coin. Bridged Unit tokens (UBTC "Unit Bitcoin") stand in for
 *  BTC, ETH, SOL... when there is no token with the plain name. */
export function findSpot(spot: SpotMarket[], input: string): SpotMarket | null {
  const want = textTicker(input.trim().replace(/^\$/, "")).toUpperCase();
  const pick = (list: SpotMarket[]) => [...list].sort((a, b) => Number(b.quote === "USDC") - Number(a.quote === "USDC") || b.volume24hUsd - a.volume24hUsd)[0] ?? null;
  const exact = spot.filter((s) => s.base.toUpperCase() === want);
  if (exact.length > 0) return pick(exact);
  return pick(spot.filter((s) => s.base.toUpperCase() === `U${want}` && /^Unit\s/i.test(s.baseFullName ?? "")));
}

export async function loadPerps(ctx: SkillContext): Promise<PerpMarket[]> {
  return parsePerps(await ctx.chains.hlInfo({ type: "metaAndAssetCtxs" }));
}

export async function loadSpot(ctx: SkillContext): Promise<SpotMarket[]> {
  return parseSpot(await ctx.chains.hlInfo({ type: "spotMetaAndAssetCtxs" }));
}

// Daily volume history, for "is today's volume unusual". Candles are the same for every caller; keep them 10 minutes.
const CANDLE_CACHE_MS = 600_000;
const candleCache = new WeakMap<object, Map<string, { at: number; value: number | null }>>();

interface Candle {
  t: number;
  o: string;
  c: string;
  v: string;
}

/** Mean daily notional volume of the 7 complete UTC days before today, from 1d candles. Null when there are fewer than 3. */
export function averageDailyVolume(candles: unknown, nowMs: number): number | null {
  if (!Array.isArray(candles)) return null;
  const today = Math.floor(nowMs / 86_400_000) * 86_400_000;
  const days = (candles as Candle[])
    .filter((c) => typeof c?.t === "number" && c.t < today && c.t >= today - 7 * 86_400_000)
    .map((c) => n(c.v) * ((n(c.o) + n(c.c)) / 2))
    .filter((x) => Number.isFinite(x) && x >= 0);
  if (days.length < 3) return null;
  return round(days.reduce((a, b) => a + b, 0) / days.length, 0);
}

// Keyed on ctx.chains: the runtime hands every run the same Chains, while ctx.net is wrapped anew for each run.
export async function loadAverageDailyVolume(coin: string, ctx: SkillContext): Promise<number | null> {
  let cache = candleCache.get(ctx.chains);
  if (!cache) {
    cache = new Map();
    candleCache.set(ctx.chains, cache);
  }
  const hit = cache.get(coin);
  if (hit && ctx.now() - hit.at < CANDLE_CACHE_MS) return hit.value;
  const now = ctx.now();
  const candles = await ctx.chains.hlInfo({ type: "candleSnapshot", req: { coin, interval: "1d", startTime: now - 9 * 86_400_000, endTime: now } });
  const value = averageDailyVolume(candles, now);
  cache.set(coin, { at: now, value });
  return value;
}

/** Compact dollar amount for prose: $1.2B, $183.3M, $45.6K, $12. */
export function usd(x: number): string {
  const a = Math.abs(x);
  const sign = x < 0 ? "-" : "";
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(1)}K`;
  return `${sign}$${a.toFixed(a >= 1 ? 2 : 6).replace(/\.?0+$/, "")}`;
}

export const signed = (x: number, d = 2) => `${x > 0 ? "+" : ""}${x.toFixed(d)}`;

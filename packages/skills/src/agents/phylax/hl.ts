import type { SkillContext } from "../../types.ts";
import { SkillError } from "../../types.ts";

// Hyperliquid helpers shared by order-check and agent-keys: market lookup across the main perp dex, builder-deployed
// (HIP-3) dexes and spot, Hyperliquid's price and size rules, and walking the order book. Response shapes were checked
// against https://api.hyperliquid.xyz/info on 2026-12-14.

/* ---------- info API shapes (only the fields used) ---------- */

export interface PerpAsset {
  name: string;
  szDecimals: number;
  maxLeverage: number;
  marginTableId?: number;
  isDelisted?: boolean;
  onlyIsolated?: boolean;
  marginMode?: string;
}
export interface PerpCtx {
  markPx: string | null;
  oraclePx: string | null;
  midPx: string | null;
  dayNtlVlm?: string;
  openInterest?: string;
}
export interface MarginTable {
  description?: string;
  marginTiers: { lowerBound: string; maxLeverage: number }[];
}
export type PerpMeta = [{ universe: PerpAsset[]; marginTables?: [number, MarginTable][]; collateralToken?: number }, PerpCtx[]];

export interface SpotToken {
  name: string;
  szDecimals: number;
  index: number;
}
export interface SpotPair {
  name: string;
  tokens: [number, number];
  index: number;
}
export interface SpotCtx {
  coin: string;
  markPx: string | null;
  midPx: string | null;
  dayNtlVlm?: string;
}
export type SpotMeta = [{ universe: SpotPair[]; tokens: SpotToken[] }, SpotCtx[]];

export interface BookLevel {
  px: string;
  sz: string;
  n: number;
}
export interface L2Book {
  coin: string;
  time: number;
  levels: [BookLevel[], BookLevel[]];
}

/* ---------- markets ---------- */

export interface Market {
  kind: "perp" | "spot";
  /** The name the API uses for this market: "BTC", "xyz:TSLA", "@107", "PURR/USDC". */
  coin: string;
  /** Readable name: "BTC perp", "xyz:TSLA perp", "HYPE/USDC". */
  label: string;
  /** Builder-deployed perp dex name, null for the main dex and for spot. */
  dex: string | null;
  base: string;
  /** Collateral token for perps, quote token for spot. */
  quote: string;
  szDecimals: number;
  /** 6 for perps, 8 for spot (Hyperliquid's MAX_DECIMALS). */
  maxDecimals: 6 | 8;
  maxLeverage: number | null;
  /** Margin tiers by position notional, from the dex's margin tables. Null when the table is not published (flat). */
  marginTiers: { lowerBound: number; maxLeverage: number }[] | null;
  /** Spot token indexes [base, quote]; null for perps. */
  tokens: [number, number] | null;
  onlyIsolated: boolean;
  delisted: boolean;
  markPx: number | null;
  oraclePx: number | null;
  midPx: number | null;
  /** 24h traded value in the quote token (USD for USDC perps). Null when not reported. */
  dayNtlVlm: number | null;
  /** Open interest in units of the coin (perps only). */
  openInterest: number | null;
}

export const num = (s: string | null | undefined): number | null => {
  if (s === null || s === undefined || s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

function shapeError(what: string): never {
  throw new SkillError("upstream_unavailable", `Hyperliquid returned an unexpected ${what} answer.`);
}

async function perpMarket(ctx: SkillContext, coin: string, dex: string | null): Promise<Market> {
  if (dex) {
    const dexes = await ctx.chains.hlInfo<({ name: string } | null)[]>({ type: "perpDexs" });
    if (!Array.isArray(dexes)) shapeError("perpDexs");
    if (!dexes.some((d) => d?.name === dex)) throw new SkillError("not_found", `There is no perp dex called "${dex}" on Hyperliquid.`);
  }
  const meta = await ctx.chains.hlInfo<PerpMeta>(dex ? { type: "metaAndAssetCtxs", dex } : { type: "metaAndAssetCtxs" });
  if (!Array.isArray(meta) || !meta[0] || !Array.isArray(meta[0].universe) || !Array.isArray(meta[1])) shapeError("metaAndAssetCtxs");
  const universe = meta[0].universe;
  let i = universe.findIndex((u) => u.name === coin);
  if (i < 0) i = universe.findIndex((u) => u.name.toLowerCase() === coin.toLowerCase());
  if (i < 0) throw new SkillError("not_found", `No perp market "${coin}" on Hyperliquid${dex ? ` dex ${dex}` : ""}. For spot, give a pair like "HYPE/USDC".`);
  const a = universe[i]!;
  const c = meta[1][i] ?? ({ markPx: null, oraclePx: null, midPx: null } as PerpCtx);
  const table = a.marginTableId === undefined ? undefined : meta[0].marginTables?.find(([id]) => id === a.marginTableId)?.[1];
  let quote = "USDC";
  if (meta[0].collateralToken !== undefined && meta[0].collateralToken !== 0) {
    const spot = await ctx.chains.hlInfo<{ tokens: SpotToken[] }>({ type: "spotMeta" }).catch(() => null);
    quote = spot?.tokens?.find((t) => t.index === meta[0].collateralToken)?.name ?? `token ${meta[0].collateralToken}`;
  }
  return {
    kind: "perp",
    coin: a.name,
    label: `${a.name} perp`,
    dex,
    base: dex ? a.name.slice(dex.length + 1) : a.name,
    quote,
    szDecimals: a.szDecimals,
    maxDecimals: 6,
    maxLeverage: a.maxLeverage,
    tokens: null,
    marginTiers: table?.marginTiers?.length ? table.marginTiers.map((t) => ({ lowerBound: Number(t.lowerBound), maxLeverage: t.maxLeverage })) : null,
    onlyIsolated: !!a.onlyIsolated || a.marginMode === "strictIsolated",
    delisted: !!a.isDelisted,
    markPx: num(c.markPx),
    oraclePx: num(c.oraclePx),
    midPx: num(c.midPx),
    dayNtlVlm: num(c.dayNtlVlm),
    openInterest: num(c.openInterest),
  };
}

async function spotMarket(ctx: SkillContext, raw: string): Promise<Market> {
  const meta = await ctx.chains.hlInfo<SpotMeta>({ type: "spotMetaAndAssetCtxs" });
  if (!Array.isArray(meta) || !meta[0] || !Array.isArray(meta[0].universe) || !Array.isArray(meta[0].tokens) || !Array.isArray(meta[1])) shapeError("spotMetaAndAssetCtxs");
  const [{ universe, tokens }, ctxs] = meta;
  const token = (i: number) => tokens.find((t) => t.index === i) ?? tokens[i];
  const ctxOf = (name: string) => ctxs.find((c) => c.coin === name);
  let pair = universe.find((p) => p.name === raw);
  if (!pair && raw.includes("/")) {
    const [b, q] = raw.split("/").map((s) => s.trim().toLowerCase());
    const matches = universe.filter((p) => token(p.tokens[0])?.name.toLowerCase() === b && token(p.tokens[1])?.name.toLowerCase() === q);
    // Several pairs can share token names (non-canonical deployments): take the most traded one.
    pair = matches.sort((x, y) => (num(ctxOf(y.name)?.dayNtlVlm) ?? 0) - (num(ctxOf(x.name)?.dayNtlVlm) ?? 0))[0];
  }
  if (!pair) throw new SkillError("not_found", `No spot market "${raw}" on Hyperliquid. Use a pair like "HYPE/USDC" or an index like "@107".`);
  const base = token(pair.tokens[0]);
  const quote = token(pair.tokens[1]);
  if (!base || !quote) shapeError("spotMeta");
  const c = ctxOf(pair.name);
  return {
    kind: "spot",
    coin: pair.name,
    label: `${base.name}/${quote.name}`,
    dex: null,
    base: base.name,
    quote: quote.name,
    szDecimals: base.szDecimals,
    maxDecimals: 8,
    maxLeverage: null,
    marginTiers: null,
    tokens: [base.index, quote.index],
    onlyIsolated: false,
    delisted: false,
    markPx: num(c?.markPx),
    oraclePx: null,
    midPx: num(c?.midPx),
    dayNtlVlm: num(c?.dayNtlVlm),
    openInterest: null,
  };
}

/** "BTC" → main perp dex, "xyz:TSLA" → builder dex, "HYPE/USDC" or "@107" → spot. */
export async function resolveMarket(ctx: SkillContext, raw: string): Promise<Market> {
  const coin = raw.trim();
  if (coin.includes("/") || /^@\d+$/.test(coin)) return spotMarket(ctx, coin);
  const colon = coin.indexOf(":");
  if (colon > 0) {
    const dex = coin.slice(0, colon).toLowerCase();
    return perpMarket(ctx, `${dex}:${coin.slice(colon + 1)}`, dex);
  }
  return perpMarket(ctx, coin, null);
}

/* ---------- price and size rules ---------- */

// https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/tick-and-lot-size
// Prices: at most 5 significant figures and at most MAX_DECIMALS − szDecimals decimals (MAX_DECIMALS 6 perps, 8 spot);
// integer prices are always allowed. Sizes: at most szDecimals decimals.

export const DECIMAL = /^\d{1,20}(\.\d{1,20})?$/;

function parts(s: string): { int: string; frac: string } {
  const [i = "0", f = ""] = s.split(".");
  return { int: i.replace(/^0+(?=\d)/, ""), frac: f.replace(/0+$/, "") };
}

export function decimalsOf(s: string): number {
  return parts(s).frac.length;
}

export function sigFigs(s: string): number {
  const { int, frac } = parts(s);
  return (int + frac).replace(/^0+/, "").length;
}

export interface PriceCheck {
  ok: boolean;
  sigFigs: number;
  decimals: number;
  maxDecimals: number;
  reason: string | null;
}

export function checkPrice(px: string, szDecimals: number, maxDecimals: number): PriceCheck {
  const allowed = Math.max(0, maxDecimals - szDecimals);
  const d = decimalsOf(px);
  const sf = sigFigs(px);
  if (d === 0) return { ok: true, sigFigs: sf, decimals: 0, maxDecimals: allowed, reason: null };
  if (sf > 5) return { ok: false, sigFigs: sf, decimals: d, maxDecimals: allowed, reason: `${px} has ${sf} significant figures; Hyperliquid allows at most 5 unless the price is a whole number` };
  if (d > allowed) return { ok: false, sigFigs: sf, decimals: d, maxDecimals: allowed, reason: `${px} has ${d} decimals; this market allows at most ${allowed}` };
  return { ok: true, sigFigs: sf, decimals: d, maxDecimals: allowed, reason: null };
}

function trim(s: string): string {
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

/** The nearest valid price in the given direction ("down" is never higher than px, "up" never lower). */
export function roundPrice(px: number, szDecimals: number, maxDecimals: number, dir: "down" | "up" | "nearest"): string {
  if (!(px > 0)) return "0";
  const intDigits = Math.floor(Math.log10(px)) + 1;
  const d = Math.max(0, Math.min(maxDecimals - szDecimals, 5 - intDigits));
  const scale = 10 ** d;
  const x = px * scale;
  const r = dir === "down" ? Math.floor(x + 1e-9) : dir === "up" ? Math.ceil(x - 1e-9) : Math.round(x);
  const out = (r / scale).toFixed(d);
  // Rounding up can add a digit (99999.5 → 100000): still valid, an integer.
  return trim(out);
}

/** Truncates a size to szDecimals (never rounds a size up). */
export function roundSize(size: string, szDecimals: number): string {
  const { int, frac } = parts(size);
  const kept = frac.slice(0, szDecimals);
  return trim(kept ? `${int}.${kept}` : int);
}

/** Smallest size with szDecimals decimals whose value at px is at least minValue. */
export function minSizeFor(minValue: number, px: number, szDecimals: number): string {
  const scale = 10 ** szDecimals;
  return trim((Math.ceil((minValue / px) * scale - 1e-9) / scale).toFixed(szDecimals));
}

/* ---------- order book ---------- */

export interface BookWalk {
  /** Size that the visible book fills (within the limit, if one is given). */
  filled: number;
  avgPx: number | null;
  worstPx: number | null;
  levelsUsed: number;
  /** The visible levels ran out before the full size was filled. */
  exhausted: boolean;
}

/** Fills `size` against the side a buy (asks) or sell (bids) would take, stopping at `limitPx` when given. */
export function walkBook(book: L2Book, side: "buy" | "sell", size: number, limitPx?: number): BookWalk {
  const levels = side === "buy" ? book.levels[1] : book.levels[0];
  let left = size;
  let cost = 0;
  let worst: number | null = null;
  let used = 0;
  for (const l of levels) {
    if (left <= 1e-12) break;
    const px = Number(l.px);
    const sz = Number(l.sz);
    if (limitPx !== undefined && (side === "buy" ? px > limitPx : px < limitPx)) break;
    const take = Math.min(left, sz);
    cost += take * px;
    left -= take;
    worst = px;
    used++;
  }
  const filled = size - Math.max(0, left);
  const limitStopped = limitPx !== undefined && used < levels.length;
  return { filled, avgPx: filled > 0 ? cost / filled : null, worstPx: worst, levelsUsed: used, exhausted: left > 1e-12 && !limitStopped };
}

export function isBook(b: unknown): b is L2Book {
  const x = b as L2Book;
  return !!x && Array.isArray(x.levels) && Array.isArray(x.levels[0]) && Array.isArray(x.levels[1]);
}

/* ---------- formatting ---------- */

/** n to `digits` significant figures, for readable output. */
export function sig(n: number, digits = 6): number {
  return Number.isFinite(n) && n !== 0 ? Number(n.toPrecision(digits)) : n;
}

export const pct = (x: number) => Math.round(x * 10_000) / 100;

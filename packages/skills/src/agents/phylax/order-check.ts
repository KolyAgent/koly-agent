import { z } from "zod";
import type { SkillContext, SkillDef } from "../../types.ts";
import { addressSchema, clause, reading } from "./common.ts";
import { DECIMAL, checkPrice, decimalsOf, isBook, minSizeFor, num, pct, resolveMarket, roundPrice, roundSize, sig, walkBook, type BookWalk, type L2Book, type Market } from "./hl.ts";

// Pre-flight for a Hyperliquid order. Checks the order against the exchange's own rules (tick, lot, $10 minimum,
// leverage), against the live market (mark and oracle distance, book depth, slippage) and, given the account,
// against its position and margin. Every rule is from Hyperliquid's docs or the live info API; nothing is signed.

const decimalString = z
  .string()
  .regex(DECIMAL, "a positive decimal number as a string, e.g. \"0.015\"")
  .refine((s) => Number(s) > 0, "must be greater than zero");

const input = z
  .object({
    coin: z
      .string()
      .min(1)
      .max(40)
      .describe('The market: a perp like "BTC", a builder-dex perp like "xyz:TSLA", or a spot pair like "HYPE/USDC" or "@107".'),
    side: z.enum(["buy", "sell"]).describe('"buy" (long, or buy the base token on spot) or "sell" (short, or sell the base token).'),
    size: decimalString.describe('Order size in units of the coin, not dollars, as a decimal string, e.g. "0.015" BTC.'),
    price: decimalString.optional().describe("Limit price as a decimal string. Leave it out for a market order."),
    reduceOnly: z.boolean().default(false).describe("True if the order may only shrink an existing perp position."),
    leverage: z.number().int().min(1).max(200).optional().describe("Leverage you plan to use on this perp (whole number)."),
    user: addressSchema.optional().describe("The trading account (main or sub-account address, not an API wallet). Adds position and margin checks."),
  })
  .strict();

export type Level = "ok" | "info" | "warn" | "reject";

export interface Finding {
  check: string;
  level: Level;
  detail: string;
}

/** Order value below this is rejected by Hyperliquid (MinTradeNtl, MinTradeSpotNtl), unless it exactly closes a position with reduce-only. */
export const MIN_ORDER_VALUE = 10;

// Thresholds. [R] = from Hyperliquid's docs, [J] = Phylax's own; sources in docs/research/phylax-rules.md, section 3.
// Hyperliquid does not publish its "too far from oracle" band, so the price-distance limits borrow the exchange's own
// tolerances: TWAP suborders cap slippage at 3%, triggered TP/SL market orders at 10%.
const AGGRESSIVE_WARN = 0.03; // [R] TWAP suborder max slippage
const AGGRESSIVE_REJECT = 0.1; // [R] TP/SL market order slippage tolerance
const PASSIVE_WARN = 0.3; // [J]
const DECIMAL_SLIP = 5; // [J] price 5x or 1/5 of mark: almost certainly a misplaced decimal point
const SLIPPAGE_WARN = 0.01; // [J]
const SLIPPAGE_REJECT = 0.05; // [J] stricter than the exchange's 10% on purpose
const MARGIN_TIGHT = 0.9; // [J]
/** Mark this far from oracle means a dislocated market. Live main-dex gaps on 2026-12-15: p99 0.42%, max 0.55%. [J] */
export const MARK_ORACLE_GAP = 0.02;
/** An order this large a share of the market's 24h volume is big for the book (JELLY, POPCAT, XPL were thin books). [J] */
export const THIN_SHARE = 0.1;
/** Open orders: 1000 by default, +1 per $5M traded, at most 5000; at 1000+ reduce-only and trigger orders are rejected. [R] */
const OPEN_ORDERS_BASE = 1000;
const OPEN_ORDERS_MAX = 5000;

/** Hyperliquid's maximum market order value by the market's max leverage; limit orders may be 10x that. [R] contract specs */
export function maxMarketOrderValue(maxLeverage: number): number {
  return maxLeverage >= 25 ? 30_000_000 : maxLeverage >= 20 ? 5_000_000 : maxLeverage >= 10 ? 2_000_000 : 500_000;
}

interface Position {
  coin: string;
  szi: string;
  leverage?: { type: string; value: number };
  entryPx?: string;
  liquidationPx?: string | null;
}
interface ClearinghouseState {
  marginSummary?: { accountValue: string };
  withdrawable?: string;
  assetPositions?: { position: Position }[];
}
interface ActiveAssetData {
  leverage?: { type: string; value: number };
  maxTradeSzs?: [string, string];
  availableToTrade?: [string, string];
}
interface SpotState {
  balances?: { coin: string; token: number; total: string; hold: string }[];
}

const worst = (fs: Finding[]): Level => (fs.some((f) => f.level === "reject") ? "reject" : fs.some((f) => f.level === "warn") ? "warn" : "ok");

async function accountChecks(
  ctx: SkillContext,
  user: string,
  m: Market,
  side: "buy" | "sell",
  size: number,
  px: number,
  reduceOnly: boolean,
  leverage: number | undefined,
  out: Finding[],
): Promise<{ exactClose: boolean; account: Record<string, unknown> }> {
  if (m.kind === "spot") {
    const state = await ctx.chains.hlInfo<SpotState>({ type: "spotClearinghouseState", user });
    const bal = (tokenIndex: number | undefined) => {
      const b = state?.balances?.find((x) => x.token === tokenIndex);
      return b ? Math.max(0, Number(b.total) - Number(b.hold)) : 0;
    };
    const baseFree = bal(m.tokens?.[0]);
    const quoteFree = bal(m.tokens?.[1]);
    const need = side === "buy" ? size * px : size;
    const have = side === "buy" ? quoteFree : baseFree;
    const unit = side === "buy" ? m.quote : m.base;
    if (have + 1e-12 < need) out.push({ check: "spot-balance", level: "reject", detail: `needs about ${sig(need)} ${unit} free, the account has ${sig(have)} (balance not already held by open orders)` });
    else out.push({ check: "spot-balance", level: "ok", detail: `${sig(have)} ${unit} free covers the ${sig(need)} ${unit} this order needs` });
    if (reduceOnly) out.push({ check: "reduce-only", level: "warn", detail: "reduce-only applies to perp positions; on spot it does nothing useful" });
    return { exactClose: false, account: { user, [`${m.base}Free`]: sig(baseFree), [`${m.quote}Free`]: sig(quoteFree) } };
  }

  const dexArg = m.dex ? { dex: m.dex } : {};
  const [state, active] = await Promise.all([
    ctx.chains.hlInfo<ClearinghouseState>({ type: "clearinghouseState", user, ...dexArg }),
    ctx.chains.hlInfo<ActiveAssetData>({ type: "activeAssetData", user, coin: m.coin }).catch(() => null),
  ]);
  const pos = state?.assetPositions?.find((p) => p.position?.coin === m.coin)?.position;
  const szi = pos ? Number(pos.szi) : 0;
  const posSide = szi > 0 ? "long" : szi < 0 ? "short" : "flat";
  const abs = Math.abs(szi);
  const opposite = (side === "buy" && szi < 0) || (side === "sell" && szi > 0);
  const exactClose = opposite && Math.abs(size - abs) < 1e-12;
  const accountValue = num(state?.marginSummary?.accountValue) ?? 0;

  if (accountValue === 0 && !state?.assetPositions?.length) {
    const role = await ctx.chains.hlInfo<{ role?: string; data?: { user?: string; master?: string } }>({ type: "userRole", user }).catch(() => null);
    if (role?.role === "agent") out.push({ check: "account", level: "warn", detail: `${user} is an API wallet of ${role.data?.user ?? "another account"}; pass the account it trades for, not the agent address` });
    else out.push({ check: "account", level: "warn", detail: `the account holds nothing on ${m.dex ? `dex ${m.dex}` : "the main perp dex"}: the order would be rejected for lack of margin` });
  }

  // Position direction.
  if (reduceOnly) {
    if (posSide === "flat") out.push({ check: "reduce-only", level: "reject", detail: `reduce-only, but there is no ${m.coin} position to reduce: Hyperliquid rejects it` });
    else if (!opposite) out.push({ check: "reduce-only", level: "reject", detail: `reduce-only ${side} would add to the ${posSide} position (${sig(abs)} ${m.base}): Hyperliquid rejects it` });
    else if (size > abs + 1e-12) out.push({ check: "reduce-only", level: "warn", detail: `size ${sig(size)} is larger than the ${posSide} position of ${sig(abs)}: at most the position closes, the rest does not trade` });
    else out.push({ check: "reduce-only", level: "ok", detail: exactClose ? `closes the whole ${posSide} position of ${sig(abs)}` : `reduces the ${posSide} position from ${sig(abs)} to ${sig(abs - size)}` });
  } else if (opposite && size > abs + 1e-12) {
    out.push({ check: "position-flip", level: "warn", detail: `closes your ${sig(abs)} ${posSide} and opens a ${sig(size - abs)} ${posSide === "long" ? "short" : "long"}; set reduceOnly if you only meant to close` });
  } else if (opposite) {
    out.push({ check: "position", level: "info", detail: `reduces your ${posSide} from ${sig(abs)} to ${sig(abs - size)}; reduceOnly would guarantee it can never flip` });
  } else if (posSide !== "flat") {
    out.push({ check: "position", level: "info", detail: `adds ${sig(size)} to your ${sig(abs)} ${posSide}` });
  } else {
    out.push({ check: "position", level: "info", detail: `opens a new ${side === "buy" ? "long" : "short"}` });
  }

  // Leverage setting and margin.
  const current = active?.leverage?.value ?? pos?.leverage?.value ?? null;
  if (leverage !== undefined && current !== null && leverage !== current)
    out.push({ check: "leverage-setting", level: "warn", detail: `the account is set to ${current}x ${active?.leverage?.type ?? ""} on ${m.coin}; change it to ${leverage}x before sending, or the order uses ${current}x` });
  const lev = leverage ?? current ?? m.maxLeverage ?? 1;
  const increase = opposite ? Math.max(0, size - abs) : size;
  const marginNeeded = (increase * px) / lev;
  const i = side === "buy" ? 0 : 1;
  const maxTrade = num(active?.maxTradeSzs?.[i]);
  const available = num(active?.availableToTrade?.[i]);
  if (!reduceOnly && increase > 0) {
    if (maxTrade !== null && size > maxTrade + 1e-12) out.push({ check: "margin", level: "reject", detail: `Hyperliquid allows at most ${maxTrade} ${m.base} on this side at ${current ?? lev}x with the account's margin; ${sig(size)} would be rejected for insufficient margin` });
    else if (maxTrade !== null && size > maxTrade * MARGIN_TIGHT) out.push({ check: "margin", level: "warn", detail: `uses ${pct(size / maxTrade)}% of the most this account can trade on this side (${maxTrade}); little margin is left afterwards` });
    else if (available !== null && marginNeeded > available) out.push({ check: "margin", level: "reject", detail: `needs about $${sig(marginNeeded)} margin at ${lev}x, $${sig(available)} is available` });
    else out.push({ check: "margin", level: "ok", detail: `needs about $${sig(marginNeeded)} margin at ${lev}x${available !== null ? `, $${sig(available)} available` : ""}` });
  }

  return {
    exactClose,
    account: {
      user,
      accountValueUsd: sig(accountValue),
      withdrawableUsd: num(state?.withdrawable),
      position: pos ? { side: posSide, size: sig(abs), entryPx: num(pos.entryPx), liquidationPx: num(pos.liquidationPx ?? null), leverage: pos.leverage ?? null } : null,
      leverageSetting: active?.leverage ?? null,
      maxTradeSize: maxTrade,
      availableToTradeUsd: available,
      estimatedMarginUsd: sig(marginNeeded),
    },
  };
}

type Side = "buy" | "sell";

/** What every rule below needs to know about the order being checked. */
interface OrderPlan {
  m: Market;
  side: Side;
  /** Size after rounding to the lot; 0 when it rounds to nothing. */
  sizeN: number;
  reduceOnly: boolean;
  leverage: number | undefined;
  user: string | undefined;
  /** An amount in the market's quote: dollars on perps, the quote token on spot. */
  money: (v: number) => string;
}

/** Whether the market can be traded at all, and how its mark sits against the oracle. */
function marketStatusChecks(m: Market, ref: number | null, out: Finding[]): void {
  if (m.delisted) out.push({ check: "market", level: "reject", detail: `${m.label} is delisted on Hyperliquid` });
  if (ref === null) out.push({ check: "market", level: "reject", detail: `${m.label} has no live price right now` });
  if (!m.delisted && ref !== null) out.push({ check: "market", level: "ok", detail: `${m.label} is live, mark ${ref}` });
  if (m.onlyIsolated) out.push({ check: "margin-mode", level: "info", detail: `${m.label} trades in isolated margin only` });
  if (m.dex)
    out.push({ check: "builder-dex", level: "info", detail: `${m.label} is on the builder-deployed dex "${m.dex}": its deployer sets the oracle price and can halt the market, which settles every position at the mark price` });
  if (m.kind === "perp" && m.markPx !== null && m.oraclePx !== null && m.oraclePx > 0) {
    const gap = Math.abs(m.markPx / m.oraclePx - 1);
    if (gap >= MARK_ORACLE_GAP)
      out.push({
        check: "mark-oracle-gap",
        level: m.dex ? "info" : "warn",
        detail: `the mark ${m.markPx} is ${pct(gap)}% from the oracle ${m.oraclePx}${m.dex ? " (common on builder dexes while the underlying market is closed)" : ": the market is dislocated, and margin and liquidations follow the mark"}`,
      });
  }
}

/** Size against the market's lot. Returns the size to send, rounded down when it has too many decimals. */
function lotCheck(size: string, m: Market, out: Finding[]): string {
  let sz = size;
  if (decimalsOf(size) > m.szDecimals) {
    sz = roundSize(size, m.szDecimals);
    out.push({ check: "size-precision", level: "reject", detail: `size ${size} has ${decimalsOf(size)} decimals; ${m.label} allows ${m.szDecimals}${Number(sz) > 0 ? `: use ${sz}` : ""}` });
  } else out.push({ check: "size-precision", level: "ok", detail: `size fits ${m.szDecimals} decimals` });
  if (!(Number(sz) > 0)) out.push({ check: "size-precision", level: "reject", detail: `the smallest size on ${m.label} is ${(10 ** -m.szDecimals).toFixed(m.szDecimals)}` });
  return sz;
}

/** Price against the tick rules. Returns the price to send, rounded toward the passive side when it does not fit. */
function tickCheck(price: string | undefined, side: Side, m: Market, out: Finding[]): string | undefined {
  if (price === undefined) return undefined;
  const pc = checkPrice(price, m.szDecimals, m.maxDecimals);
  if (pc.ok) {
    out.push({ check: "price-tick", level: "ok", detail: `price fits the tick rules (${pc.sigFigs} significant figures, ${pc.decimals} of ${pc.maxDecimals} decimals allowed)` });
    return price;
  }
  // Round toward the passive side, so the fix never makes the order more aggressive.
  const px = roundPrice(Number(price), m.szDecimals, m.maxDecimals, side === "buy" ? "down" : "up");
  out.push({ check: "price-tick", level: "reject", detail: `${pc.reason}: Hyperliquid rejects it; use ${px}` });
  return px;
}

interface BookView {
  book: L2Book | null;
  bestBid: number | null;
  bestAsk: number | null;
  mid: number | null;
}

async function readBook(ctx: SkillContext, m: Market, ref: number | null, sizeN: number, out: Finding[]): Promise<BookView> {
  const raw = ref !== null && sizeN > 0 ? await ctx.chains.hlInfo<L2Book>({ type: "l2Book", coin: m.coin }).catch(() => null) : null;
  const book = isBook(raw) ? raw : null;
  const bestBid = num(book?.levels[0][0]?.px);
  const bestAsk = num(book?.levels[1][0]?.px);
  const mid = m.midPx ?? (bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : ref);
  if (ref !== null && sizeN > 0 && !book) out.push({ check: "book", level: "warn", detail: "could not read the order book; depth and slippage were not checked" });
  return { book, bestBid, bestAsk, mid };
}

/** A limit order: distance from the mark and the oracle, and whether it crosses the book. Returns the immediate fill, if any. */
function limitOrderChecks(o: OrderPlan, px: string, pxN: number, ref: number, view: BookView, out: Finding[]): BookWalk | null {
  const { m, side } = o;
  const dev = (pxN - ref) / ref;
  const aggressive = side === "buy" ? dev > 0 : dev < 0;
  const ratio = pxN / ref;
  if (ratio >= DECIMAL_SLIP || ratio <= 1 / DECIMAL_SLIP) out.push({ check: "price-distance", level: "reject", detail: `limit ${px} is ${sig(ratio, 3)}x the mark ${ref}: looks like a misplaced decimal point` });
  else if (aggressive && Math.abs(dev) >= AGGRESSIVE_REJECT) out.push({ check: "price-distance", level: "reject", detail: `limit ${px} is ${pct(Math.abs(dev))}% ${side === "buy" ? "above" : "below"} the mark ${ref}: a fat-finger price that would sweep the book` });
  else if (aggressive && Math.abs(dev) >= AGGRESSIVE_WARN) out.push({ check: "price-distance", level: "warn", detail: `limit ${px} is ${pct(Math.abs(dev))}% ${side === "buy" ? "above" : "below"} the mark ${ref}` });
  else if (!aggressive && Math.abs(dev) >= PASSIVE_WARN) out.push({ check: "price-distance", level: "warn", detail: `limit ${px} is ${pct(Math.abs(dev))}% ${side === "buy" ? "below" : "above"} the mark ${ref}: it will likely rest unfilled` });
  else out.push({ check: "price-distance", level: "ok", detail: `limit is ${pct(Math.abs(dev))}% ${dev >= 0 ? "above" : "below"} the mark` });
  if (m.oraclePx !== null) {
    const od = Math.abs(pxN - m.oraclePx) / m.oraclePx;
    if (od >= AGGRESSIVE_REJECT && Math.abs(dev) < AGGRESSIVE_REJECT) out.push({ check: "oracle-distance", level: "warn", detail: `limit is ${pct(od)}% from the oracle price ${m.oraclePx}; Hyperliquid rejects orders priced too far from the oracle` });
  }
  const { book, bestBid, bestAsk } = view;
  const crosses = side === "buy" ? bestAsk !== null && pxN >= bestAsk : bestBid !== null && pxN <= bestBid;
  if (!book || !crosses) return null;
  const walk = walkBook(book, side, o.sizeN, pxN);
  out.push({
    check: "crosses-book",
    level: "info",
    detail: `the limit crosses the ${side === "buy" ? "best ask" : "best bid"} (${side === "buy" ? bestAsk : bestBid}): about ${sig(walk.filled)} of ${sig(o.sizeN)} fills at once as a taker${walk.avgPx ? ` at an average ${sig(walk.avgPx)}` : ""}${walk.filled < o.sizeN - 1e-12 ? ", the rest rests on the book" : ""}. Use post-only (Alo) if you meant to be a maker`,
  });
  return walk;
}

/**
 * A market order. Hyperliquid has no true market order; front-ends send an aggressive IOC limit. Walks the visible
 * book for the fill, the slippage and a protective IOC limit price.
 */
function marketOrderChecks(o: OrderPlan, book: L2Book, mid: number, out: Finding[]): { walk: BookWalk; estimate: Record<string, unknown>; suggestedPx: string | null } {
  const { m, side, sizeN } = o;
  const walk = walkBook(book, side, sizeN);
  let suggestedPx: string | null = null;
  if (walk.filled === 0) out.push({ check: "liquidity", level: "reject", detail: "no resting orders on that side of the book: a market order would not fill" });
  else {
    const slip = Math.abs((walk.avgPx! - mid) / mid);
    const worstSlip = Math.abs((walk.worstPx! - mid) / mid);
    if (walk.exhausted) out.push({ check: "liquidity", level: "warn", detail: `the visible book (${walk.levelsUsed} levels) holds only ${sig(walk.filled)} of ${sig(sizeN)}; the rest would fill further away or not at all` });
    else out.push({ check: "liquidity", level: "ok", detail: `the visible book fills the whole size within ${walk.levelsUsed} level${walk.levelsUsed === 1 ? "" : "s"}` });
    const level = slip >= SLIPPAGE_REJECT ? "reject" : slip >= SLIPPAGE_WARN ? "warn" : "ok";
    out.push({ check: "slippage", level, detail: `average fill about ${sig(walk.avgPx!)}, ${pct(slip)}% from mid ${sig(mid)} (last level ${pct(worstSlip)}% away)${level === "reject" ? ": split the order or use a limit" : ""}` });
    // A protective IOC limit at the last level needed: it fills the visible depth and caps the slippage there.
    suggestedPx = roundPrice(walk.worstPx!, m.szDecimals, m.maxDecimals, side === "buy" ? "up" : "down");
  }
  const estimate = { avgFillPx: sig(walk.avgPx ?? 0), worstPx: walk.worstPx, slippagePct: walk.avgPx ? pct(Math.abs((walk.avgPx - mid) / mid)) : null, filledSize: sig(walk.filled), bookExhausted: walk.exhausted };
  return { walk, estimate, suggestedPx };
}

interface Execution {
  pxN: number | null;
  walk: BookWalk | null;
  estimate: Record<string, unknown> | null;
  tif: "Gtc" | "Ioc";
  suggestedPx: string | null;
}

/** How the order would execute against the book, as a limit or as a market order. */
function executionChecks(o: OrderPlan, px: string | undefined, ref: number | null, view: BookView, out: Finding[]): Execution {
  const pxN = px !== undefined ? Number(px) : null;
  const x: Execution = { pxN, walk: null, estimate: null, tif: "Gtc", suggestedPx: px ?? null };
  if (pxN !== null && ref !== null) x.walk = limitOrderChecks(o, px!, pxN, ref, view, out);
  else if (pxN === null && view.book && o.sizeN > 0 && view.mid !== null) {
    const mk = marketOrderChecks(o, view.book, view.mid, out);
    x.tif = "Ioc";
    x.walk = mk.walk;
    x.estimate = mk.estimate;
    x.suggestedPx = mk.suggestedPx;
  }
  if (x.walk && !x.estimate) x.estimate = { immediateFillSize: sig(x.walk.filled), avgFillPx: x.walk.avgPx ? sig(x.walk.avgPx) : null, worstPx: x.walk.worstPx };
  return x;
}

function leverageChecks(m: Market, leverage: number | undefined, out: Finding[]): void {
  if (m.kind === "spot" && leverage !== undefined) out.push({ check: "leverage", level: "warn", detail: "spot orders do not use leverage; it is ignored" });
  if (m.kind !== "perp" || m.maxLeverage === null || leverage === undefined) return;
  if (leverage > m.maxLeverage) out.push({ check: "leverage", level: "reject", detail: `${leverage}x is above ${m.label}'s maximum of ${m.maxLeverage}x` });
  else out.push({ check: "leverage", level: "ok", detail: `${leverage}x is within the ${m.maxLeverage}x maximum` });
}

/** With an account: position, margin and balances, then margin tiers on the position after the order. */
async function accountAndTiers(
  ctx: SkillContext,
  o: OrderPlan,
  valuePx: number | null,
  value: number | null,
  out: Finding[],
): Promise<{ account: Record<string, unknown> | null; exactClose: boolean }> {
  const { m, side, sizeN, leverage, user } = o;
  if (!user || sizeN <= 0 || valuePx === null) {
    if (value !== null) tierCheck(m, value, leverage, out);
    return { account: null, exactClose: false };
  }
  const a = await accountChecks(ctx, user, m, side, sizeN, valuePx, o.reduceOnly, leverage, out);
  // Margin tiers apply to the position after the order.
  const pos = a.account.position as { side: string; size: number } | null;
  const after = pos ? Math.abs((pos.side === "short" ? -pos.size : pos.size) + (side === "buy" ? sizeN : -sizeN)) : sizeN;
  tierCheck(m, after * valuePx, leverage ?? ((a.account.leverageSetting as { value?: number } | null)?.value ?? undefined), out);
  return { account: a.account, exactClose: a.exactClose };
}

/** Size against the exchange's per-order caps and the market's daily volume. */
function sizeLimits(o: OrderPlan, value: number, isMarket: boolean, out: Finding[]): void {
  const { m, money } = o;
  if (m.kind === "perp" && !m.dex && m.maxLeverage !== null) {
    const cap = maxMarketOrderValue(m.maxLeverage) * (isMarket ? 1 : 10);
    if (value > cap)
      out.push({ check: "max-order-value", level: "reject", detail: `worth about ${money(value)}; Hyperliquid caps a ${isMarket ? "market" : "limit"} order on a ${m.maxLeverage}x market at $${sig(cap)}: split it` });
  }
  if (m.delisted || m.dayNtlVlm === null) return;
  if (m.dayNtlVlm <= 0) out.push({ check: "thin-market", level: "warn", detail: `${m.label} traded nothing in the last 24 hours: any fill sets the price` });
  else if (value >= THIN_SHARE * m.dayNtlVlm)
    out.push({ check: "thin-market", level: "warn", detail: `the order is ${pct(value / m.dayNtlVlm)}% of ${m.label}'s 24h volume (${money(m.dayNtlVlm)}): orders this large move a thin book, which is how the JELLY and POPCAT squeezes on Hyperliquid worked` });
}

/** Rough liquidation distance for a fresh isolated position: maintenance margin is half the initial margin at max leverage. [R] */
function liquidationEstimate(o: OrderPlan, account: Record<string, unknown> | null, valuePx: number, value: number, out: Finding[]): void {
  const { m, side } = o;
  const posSide = (account?.position as { side: string } | null | undefined)?.side ?? "flat";
  const opening = !o.reduceOnly && (posSide === "flat" || posSide === (side === "buy" ? "long" : "short"));
  const levUsed = o.leverage ?? ((account?.leverageSetting as { value?: number } | null)?.value ?? undefined);
  if (m.kind !== "perp" || !opening || levUsed === undefined || m.maxLeverage === null) return;
  const tier = m.marginTiers ? [...m.marginTiers].reverse().find((t) => value >= t.lowerBound) : undefined;
  const maxLev = Math.min(m.maxLeverage, tier?.maxLeverage ?? m.maxLeverage);
  const move = 1 / levUsed - 1 / (2 * maxLev);
  if (move <= 0 || move >= 1) return;
  const liqPx = side === "buy" ? valuePx * (1 - move) : valuePx * (1 + move);
  out.push({ check: "liquidation-estimate", level: "info", detail: `at ${levUsed}x isolated, a move of ${pct(move)}% against the position (to about ${sig(liqPx)}) reaches maintenance margin; cross margin draws on the whole account instead` });
}

/** Hyperliquid's $10 minimum (10 of the quote on spot); a reduce-only order that exactly closes a position is exempt. */
function minValueCheck(o: OrderPlan, value: number, valuePx: number, exactClose: boolean, out: Finding[]): void {
  const { m, money, reduceOnly } = o;
  const min = minSizeFor(MIN_ORDER_VALUE, valuePx, m.szDecimals);
  if (value < MIN_ORDER_VALUE) {
    if (reduceOnly && exactClose) out.push({ check: "min-value", level: "ok", detail: `worth ${money(value)}, under the 10 minimum, but allowed: it exactly closes the position with reduce-only` });
    else
      out.push({
        check: "min-value",
        level: "reject",
        detail: `worth about ${money(value)}; Hyperliquid's minimum order is ${m.kind === "perp" ? "$10" : `10 ${m.quote}`} (size ${min} or more at this price)${reduceOnly && !o.user ? ". The one exception is a reduce-only order that exactly closes a position: pass user to check" : ""}`,
      });
  } else if (value < MIN_ORDER_VALUE * 1.02) out.push({ check: "min-value", level: "warn", detail: `worth ${money(value)}, just over the 10 minimum: a small price move can push it under` });
  else out.push({ check: "min-value", level: "ok", detail: `worth about ${money(value)}` });
}

function orderSummary(verdict: Level, findings: Finding[], label: string, isMarket: boolean, suggestedPx: string | null): string {
  const problems = findings.filter((f) => f.level === "reject" || f.level === "warn");
  if (verdict === "reject") {
    const rejects = problems.filter((f) => f.level === "reject");
    return `Do not send as is: ${rejects.map((f) => f.check).join(", ")}. ${rejects[0]!.detail}.`;
  }
  if (verdict === "warn") return `Can be sent, but check: ${problems.map((f) => f.check).join(", ")}. ${problems[0]!.detail}.`;
  return `Passes every check for ${label}.${isMarket && suggestedPx ? ` Send it as an IOC limit at ${suggestedPx} to cap slippage.` : ""}`;
}

export const orderCheck: SkillDef<typeof input> = {
  id: "phylax/order-check",
  agent: "phylax",
  name: "Order pre-flight",
  summary: "Checks a Hyperliquid order against the exchange's rules, the live book and your account before you send it.",
  description:
    "Give it the order you are about to send on Hyperliquid: market, side, size, optional limit price, reduce-only, leverage, and optionally the trading account. It checks that the market exists and is not delisted; that size and price fit the market's lot and tick rules (size within szDecimals; price at most 5 significant figures and at most 6 − szDecimals decimals on perps or 8 − szDecimals on spot, whole numbers always allowed); that the order is worth at least $10 (10 of the quote token on spot); how far a limit sits from the mark and oracle price and whether it crosses the book and fills at once; for a market order, the average fill, slippage and whether the visible book (20 levels a side) is deep enough; leverage against the market's maximum and margin tiers, with a rough liquidation distance; orders above Hyperliquid's maximum order value ($500k to $30M for a market order depending on the market's max leverage, 10x that for a limit); orders that are 10% or more of a thin market's 24h volume; a mark price 2% or more away from the oracle; and builder-deployed (HIP-3) markets, whose deployer sets the oracle and can halt them. With an account it adds the position side and size (reduce-only that would be rejected, orders that flip a position), the account's leverage setting, Hyperliquid's own maximum trade size for that side, spot balances, the open-order limit (reduce-only orders are rejected at 1000 open orders) and the address rate limit. Answers ok, warn or reject with every finding, a plain reading, and the order rounded to valid values. Price-distance limits follow Hyperliquid's own 3% (TWAP) and 10% (TP/SL) slippage tolerances; the other fat-finger thresholds are Phylax's own. Hyperliquid can still reject an order for reasons the public API does not expose (open-interest caps, its oracle band).",
  priceUsd: "0.005",
  input,
  example: { coin: "BTC", side: "buy", size: "0.002", price: "45000", leverage: 10 },
  timeoutMs: 20_000,
  async run({ coin, side, size, price, reduceOnly, leverage, user }, ctx) {
    const m = await resolveMarket(ctx, coin);
    const findings: Finding[] = [];
    const money = (v: number) => (m.kind === "perp" ? `$${sig(v)}` : `${sig(v)} ${m.quote}`);
    const ref = m.markPx ?? m.midPx;
    const isMarket = price === undefined;

    marketStatusChecks(m, ref, findings);
    const sz = lotCheck(size, m, findings);
    const o: OrderPlan = { m, side, sizeN: Number(sz), reduceOnly, leverage, user, money };
    const px = tickCheck(price, side, m, findings);
    const view = await readBook(ctx, m, ref, o.sizeN, findings);
    const x = executionChecks(o, px, ref, view, findings);

    const valuePx = x.pxN ?? x.walk?.avgPx ?? ref;
    const value = valuePx !== null ? o.sizeN * valuePx : null;

    leverageChecks(m, leverage, findings);
    const { account, exactClose } = await accountAndTiers(ctx, o, valuePx, value, findings);
    if (value !== null && o.sizeN > 0) sizeLimits(o, value, isMarket, findings);
    if (valuePx !== null && value !== null) liquidationEstimate(o, account, valuePx, value, findings);
    if (user && o.sizeN > 0) await limitChecks(ctx, user, m, reduceOnly, findings);
    if (value !== null && o.sizeN > 0) minValueCheck(o, value, valuePx!, exactClose, findings);

    const verdict = worst(findings);
    const normalized = o.sizeN > 0 ? { coin: m.coin, side, size: sz, price: x.suggestedPx, tif: x.tif, reduceOnly, valueUsd: value !== null ? sig(value) : null } : null;
    return {
      market: {
        coin: m.coin,
        label: m.label,
        kind: m.kind,
        dex: m.dex,
        quote: m.quote,
        szDecimals: m.szDecimals,
        maxPriceDecimals: Math.max(0, m.maxDecimals - m.szDecimals),
        maxLeverage: m.maxLeverage,
        markPx: m.markPx,
        oraclePx: m.oraclePx,
        midPx: m.midPx,
        bestBid: view.bestBid,
        bestAsk: view.bestAsk,
      },
      order: { side, size, price: price ?? null, type: isMarket ? "market" : "limit", reduceOnly, leverage: leverage ?? null },
      verdict,
      normalized,
      estimate: x.estimate,
      account,
      findings,
      reading: orderReading({ verdict, side, size, price, label: m.label, value, money, findings, normalized, estimate: x.estimate }),
      summary: orderSummary(verdict, findings, m.label, isMarket, x.suggestedPx),
    };
  },
};

interface UserRateLimit {
  cumVlm?: string;
  nRequestsUsed?: number;
  nRequestsCap?: number;
  nRequestsSurplus?: number;
}

/** Open-order limit and address rate limit, from Hyperliquid's "rate limits and user limits" rules. [R] */
async function limitChecks(ctx: SkillContext, user: string, m: Market, reduceOnly: boolean, out: Finding[]) {
  const [open, rate] = await Promise.all([
    ctx.chains.hlInfo<unknown[]>(m.dex ? { type: "openOrders", user, dex: m.dex } : { type: "openOrders", user }).catch(() => null),
    ctx.chains.hlInfo<UserRateLimit>({ type: "userRateLimit", user }).catch(() => null),
  ]);
  const count = Array.isArray(open) ? open.length : null;
  const cumVlm = num(rate?.cumVlm);
  const cap = Math.min(OPEN_ORDERS_MAX, OPEN_ORDERS_BASE + Math.floor((cumVlm ?? 0) / 5_000_000));
  if (count !== null) {
    if (reduceOnly && count >= OPEN_ORDERS_BASE)
      out.push({ check: "open-orders", level: "reject", detail: `the account has ${count} open orders; with ${OPEN_ORDERS_BASE} or more, Hyperliquid rejects reduce-only and trigger orders` });
    else if (count >= cap)
      out.push({ check: "open-orders", level: "warn", detail: `the account has ${count} open orders, at its limit of ${cap} (1000 plus 1 per $5M traded, at most 5000): new orders are rejected until some are cancelled` });
  }
  const used = typeof rate?.nRequestsUsed === "number" ? rate.nRequestsUsed : null;
  const allowed = typeof rate?.nRequestsCap === "number" ? rate.nRequestsCap + (rate.nRequestsSurplus ?? 0) : null;
  if (used !== null && allowed !== null && used >= allowed)
    out.push({ check: "rate-limit", level: "warn", detail: `the address has used ${used} of its ${allowed} actions (1 per USDC traded plus 10,000): Hyperliquid now accepts one action every 10 seconds` });
}

const FIXABLE = new Set(["size-precision", "price-tick"]);

function orderReading(o: {
  verdict: Level;
  side: string;
  size: string;
  price: string | undefined;
  label: string;
  value: number | null;
  money: (v: number) => string;
  findings: Finding[];
  normalized: { size: string; price: string | null; tif: string } | null;
  estimate: Record<string, unknown> | null;
}): string {
  const what = `${o.side} ${o.size} ${o.label} ${o.price === undefined ? "at market" : `at ${o.price}`}${o.value !== null ? ` (about ${o.money(o.value)})` : ""}`;
  const rejects = o.findings.filter((f) => f.level === "reject");
  const warns = o.findings.filter((f) => f.level === "warn");
  const both = (fs: Finding[]) => `${clause(fs[0]!.detail)}${fs[1] ? `; and ${clause(fs[1].detail)}` : ""}`;
  const market = o.price === undefined && o.normalized?.price && o.estimate?.avgFillPx ? `send it as an IOC limit at ${o.normalized.price} to cap slippage (average fill about ${String(o.estimate.avgFillPx)})` : null;
  if (o.verdict === "reject") {
    const fix =
      o.normalized && rejects.every((f) => FIXABLE.has(f.check))
        ? `send it as size ${o.normalized.size}${o.normalized.price ? ` at ${o.normalized.price}` : ""} instead`
        : "do not send it until these are fixed";
    return reading([`Reject: ${what} fails ${rejects.length} check${rejects.length === 1 ? "" : "s"} (${rejects.map((f) => f.check).join(", ")})`, both(rejects), fix]);
  }
  if (o.verdict === "warn")
    return reading([`Warn: ${what} can be sent, but ${warns.length} check${warns.length === 1 ? " needs" : "s need"} a look (${warns.map((f) => f.check).join(", ")})`, both(warns), market ?? "send it only if that is acceptable"]);
  const note = ["crosses-book", "liquidation-estimate", "slippage", "position"].map((c) => o.findings.find((f) => f.check === c)).find(Boolean);
  return reading([`OK: ${what} passes every check`, note ? clause(note.detail) : null, market ?? (o.normalized?.price ? `send it as a ${o.normalized.tif} limit at ${o.normalized.price}` : null)]);
}

function tierCheck(m: Market, notional: number, leverage: number | undefined, out: Finding[]) {
  if (m.kind !== "perp" || !m.marginTiers || m.marginTiers.length < 2 || leverage === undefined) return;
  const tier = [...m.marginTiers].reverse().find((t) => notional >= t.lowerBound);
  if (tier && leverage > tier.maxLeverage)
    out.push({ check: "margin-tier", level: "reject", detail: `a ${m.label} position of about $${sig(notional)} is in the tier from $${sig(tier.lowerBound)}, where the maximum is ${tier.maxLeverage}x, not ${leverage}x` });
}

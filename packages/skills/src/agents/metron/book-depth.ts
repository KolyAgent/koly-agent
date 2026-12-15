import { z } from "zod";
import { SkillError, type SkillContext, type SkillDef } from "../../types.ts";
import { coinInput, fixed, iso, num, resolveMarket, sig, type ResolvedMarket } from "./shared.ts";

// Order-book depth from Hyperliquid's l2Book. Checked live on 2026-12-14:
// - every answer has at most 20 levels per side, at any aggregation;
// - nSigFigs accepts 2, 3, 4 or 5 (or null for full precision); mantissa only with nSigFigs 5, and only 2 or 5;
// - aggregated bids are shown at the bottom of their price bucket and asks at the top, so a bucket's shown price is
//   the worst price of any order in it;
// - an unknown coin is an HTTP 500, a delisted one an empty book.
// Full precision gives the exact touch but often spans only a few basis points, so wider bands are read from
// coarser books: each band uses the finest book whose 20 levels reach past it.

export const LEVELS_PER_SIDE = 20;
export const BANDS_PCT = [0.1, 0.5, 1, 2] as const;

// Liquidity rules. Each number is explained, with its source, in docs/research/metron-rules.md (section 1).
// Tightness (spread), depth and breadth (cost of size) are Kyle's dimensions of liquidity; depth within 1% of mid is
// the measure Kaiko and most crypto desks quote. The class edges were set against live Hyperliquid books on
// 2026-12-15 (BTC and HYPE deep, DOGE moderate, WIF thin, MOVE very thin).
export const BOOK_RULES = {
  /** Spread classes, in basis points of mid. */
  tightSpreadBps: 2,
  normalSpreadBps: 10,
  wideSpreadBps: 50,
  /** Depth classes, on the thinner side within 1% of mid, in US dollars. */
  deepUsd: 5_000_000,
  moderateUsd: 500_000,
  thinUsd: 50_000,
  /** |imbalance| within 1% at or above this leans the book to one side; at or above strongImbalance, strongly. */
  leanImbalance: 0.25,
  strongImbalance: 0.5,
  /** A wall: one full-precision level holding at least wallMedianMultiple x the side's median level and wallSideSharePct of the side. */
  wallMedianMultiple: 5,
  wallSideSharePct: 25,
  /** Stacked levels: at least stackMinLevels levels of stackMedianMultiple x the median on one side and none on the other. */
  stackMedianMultiple: 3,
  stackMinLevels: 3,
  /** Market-order cost classes, slippage against mid in basis points. */
  lowCostBps: 5,
  moderateCostBps: 25,
  highCostBps: 100,
} as const;

export type SpreadClass = "tight" | "normal" | "wide" | "very-wide";
export type DepthClass = "deep" | "moderate" | "thin" | "very-thin";
export type CostClass = "low" | "moderate" | "high" | "severe";

export function spreadClass(bps: number): SpreadClass {
  const r = BOOK_RULES;
  return bps <= r.tightSpreadBps ? "tight" : bps <= r.normalSpreadBps ? "normal" : bps <= r.wideSpreadBps ? "wide" : "very-wide";
}

export function depthClass(thinnerSideUsd: number | null): DepthClass | null {
  if (thinnerSideUsd === null) return null;
  const r = BOOK_RULES;
  return thinnerSideUsd >= r.deepUsd ? "deep" : thinnerSideUsd >= r.moderateUsd ? "moderate" : thinnerSideUsd >= r.thinUsd ? "thin" : "very-thin";
}

export function costClass(slippageBps: number | null, canFill: boolean): CostClass {
  const r = BOOK_RULES;
  if (!canFill || slippageBps === null) return "severe";
  return slippageBps <= r.lowCostBps ? "low" : slippageBps <= r.moderateCostBps ? "moderate" : slippageBps <= r.highCostBps ? "high" : "severe";
}

export type Lean = "bid-heavy" | "ask-heavy" | "balanced";
export function leanOf(imb: number | null): { lean: Lean; strong: boolean } {
  if (imb === null || Math.abs(imb) < BOOK_RULES.leanImbalance) return { lean: "balanced", strong: false };
  return { lean: imb > 0 ? "bid-heavy" : "ask-heavy", strong: Math.abs(imb) >= BOOK_RULES.strongImbalance };
}

export interface Wall {
  side: "bid" | "ask";
  px: number;
  coins: number;
  notional: number;
  /** Distance from mid in basis points. */
  distanceBps: number;
  orders: number;
  /** Level notional over the side's median level notional. */
  multipleOfMedian: number;
  /** Share of the side's visible full-precision notional. */
  sideSharePct: number;
}

function medianOf(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/**
 * Outsized single levels on one side of the full-precision book, largest first. A snapshot cannot show intent: a wall
 * is consistent with genuine resting interest and with an order meant to be pulled before it trades (the CFTC's
 * "appearance of false market depth"). Needs at least 5 levels on the side to have a meaningful median.
 */
export function findWalls(levels: Level[], side: "bid" | "ask", mid: number): { walls: Wall[]; stacked: number } {
  if (levels.length < 5) return { walls: [], stacked: 0 };
  const notionals = levels.map((l) => l.px * l.sz);
  const med = medianOf(notionals);
  const total = notionals.reduce((a, b) => a + b, 0);
  if (!(med > 0) || !(total > 0)) return { walls: [], stacked: 0 };
  const walls: Wall[] = [];
  let stacked = 0;
  levels.forEach((l, i) => {
    const x = notionals[i]!;
    if (x >= BOOK_RULES.stackMedianMultiple * med) stacked++;
    if (x >= BOOK_RULES.wallMedianMultiple * med && (x / total) * 100 >= BOOK_RULES.wallSideSharePct) {
      walls.push({
        side,
        px: l.px,
        coins: l.sz,
        notional: x,
        distanceBps: fixed((Math.abs(l.px - mid) / mid) * 1e4, 1)!,
        orders: l.n,
        multipleOfMedian: fixed(x / med, 1)!,
        sideSharePct: fixed((x / total) * 100, 1)!,
      });
    }
  });
  walls.sort((a, b) => b.notional - a.notional);
  return { walls, stacked };
}

/** Compact dollars for readings: $1.23M, $45.6k, $12. */
/** Digit-grouped number for readings, e.g. 5,000,000 or 831,755.78. */
export function grouped(n: number): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: 8 });
}

export function compactUsd(n: number): string {
  const a = Math.abs(n);
  const s = n < 0 ? "-" : "";
  if (a >= 1e9) return `${s}$${fixed(a / 1e9, 2)}B`;
  if (a >= 1e6) return `${s}$${fixed(a / 1e6, 2)}M`;
  if (a >= 1e3) return `${s}$${fixed(a / 1e3, 1)}k`;
  return `${s}$${fixed(a, 0)}`;
}

export interface Level {
  px: number;
  sz: number;
  n: number;
}

export interface Book {
  /** Best first: bids high to low, asks low to high. */
  bids: Level[];
  asks: Level[];
  time: number | null;
}

export type Resolution = "full" | "sig4" | "sig3" | "sig2";
const SIG: Record<Exclude<Resolution, "full">, number> = { sig4: 4, sig3: 3, sig2: 2 };
/** Finest first. */
export const RESOLUTIONS: Resolution[] = ["full", "sig4", "sig3", "sig2"];

export function parseBook(raw: unknown): Book {
  const r = raw as { levels?: unknown; time?: unknown } | null;
  if (!r || !Array.isArray(r.levels) || r.levels.length !== 2) throw new SkillError("upstream_unavailable", "Hyperliquid's order book answer had an unexpected shape.");
  const side = (xs: unknown): Level[] =>
    (Array.isArray(xs) ? xs : [])
      .map((l: { px?: unknown; sz?: unknown; n?: unknown }) => ({ px: num(l?.px), sz: num(l?.sz), n: num(l?.n) ?? 0 }))
      .filter((l): l is Level => l.px !== null && l.px > 0 && l.sz !== null && l.sz > 0);
  return { bids: side(r.levels[0]), asks: side(r.levels[1]), time: typeof r.time === "number" ? r.time : null };
}

// Band edges are products like 100 * 1.005, which floating point puts a hair under 100.5; a level sitting exactly on
// the edge must still count.
const TOL = 1e-12;
const inBand = (side: "bid" | "ask", px: number, edge: number) => (side === "bid" ? px >= edge * (1 - TOL) : px <= edge * (1 + TOL));

/** True when the listed levels of one side reach the band edge, or the side is shorter than the cap (nothing hidden). */
export function reaches(levels: Level[], side: "bid" | "ask", edge: number, cap = LEVELS_PER_SIDE): boolean {
  if (levels.length < cap) return true;
  const last = levels[levels.length - 1]!;
  return side === "bid" ? last.px <= edge * (1 + TOL) : last.px >= edge * (1 - TOL);
}

/** Coins and quote notional resting at prices no worse than the edge. */
export function depthWithin(levels: Level[], side: "bid" | "ask", edge: number): { coins: number; notional: number; levels: number; orders: number } {
  let coins = 0;
  let notional = 0;
  let count = 0;
  let orders = 0;
  for (const l of levels) {
    if (!inBand(side, l.px, edge)) break;
    coins += l.sz;
    notional += l.sz * l.px;
    count++;
    orders += l.n;
  }
  return { coins, notional, levels: count, orders };
}

export interface Walk {
  filledSize: number;
  filledNotional: number;
  avgPx: number | null;
  worstPx: number | null;
  levelsUsed: number;
  complete: boolean;
}

/** Takes liquidity level by level until `size` coins (or `notional` in the quote token) are filled. */
export function walk(levels: Level[], target: { size: number } | { notional: number }): Walk {
  let size = 0;
  let notional = 0;
  let worst: number | null = null;
  let used = 0;
  const EPS = 1e-12;
  for (const l of levels) {
    const left = "size" in target ? target.size - size : (target.notional - notional) / l.px;
    if (left <= EPS) break;
    const take = Math.min(l.sz, left);
    size += take;
    notional += take * l.px;
    worst = l.px;
    used++;
  }
  const complete = "size" in target ? size >= target.size * (1 - 1e-9) : notional >= target.notional * (1 - 1e-9);
  return { filledSize: size, filledNotional: notional, avgPx: size > 0 ? notional / size : null, worstPx: worst, levelsUsed: used, complete };
}

export const imbalance = (bid: number, ask: number): number | null => (bid + ask > 0 ? fixed((bid - ask) / (bid + ask), 3) : null);

const input = z
  .object({
    coin: coinInput,
    size: z.number().positive().max(1e12).optional().describe("Optional order size in coins (base units). The answer then prices a market buy and a market sell of this size against the book."),
    notionalUsd: z
      .number()
      .positive()
      .max(1e11)
      .optional()
      .describe("Optional order size in US dollars, instead of size. Converted to the quote token at its USD price."),
  })
  .strict()
  .refine((v) => v.size === undefined || v.notionalUsd === undefined, { message: "give either size or notionalUsd, not both", path: ["notionalUsd"] });

type Input = z.output<typeof input>;

async function loadBooks(ctx: SkillContext, coin: string): Promise<Map<Resolution, Book>> {
  const calls = RESOLUTIONS.map((r) => ctx.chains.hlInfo<unknown>(r === "full" ? { type: "l2Book", coin } : { type: "l2Book", coin, nSigFigs: SIG[r] }));
  const res = await Promise.allSettled(calls);
  const books = new Map<Resolution, Book>();
  // The full-precision book must answer; a coarser one that fails only narrows how far the bands can reach.
  if (res[0]!.status === "rejected") throw res[0]!.reason;
  res.forEach((r, i) => {
    if (r.status === "fulfilled") books.set(RESOLUTIONS[i]!, parseBook(r.value));
  });
  return books;
}

function fillSide(books: Map<Resolution, Book>, side: "buy" | "sell", target: { size: number } | { notional: number }, mid: number, quoteUsd: number | null) {
  const avail = RESOLUTIONS.filter((r) => books.has(r));
  let chosen: Resolution = avail[avail.length - 1]!;
  let w: Walk | null = null;
  for (const r of avail) {
    const b = books.get(r)!;
    const x = walk(side === "buy" ? b.asks : b.bids, target);
    if (x.complete) {
      chosen = r;
      w = x;
      break;
    }
  }
  const book = books.get(chosen)!;
  const levels = side === "buy" ? book.asks : book.bids;
  if (!w) w = walk(levels, target);
  const dir = side === "buy" ? 1 : -1;
  const bps = (px: number | null) => (px === null ? null : fixed(((px - mid) / mid) * 1e4 * dir, 2));
  return {
    side,
    canFill: w.complete,
    filledSize: sig(w.filledSize, 8),
    filledNotional: sig(w.filledNotional, 8),
    filledUsd: quoteUsd === null ? null : fixed(w.filledNotional * quoteUsd),
    avgPx: sig(w.avgPx, 8),
    worstPx: sig(w.worstPx, 8),
    slippageBps: bps(w.avgPx),
    worstLevelBps: bps(w.worstPx),
    levelsUsed: w.levelsUsed,
    resolution: chosen,
    exact: chosen === "full",
    /** The visible levels ran out before the order was filled, and the side has more levels than the API shows. */
    cappedByVisibleLevels: !w.complete && levels.length >= LEVELS_PER_SIDE,
    costClass: costClass(bps(w.avgPx), w.complete),
  };
}

type Fill = ReturnType<typeof fillSide>;

function bandRow(books: Map<Resolution, Book>, pctBand: number, mid: number, quoteUsd: number | null) {
  const bidEdge = mid * (1 - pctBand / 100);
  const askEdge = mid * (1 + pctBand / 100);
  const avail = RESOLUTIONS.filter((r) => books.has(r));
  const chosen = avail.find((r) => reaches(books.get(r)!.bids, "bid", bidEdge) && reaches(books.get(r)!.asks, "ask", askEdge)) ?? avail[avail.length - 1]!;
  const b = books.get(chosen)!;
  const bid = depthWithin(b.bids, "bid", bidEdge);
  const ask = depthWithin(b.asks, "ask", askEdge);
  const usd = (x: number) => (quoteUsd === null ? null : fixed(x * quoteUsd));
  return {
    withinPct: pctBand,
    bid: { coins: sig(bid.coins, 8), notional: sig(bid.notional, 8), usd: usd(bid.notional), orders: bid.orders },
    ask: { coins: sig(ask.coins, 8), notional: sig(ask.notional, 8), usd: usd(ask.notional), orders: ask.orders },
    imbalance: imbalance(bid.notional, ask.notional),
    resolution: chosen,
    // Aggregated buckets that straddle the band edge are left out, so those figures are a floor.
    exact: chosen === "full",
    complete: reaches(b.bids, "bid", bidEdge) && reaches(b.asks, "ask", askEdge),
  };
}

const fmt = (n: number | null) => (n === null ? "n/a" : n >= 1e6 ? `$${fixed(n / 1e6, 2)}M` : n >= 1e3 ? `$${fixed(n / 1e3, 1)}k` : `$${fixed(n, 0)}`);

type Band = ReturnType<typeof bandRow>;

export interface Liquidity {
  spreadClass: SpreadClass;
  /** Null when the quote token has no USD price. */
  depthClass: DepthClass | null;
  /** The thinner side within 1% of mid, in US dollars. */
  depth1PctUsd: number | null;
  /** Imbalance of the best bid and best ask queues, in coins: (bid - ask) / (bid + ask). */
  touchImbalance: number | null;
  /** Imbalance within 1% of mid, as in bands. */
  imbalance1Pct: number | null;
  lean: Lean;
  strongLean: boolean;
  /** At most one per side, the largest; from the full-precision book only. */
  walls: Wall[];
  /** One side carries several outsized levels and the other none: consistent with layering, not proof of it. */
  stackedSide: "bid" | "ask" | null;
  flags: string[];
}

export function assessLiquidity(full: Book, mid: number, spreadBps: number, one: Band | undefined, quoteUsd: number | null, fills: Fill[] | null): Liquidity {
  const depth = one && one.bid.usd !== null && one.ask.usd !== null ? Math.min(one.bid.usd, one.ask.usd) : null;
  const bidQ = full.bids[0]?.sz ?? 0;
  const askQ = full.asks[0]?.sz ?? 0;
  const touch = imbalance(bidQ, askQ);
  const imb = one?.imbalance ?? null;
  const { lean, strong } = leanOf(imb);
  const b = findWalls(full.bids, "bid", mid);
  const a = findWalls(full.asks, "ask", mid);
  const toUsd = (w: Wall): Wall => ({ ...w, px: sig(w.px, 8)!, coins: sig(w.coins, 8)!, notional: quoteUsd === null ? sig(w.notional, 6)! : fixed(w.notional * quoteUsd, 0)! });
  const walls = [b.walls[0], a.walls[0]].filter((w): w is Wall => !!w).map(toUsd);
  const r = BOOK_RULES;
  const stackedSide = b.stacked >= r.stackMinLevels && a.stacked === 0 ? "bid" : a.stacked >= r.stackMinLevels && b.stacked === 0 ? "ask" : null;
  const sc = spreadClass(spreadBps);
  const dc = depthClass(depth);
  const flags: string[] = [];
  if (sc === "wide" || sc === "very-wide") flags.push("wide_spread");
  if (dc === "thin" || dc === "very-thin") flags.push("thin_book");
  if (strong) flags.push("one_sided_depth");
  for (const w of walls) flags.push(`wall_${w.side}`);
  if (stackedSide) flags.push("stacked_levels");
  if (fills?.some((f) => !f.canFill)) flags.push("order_exceeds_visible_book");
  else if (fills?.some((f) => f.costClass === "high" || f.costClass === "severe")) flags.push("high_order_cost");
  return { spreadClass: sc, depthClass: dc, depth1PctUsd: depth === null ? null : fixed(depth, 2), touchImbalance: touch, imbalance1Pct: imb, lean, strongLean: strong, walls, stackedSide, flags };
}

const SPREAD_WORD: Record<SpreadClass, string> = { tight: "a tight", normal: "a normal", wide: "a wide", "very-wide": "a very wide" };
const DEPTH_WORD: Record<DepthClass, string> = { deep: "deep", moderate: "moderate", thin: "thin", "very-thin": "very thin" };

/**
 * One to three sentences from fixed templates. Every number in them is a field of the same answer: spread.bps,
 * bands[withinPct 1], liquidity.* and order.*. Inferences are hedged; nothing is advice.
 */
export function bookReading(
  label: string,
  spreadBps: number,
  one: Band | undefined,
  liq: Liquidity,
  fills: Fill[] | null,
  orderLabel: string | null,
  unit: string,
): string {
  const parts: string[] = [];
  const depthPart =
    one && one.bid.usd !== null && one.ask.usd !== null
      ? `${compactUsd(one.bid.usd)} of bids and ${compactUsd(one.ask.usd)} of asks rest within ${one.withinPct}% of mid`
      : one
        ? `${one.bid.coins} ${unit} of bids and ${one.ask.coins} ${unit} of asks rest within ${one.withinPct}% of mid`
        : "";
  parts.push(`${label} has ${SPREAD_WORD[liq.spreadClass]} spread of ${spreadBps} bps${liq.depthClass ? ` and ${DEPTH_WORD[liq.depthClass]} depth` : ""}${depthPart ? `: ${depthPart}` : ""}.`);

  const wall = [...liq.walls].sort((a, b) => b.multipleOfMedian - a.multipleOfMedian)[0];
  if (wall) {
    const who = wall.orders > 0 ? ` from ${wall.orders} order${wall.orders === 1 ? "" : "s"}` : "";
    parts.push(
      `The ${wall.side} level ${wall.distanceBps} bps from mid holds ${wall.multipleOfMedian}x the side's median level${who}; one snapshot cannot tell resting interest from an order that may be pulled${liq.stackedSide === wall.side ? ", and the stack of large levels on that side alone is consistent with layering" : ""}.`,
    );
  } else if (liq.lean !== "balanced" && liq.imbalance1Pct !== null) {
    parts.push(
      `Resting size within 1% leans to the ${liq.lean === "bid-heavy" ? "bid" : "ask"} side (imbalance ${liq.imbalance1Pct}); imbalance has been linked to the next few price ticks, not to direction over hours.`,
    );
  } else if (liq.stackedSide) {
    parts.push(`Several large levels sit on the ${liq.stackedSide} side and none on the other, a pattern consistent with layering that one snapshot cannot confirm.`);
  }

  if (fills && orderLabel) {
    const [buy, sell] = fills as [Fill, Fill];
    if (buy.canFill && sell.canFill) {
      const worse = Math.max(buy.slippageBps ?? 0, sell.slippageBps ?? 0);
      parts.push(`A market order of ${orderLabel} would pay about ${buy.slippageBps} bps from mid to buy and ${sell.slippageBps} bps to sell, a ${costClass(worse, true)} cost before fees.`);
    } else {
      const short = !buy.canFill ? buy : sell;
      parts.push(
        `A market ${short.side} of ${orderLabel} finds only ${grouped(short.filledSize ?? 0)} ${unit} in the ${short.cappedByVisibleLevels ? "levels the API shows" : "whole book"}${short.cappedByVisibleLevels ? ", so its full cost cannot be measured" : ""}.`,
      );
    }
  }
  return parts.slice(0, 3).join(" ");
}

function summaryLine(m: ResolvedMarket, mid: number, spreadBps: number | null, one: ReturnType<typeof bandRow> | undefined, fills: ReturnType<typeof fillSide>[] | null, label: string | null) {
  const parts = [`${m.label} ${m.kind}: mid ${sig(mid)}, spread ${spreadBps ?? "n/a"} bps`];
  if (one) parts.push(`within 1% of mid ${fmt(one.bid.usd)} bid / ${fmt(one.ask.usd)} ask${one.imbalance !== null ? ` (imbalance ${one.imbalance > 0 ? "+" : ""}${one.imbalance})` : ""}`);
  if (fills && label) {
    const f = (x: ReturnType<typeof fillSide>) => (x.canFill ? `${x.side} ${x.slippageBps} bps` : `${x.side} only ${x.filledSize} ${m.kind === "perp" ? m.coin : "coins"} visible`);
    parts.push(`${label}: ${fills.map(f).join(", ")}`);
  }
  return `${parts.join("; ")}.`;
}

async function run(inp: Input, ctx: SkillContext) {
  const market = await resolveMarket(ctx, inp.coin);
  const books = await loadBooks(ctx, market.coin);
  const full = books.get("full")!;
  const notes: string[] = [];
  const bestBid = full.bids[0]?.px ?? null;
  const bestAsk = full.asks[0]?.px ?? null;

  const base = {
    market: { coin: market.coin, label: market.label, kind: market.kind, dex: market.dex, quote: market.quote, quoteUsd: sig(market.quoteUsd) },
    bookTime: full.time === null ? null : iso(full.time),
    asOf: iso(ctx.now()),
  };

  if (bestBid === null || bestAsk === null) {
    const empty = bestBid === null && bestAsk === null;
    return {
      ...base,
      status: empty ? ("empty_book" as const) : ("one_sided" as const),
      summary: empty
        ? `${market.label} has no resting orders${market.delisted ? "; the market is delisted" : ""}.`
        : `${market.label} has only ${bestBid === null ? "asks" : "bids"} resting, so there is no mid price to measure depth from.`,
      reading: empty
        ? `${market.label} has no resting orders, so spread, depth and order cost cannot be measured${market.delisted ? "; the market is delisted" : ""}.`
        : `${market.label} has only ${bestBid === null ? "asks" : "bids"} resting; with no mid price there is no spread or depth to measure, which is consistent with an idle or newly listed market.`,
      bestBid: sig(bestBid),
      bestAsk: sig(bestAsk),
      basis: "rules" as const,
      notes,
    };
  }

  const mid = (bestBid + bestAsk) / 2;
  const spread = bestAsk - bestBid;
  const spreadBps = fixed((spread / mid) * 1e4, 2);
  const bands = BANDS_PCT.map((b) => bandRow(books, b, mid, market.quoteUsd));

  let order: { size: number } | { notional: number } | null = null;
  let orderLabel: string | null = null;
  if (inp.size !== undefined) {
    order = { size: inp.size };
    orderLabel = `${inp.size} ${market.kind === "perp" ? market.coin : market.label.split("/")[0]}`;
  } else if (inp.notionalUsd !== undefined) {
    if (market.quoteUsd === null || market.quoteUsd <= 0)
      throw new SkillError("invalid_input", `There is no USD price for ${market.quote}, the quote token of ${market.label}; give size in coins instead.`);
    order = { notional: inp.notionalUsd / market.quoteUsd };
    orderLabel = `$${inp.notionalUsd}`;
  }
  const fills = order ? [fillSide(books, "buy", order, mid, market.quoteUsd), fillSide(books, "sell", order, mid, market.quoteUsd)] : null;

  const one = bands.find((b) => b.withinPct === 1);
  const liquidity = assessLiquidity(full, mid, spreadBps ?? 0, one, market.quoteUsd, fills);
  const unit = market.kind === "perp" ? market.coin : (market.label.split("/")[0] ?? "coins");
  const readingLabel =
    inp.size !== undefined ? `${grouped(inp.size)} ${unit}` : inp.notionalUsd !== undefined ? `$${grouped(inp.notionalUsd)}` : null;
  const reading = bookReading(market.label, spreadBps ?? 0, one, liquidity, fills, readingLabel, unit);

  const lastBid = full.bids[full.bids.length - 1]!.px;
  const lastAsk = full.asks[full.asks.length - 1]!.px;
  notes.push(
    `Hyperliquid returns at most ${LEVELS_PER_SIDE} price levels per side. At full precision they reach ${fixed(((mid - lastBid) / mid) * 100, 3)}% below and ${fixed(((lastAsk - mid) / mid) * 100, 3)}% above mid; wider bands use books aggregated to 4, 3 or 2 significant figures.`,
  );
  if (bands.some((b) => !b.exact)) notes.push("In aggregated books an order is shown at the worst price of its bucket, so band depth from them is a floor and fill prices from them are cautious.");
  if (bands.some((b) => !b.complete)) notes.push("For bands marked complete: false even the coarsest book does not reach the band edge; more liquidity may rest beyond what is shown.");
  if (fills?.some((f) => !f.canFill)) {
    notes.push(
      fills.some((f) => f.cappedByVisibleLevels)
        ? "The order is larger than the visible book on at least one side; the API shows only the nearest levels, so this is a limit of the data, not proof the book cannot absorb it."
        : "The order is larger than everything resting on at least one side of the book.",
    );
  }
  if (fills) notes.push("Fill prices assume a market order that takes resting liquidity now; fees and hidden or incoming orders are not included.");
  if (market.quoteUsd === null) notes.push(`No USD price for ${market.quote}; depth is given in coins and in ${market.quote} only.`);
  else if (market.quote !== "USDC") notes.push(`Prices are in ${market.quote}; USD figures use its spot price of ${sig(market.quoteUsd)}.`);
  if (market.delisted) notes.push("This market is delisted.");
  if (liquidity.walls.length || liquidity.stackedSide)
    notes.push("Walls and stacked levels are read from one full-precision snapshot: they show where size rests now, not whether it will stay or trade.");
  notes.push("Spread, depth and cost classes, the imbalance lean and walls come from fixed thresholds (the thresholds field); no language model is used.");

  return {
    ...base,
    status: "ok" as const,
    summary: summaryLine(market, mid, spreadBps, one, fills, orderLabel),
    reading,
    bestBid: { px: sig(bestBid), sz: full.bids[0]!.sz, orders: full.bids[0]!.n },
    bestAsk: { px: sig(bestAsk), sz: full.asks[0]!.sz, orders: full.asks[0]!.n },
    midPx: sig(mid, 8),
    spread: { abs: sig(spread, 8), bps: spreadBps },
    visibleLevels: { bids: full.bids.length, asks: full.asks.length, capPerSide: LEVELS_PER_SIDE },
    bands,
    order: order && fills ? { requested: inp.size !== undefined ? { size: inp.size } : { notionalUsd: inp.notionalUsd }, buy: fills[0], sell: fills[1] } : null,
    liquidity,
    thresholds: BOOK_RULES,
    basis: "rules" as const,
    notes,
  };
}

export const bookDepth: SkillDef<typeof input> = {
  id: "metron/book-depth",
  agent: "metron",
  name: "Book depth",
  summary: "Spread, depth within 0.1% to 2% of mid, imbalance, outsized resting levels and the cost of a market order on one Hyperliquid market, with a plain-English reading.",
  description:
    "Reads the live order book of one Hyperliquid perp or spot market and returns the best bid and ask, the spread in price and basis points, and the coins and dollars resting within 0.1%, 0.5%, 1% and 2% of mid on each side with the bid/ask imbalance. Give an order size in coins or dollars and it also walks the book for a market buy and a market sell: average fill price, worst level reached, slippage against mid in basis points, a cost class, and whether the visible book can fill it. Fixed thresholds then class the spread (tight to very wide), the depth on the thinner side within 1% (deep to very thin), the imbalance lean of the top queue and of the 1% band, and mark walls: single levels holding at least 5x the side's median level and a quarter of the side, with their order count, plus one-sided stacks of large levels that are consistent with layering. A reading of one to three sentences states these with the answer's own numbers; it hedges every inference, because one snapshot cannot show whether a wall will stay, and imbalance has been linked to the next few ticks, not to direction over hours. Hyperliquid shows only 20 price levels per side, so wide bands are read from aggregated books (marked, and counted as a floor), and an order that runs past the visible levels is flagged as capped by the data. Fees are not included. No language model is used.",
  priceUsd: "0.005",
  input,
  example: { coin: "BTC", size: 5 },
  timeoutMs: 15_000,
  run,
};

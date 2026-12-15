import { z } from "zod";
import type { SkillContext, SkillDef } from "../../types.ts";
import { addressInput, fixed, iso, loadPerpAccounts, num, positionsOf, shortAddr, sig } from "./shared.ts";

const input = z
  .object({
    address: addressInput.describe("Hyperliquid account to check."),
    thresholdPct: z
      .number()
      .min(1)
      .max(50)
      .default(10)
      .describe("A position closer than this many percent to its liquidation price counts as danger; closer than twice this, as watch. 1 to 50, default 10."),
  })
  .strict();

type Input = z.output<typeof input>;

export type RiskLevel = "none" | "watch" | "danger";

export function levelFor(distancePct: number | null, thresholdPct: number): RiskLevel {
  if (distancePct === null) return "none";
  if (distancePct <= thresholdPct) return "danger";
  if (distancePct <= thresholdPct * 2) return "watch";
  return "none";
}

const rank: Record<RiskLevel, number> = { none: 0, watch: 1, danger: 2 };
const DAY = 86_400_000;

// Liquidation rules. Sources and reasoning in docs/research/metron-rules.md (section 3). Hyperliquid liquidates a
// cross account once its value falls to the maintenance margin (ratio 100%); below two thirds of it (ratio 150%) the
// backstop liquidator takes over and the remaining margin is lost. Positions above $100k are liquidated 20% at a time
// first. A distance in percent means more next to the coin's own volatility: under a random walk the typical move over
// n days is the daily standard deviation times the square root of n.
export const LIQ_RULES = {
  watchRatioPct: 50,
  dangerRatioPct: 80,
  liquidationRatioPct: 100,
  backstopRatioPct: 150,
  partialLiquidationUsd: 100_000,
  partialLiquidationSharePct: 20,
  /** Daily candles read per coin, and the fewest daily returns needed for a volatility figure. */
  volatilityDays: 30,
  minReturns: 10,
  /** Volatility is read for at most this many positions, nearest to liquidation first. */
  maxVolatilityCoins: 5,
} as const;

export type Reach = "a day" | "a week" | "a month" | "beyond a month";

/** Standard deviation of daily log returns, in percent, from completed daily closes (oldest first). */
export function dailyVolatilityPct(closes: number[]): number | null {
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) if (closes[i - 1]! > 0 && closes[i]! > 0) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  if (rets.length < LIQ_RULES.minReturns) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(v) * 100;
}

/** Which horizon's typical move (one standard deviation, square-root-of-time scaled) already covers the distance. */
export function reachOf(distanceInDailyMoves: number): Reach {
  if (distanceInDailyMoves <= 1) return "a day";
  if (distanceInDailyMoves <= Math.sqrt(7)) return "a week";
  if (distanceInDailyMoves <= Math.sqrt(30)) return "a month";
  return "beyond a month";
}

interface CandleRaw {
  t: number;
  c: string;
}

async function loadVolatility(ctx: SkillContext, coins: string[]): Promise<Map<string, { pct: number; returns: number }>> {
  const now = ctx.now();
  const today = Math.floor(now / DAY) * DAY;
  const res = await Promise.allSettled(
    coins.map((coin) => ctx.chains.hlInfo<CandleRaw[]>({ type: "candleSnapshot", req: { coin, interval: "1d", startTime: today - (LIQ_RULES.volatilityDays + 1) * DAY, endTime: now } })),
  );
  const out = new Map<string, { pct: number; returns: number }>();
  res.forEach((r, i) => {
    if (r.status !== "fulfilled" || !Array.isArray(r.value)) return;
    const closes = r.value
      .filter((k) => typeof k?.t === "number" && k.t < today)
      .sort((a, b) => a.t - b.t)
      .map((k) => num(k.c) ?? Number.NaN)
      .filter((x) => Number.isFinite(x) && x > 0);
    const pct = dailyVolatilityPct(closes);
    if (pct !== null) out.set(coins[i]!, { pct, returns: closes.length - 1 });
  });
  return out;
}

export interface LiqRow {
  coin: string;
  side: "long" | "short";
  markPx: number | null;
  liquidationPx: number | null;
  distanceToLiquidationPct: number | null;
  notionalUsd: number | null;
  level: RiskLevel;
  partialLiquidation: boolean;
  volatility: { typicalDailyMovePct: number; sampleDays: number; distanceInDailyMoves: number; reachableWithin: Reach } | null;
}

export interface CrossRow {
  dex: string;
  maintenanceRatioPct: number | null;
  level: RiskLevel;
}

/** One to three sentences from fixed templates; every number is a field of the same answer. */
export function liqReading(address: string, rows: LiqRow[], cross: CrossRow[]): string {
  const r = LIQ_RULES;
  const who = shortAddr(address);
  if (rows.length === 0) return `${who} has no open perp positions, so nothing can be liquidated.`;
  const nearest = rows.find((x) => x.distanceToLiquidationPct !== null);
  const parts: string[] = [];
  if (!nearest) parts.push(`${who} has ${rows.length} open position(s) and none has a liquidation price at current equity, so price alone cannot liquidate them now.`);
  else {
    parts.push(
      `${who} has ${rows.length} open position(s); the closest to liquidation is ${nearest.coin} ${nearest.side}, ${nearest.distanceToLiquidationPct}% from its liquidation price of ${nearest.liquidationPx} at a mark of ${nearest.markPx}.`,
    );
    const v = nearest.volatility;
    if (v)
      parts.push(
        v.reachableWithin === "beyond a month"
          ? `That distance is ${v.distanceInDailyMoves} times its typical daily move of ${v.typicalDailyMovePct}% over the last ${v.sampleDays} days, more than a typical month's move, though crypto's fat tails make large jumps more common than that suggests.`
          : `That distance is ${v.distanceInDailyMoves} times its typical daily move of ${v.typicalDailyMovePct}% over the last ${v.sampleDays} days, so a move that large falls within a typical ${v.reachableWithin.slice(2)}'s range.`,
      );
    else if (nearest.partialLiquidation)
      parts.push(`At over $${r.partialLiquidationUsd.toLocaleString("en-US")} of notional, it would first be liquidated ${r.partialLiquidationSharePct}% at a time.`);
  }
  const stressed = [...cross].filter((c) => (c.maintenanceRatioPct ?? 0) >= r.watchRatioPct).sort((a, b) => (b.maintenanceRatioPct ?? 0) - (a.maintenanceRatioPct ?? 0))[0];
  if (stressed)
    parts.push(
      `On the ${stressed.dex} dex maintenance margin takes ${stressed.maintenanceRatioPct}% of cross account value; liquidation starts at ${r.liquidationRatioPct}% and the backstop liquidator takes over at ${r.backstopRatioPct}%.`,
    );
  else if (cross.length) parts.push(`Every cross account keeps maintenance margin under ${r.watchRatioPct}% of its value.`);
  return parts.slice(0, 3).join(" ");
}

async function run(inp: Input, ctx: SkillContext) {
  const perp = await loadPerpAccounts(ctx, inp.address);
  const positions = positionsOf(perp);
  const notes: string[] = [];
  if (perp.failedDexes.length) notes.push(`Builder dexes that did not answer, so not checked: ${perp.failedDexes.join(", ")}.`);

  const base = positions
    .map((p) => {
      const level = levelFor(p.distanceToLiquidationPct, inp.thresholdPct);
      const movePerUnit = p.liquidationPx !== null && p.markPx !== null ? Math.abs(p.markPx - p.liquidationPx) : null;
      return {
        coin: p.coin,
        dex: p.dex,
        side: p.side,
        size: p.size,
        markPx: p.markPx,
        liquidationPx: p.liquidationPx,
        distanceToLiquidationPct: p.distanceToLiquidationPct,
        adverseMove:
          p.liquidationPx === null
            ? null
            : {
                direction: p.side === "long" ? ("price falls" as const) : ("price rises" as const),
                pct: p.distanceToLiquidationPct,
                pricePerUnit: sig(movePerUnit),
                // The position's loss if price moved all the way to the liquidation price.
                lossAtLiquidationUsd: movePerUnit === null ? null : fixed(movePerUnit * p.size),
              },
        notionalUsd: p.notionalUsd,
        leverage: p.leverage,
        unrealizedPnlUsd: p.unrealizedPnlUsd,
        level,
        /** Above $100k of notional, Hyperliquid first sends 20% of the position to the book. */
        partialLiquidation: (p.notionalUsd ?? 0) > LIQ_RULES.partialLiquidationUsd,
      };
    })
    .sort((a, b) => (a.distanceToLiquidationPct ?? Infinity) - (b.distanceToLiquidationPct ?? Infinity));

  // Daily volatility for the positions nearest to liquidation (one candle read per coin, at most five).
  const volCoins = [...new Set(base.filter((r) => r.distanceToLiquidationPct !== null).map((r) => r.coin))].slice(0, LIQ_RULES.maxVolatilityCoins);
  const vol = volCoins.length ? await loadVolatility(ctx, volCoins).catch(() => new Map<string, { pct: number; returns: number }>()) : new Map<string, { pct: number; returns: number }>();
  const rows = base.map((r) => {
    const v = vol.get(r.coin);
    const dist = r.distanceToLiquidationPct;
    if (!v || dist === null || !(v.pct > 0)) return { ...r, volatility: null };
    const k = fixed(dist / v.pct, 1)!;
    return { ...r, volatility: { typicalDailyMovePct: fixed(v.pct, 2)!, sampleDays: v.returns, distanceInDailyMoves: k, reachableWithin: reachOf(dist / v.pct) } };
  });

  // Cross accounts are liquidated as a whole once account value falls to the maintenance margin.
  const crossAccounts = perp.accounts
    .map((a) => {
      const value = num(a.state.crossMarginSummary.accountValue);
      const maint = num(a.state.crossMaintenanceMarginUsed);
      const ratio = value !== null && value > 0 && maint !== null ? maint / value : null;
      return {
        dex: a.dex || "main",
        crossAccountValueUsd: fixed(value),
        maintenanceMarginUsd: fixed(maint),
        maintenanceRatioPct: ratio === null ? null : fixed(ratio * 100, 2),
        /** Cross account value above the maintenance margin: the loss the cross positions can take before liquidation. */
        liquidationBufferUsd: value === null || maint === null ? null : fixed(value - maint),
        level: (ratio === null ? "none" : ratio >= LIQ_RULES.dangerRatioPct / 100 ? "danger" : ratio >= LIQ_RULES.watchRatioPct / 100 ? "watch" : "none") as RiskLevel,
      };
    })
    .filter((a) => (a.maintenanceMarginUsd ?? 0) > 0);

  let overall: RiskLevel = "none";
  for (const r of rows) if (rank[r.level] > rank[overall]) overall = r.level;
  for (const a of crossAccounts) if (rank[a.level] > rank[overall]) overall = a.level;

  const nearest = rows.find((r) => r.distanceToLiquidationPct !== null);
  const noLiq = rows.filter((r) => r.liquidationPx === null).length;
  if (noLiq) notes.push(`${noLiq} position(s) have no liquidation price: the account holds enough margin that price alone cannot liquidate them at current equity.`);
  if (rows.length) notes.push("Cross-margin liquidation prices assume every other position's price stays put; correlated moves get there sooner.");
  if (volCoins.length)
    notes.push(
      `typicalDailyMovePct is the standard deviation of daily log returns over the last ${LIQ_RULES.volatilityDays} daily candles; reachableWithin compares the distance with one standard deviation scaled by the square root of time (1 day, 7 days, 30 days). It describes past volatility, not a forecast.`,
    );
  if (volCoins.length && vol.size < volCoins.length) notes.push("Daily candles could not be read for every position, so some have no volatility figure.");
  notes.push(`Liquidation starts when cross account value falls to the maintenance margin (ratio ${LIQ_RULES.liquidationRatioPct}%); below two thirds of it (ratio ${LIQ_RULES.backstopRatioPct}%) the backstop liquidator takes the positions and the remaining margin.`);

  let summary: string;
  if (rows.length === 0) summary = "No open perp positions, so nothing can be liquidated.";
  else if (!nearest) summary = `${rows.length} open position(s), none with a liquidation price.`;
  else
    summary = `${rows.length} open position(s). Closest to liquidation: ${nearest.coin} ${nearest.side}, ${nearest.distanceToLiquidationPct}% away (liquidation at ${nearest.liquidationPx}, mark ${nearest.markPx}). Overall: ${overall}.`;

  return {
    address: inp.address,
    thresholdPct: inp.thresholdPct,
    level: overall,
    summary,
    reading: liqReading(inp.address, rows, crossAccounts),
    positions: rows,
    counts: { danger: rows.filter((r) => r.level === "danger").length, watch: rows.filter((r) => r.level === "watch").length, total: rows.length },
    crossAccounts,
    thresholds: LIQ_RULES,
    asOf: iso(ctx.now()),
    basis: "rules" as const,
    notes,
  };
}

export const liqDistance: SkillDef<typeof input> = {
  id: "metron/liq-distance",
  agent: "metron",
  name: "Liquidation distance",
  summary: "How far each open perp of a HyperCore address can move before liquidation, ranked, set against the coin's own daily volatility, with a none/watch/danger level and a plain-English reading.",
  description:
    "Takes every open perp position of a HyperCore address, on the main dex and on builder dexes, and orders them from closest to liquidation to furthest. For each it gives the liquidation price, the percent and per-coin price move against the position that reaches it, the loss the position would carry at that price, whether it is large enough (over $100,000) to be liquidated 20% at a time, and a level: danger inside your threshold (10% by default), watch inside twice the threshold. For the five positions nearest to liquidation it reads 30 daily candles and sets the distance against the coin's typical daily move, saying whether a move that large is within a typical day, week or month (square-root-of-time scaling). Each cross account is also rated by the share of its value that maintenance margin already takes (watch from 50%, danger from 80%; liquidation at 100%, backstop at 150%), with the buffer left above it. The overall level is the worst of all of these, and a reading of one to three sentences states it with the answer's own numbers. Cross liquidation prices hold only if the other positions stay where they are; this is the current state, not a forecast. No language model is used.",
  priceUsd: "0.01",
  input,
  example: { address: "0x45d26f28196d226497130c4bac709d808fed4029", thresholdPct: 10 },
  timeoutMs: 20_000,
  run,
};

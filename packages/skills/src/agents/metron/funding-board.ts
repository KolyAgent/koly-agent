import { z } from "zod";
import type { SkillContext, SkillDef } from "../../types.ts";
import { annualizedFundingPct, fixed, HOURS_PER_YEAR, iso, loadPerpDex, loadPerpDexNames, loadSpot, num, pct, sig, USDC_TOKEN, type PerpDex } from "./shared.ts";

const input = z
  .object({
    side: z
      .enum(["positive", "negative", "both"])
      .default("both")
      .describe('"positive": highest funding, where longs pay shorts. "negative": most negative funding, where shorts pay longs. "both": largest absolute rate either way. Default "both".'),
    limit: z.number().int().min(1).max(50).default(10).describe("Number of markets to return, 1 to 50. Default 10."),
    minOpenInterestUsd: z
      .number()
      .min(0)
      .max(1e12)
      .default(1_000_000)
      .describe("Leave out markets with less open interest than this, in US dollars (coins times mark price). Default 1,000,000."),
    includeBuilderDexes: z
      .boolean()
      .default(false)
      .describe("Also scan the builder-deployed (HIP-3) perp dexes such as xyz and flx. Default false: main dex only."),
  })
  .strict();

type Input = z.output<typeof input>;

const HOUR = 3_600_000;

// Funding rules. Sources and reasoning in docs/research/metron-rules.md (section 2).
// Hyperliquid computes an 8-hour rate F = average premium + clamp(interest - premium, -0.05%, +0.05%) and pays 1/8 of
// it every hour; the interest part is 0.01% per 8 hours, so a market with no premium pays 0.00125% an hour (10.95% a
// year, simple). Funding is capped at 0.5% an hour.
export const FUNDING_RULES = {
  baselineHourly: 0.0000125,
  baselineAprPct: 10.95,
  capHourly: 0.005,
  /** Regime edges, annualized percent; they match Pheme's book lean so the two agents read funding the same way. */
  elevatedAprPct: 20,
  highAprPct: 50,
  extremeAprPct: 100,
  deepNegativeAprPct: -20,
  extremeNegativeAprPct: -100,
  /** Round-trip base-tier taker fees on a hedged pair: perp 0.045% x 2 plus spot 0.07% x 2. */
  hedgeRoundTripFeePct: 0.23,
  /** A current premium against the funding direction counts when it is at least this large (percent of oracle). */
  premiumAgainstPct: 0.05,
  /** Below this open interest a market's funding is set by few positions. */
  smallOpenInterestUsd: 5_000_000,
  referenceNotionalUsd: 10_000,
} as const;

export type FundingRegime = "extreme-negative" | "deep-negative" | "negative" | "baseline" | "near-baseline" | "elevated" | "high" | "extreme";

export function fundingRegime(hourly: number): FundingRegime {
  const r = FUNDING_RULES;
  if (Math.abs(hourly - r.baselineHourly) < 1e-9) return "baseline";
  const apr = hourly * HOURS_PER_YEAR * 100;
  if (apr <= r.extremeNegativeAprPct) return "extreme-negative";
  if (apr <= r.deepNegativeAprPct) return "deep-negative";
  if (apr < 0) return "negative";
  if (apr < r.elevatedAprPct) return "near-baseline";
  if (apr < r.highAprPct) return "elevated";
  if (apr < r.extremeAprPct) return "high";
  return "extreme";
}

/** Hours of funding at this rate that equal the round-trip taker fees of a perp leg and a spot hedge. */
export function breakEvenHours(hourly: number): number | null {
  if (hourly === 0) return null;
  return fixed(FUNDING_RULES.hedgeRoundTripFeePct / 100 / Math.abs(hourly), 1);
}

export function rowFlags(hourly: number, premium: number | null, oiUsd: number | null): string[] {
  const r = FUNDING_RULES;
  const flags: string[] = [];
  const regime = fundingRegime(hourly);
  if (regime === "extreme" || regime === "extreme-negative") flags.push("extreme_rate");
  if (Math.abs(hourly) >= r.capHourly - 1e-12) flags.push("at_cap");
  // The hourly rate averages the premium over the hour; a current premium on the other side of the interest rate
  // pulls the next prints toward it.
  const departure = hourly - r.baselineHourly;
  if (premium !== null && Math.abs(premium) * 100 >= r.premiumAgainstPct && Math.sign(premium) !== 0 && Math.sign(departure) !== 0 && Math.sign(premium) !== Math.sign(departure))
    flags.push("premium_against_rate");
  if (oiUsd !== null && oiUsd < r.smallOpenInterestUsd) flags.push("small_open_interest");
  return flags;
}

const REGIME_WORDS: Record<FundingRegime, string> = {
  "extreme-negative": "an extreme negative rate",
  "deep-negative": "a deeply negative rate",
  negative: "a mildly negative rate",
  baseline: "exactly the interest baseline",
  "near-baseline": "near the baseline",
  elevated: "an elevated rate",
  high: "a high rate",
  extreme: "an extreme rate",
};

const signedPct = (x: number | null) => (x === null ? "n/a" : `${x > 0 ? "+" : ""}${x}%`);
const dollars = (x: number) => `$${Math.abs(x).toFixed(2)}`;
const usdInt = (x: number) => `$${x.toLocaleString("en-US")}`;

export interface BoardReadingInput {
  marketsConsidered: number;
  minOpenInterestUsd: number;
  market: { positiveCount: number; negativeCount: number; medianAnnualizedPct: number | null; baselineAprPct: number; extremeCount: number; extremeAprPct: number };
  top:
    | { coin: string; annualizedPct: number | null; payer: string; regime: FundingRegime; longPaysPer10kUsdPerDay: number | null; carryBreakEvenHours: number | null; flags: string[] }
    | undefined;
  referenceNotionalUsd: number;
}

/** One to three sentences from fixed templates; every number is a field of the same answer. */
export function boardReading(x: BoardReadingInput): string {
  const m = x.market;
  const s1 =
    x.marketsConsidered === 0
      ? `No perp passes the ${usdInt(x.minOpenInterestUsd)} open-interest floor, so there is no funding to compare.`
      : `Across ${x.marketsConsidered} perps with at least ${usdInt(x.minOpenInterestUsd)} of open interest, the median rate is ${signedPct(m.medianAnnualizedPct)} a year against the ${m.baselineAprPct}% interest baseline; longs pay in ${m.positiveCount} and shorts pay in ${m.negativeCount}.`;
  if (!x.top) return s1;
  const t = x.top;
  const day = t.longPaysPer10kUsdPerDay;
  const cost =
    day === null || day === 0
      ? ""
      : `; held for a day at this rate, a ${usdInt(x.referenceNotionalUsd)} long would ${day > 0 ? "pay" : "receive"} ${dollars(day)}`;
  const s2 = `${t.coin} leads at ${signedPct(t.annualizedPct)} a year, ${REGIME_WORDS[t.regime]} (${t.payer})${cost}.`;
  let s3: string;
  if (t.regime === "extreme" || t.regime === "extreme-negative" || t.regime === "high" || t.regime === "deep-negative")
    s3 = `The yearly figure assumes the rate holds, which rates this far from the baseline rarely do${t.carryBreakEvenHours === null ? "" : `; base taker fees on a hedged round trip equal ${t.carryBreakEvenHours} hours of it`}${t.flags.includes("premium_against_rate") ? ", and the current premium already points the other way" : ""}.`;
  else s3 = `${m.extremeCount} market(s) are at ${m.extremeAprPct}% a year or more either way.`;
  return [s1, s2, s3].join(" ");
}

async function loadDexes(ctx: SkillContext, all: boolean): Promise<{ dexes: PerpDex[]; failed: string[]; collateralUsd: Map<number, number> }> {
  const main = await loadPerpDex(ctx);
  if (!all) return { dexes: [main], failed: [], collateralUsd: new Map([[USDC_TOKEN, 1]]) };
  const names = await loadPerpDexNames(ctx).catch(() => [] as string[]);
  const [others, spot] = await Promise.all([Promise.allSettled(names.map((n) => loadPerpDex(ctx, n))), loadSpot(ctx).catch(() => null)]);
  const dexes = [main];
  const failed: string[] = [];
  others.forEach((r, i) => (r.status === "fulfilled" ? dexes.push(r.value) : failed.push(names[i]!)));
  const collateralUsd = new Map<number, number>([[USDC_TOKEN, 1]]);
  for (const d of dexes) {
    const p = spot?.usdPrice.get(d.collateralToken);
    if (p !== undefined) collateralUsd.set(d.collateralToken, p);
  }
  return { dexes, failed, collateralUsd };
}

async function run(inp: Input, ctx: SkillContext) {
  const { dexes, failed, collateralUsd } = await loadDexes(ctx, inp.includeBuilderDexes);
  const rows = dexes
    .flatMap((d) => d.markets.map((m) => ({ m, collateral: d.collateralToken })))
    .filter((r) => !r.m.meta.isDelisted)
    .map(({ m, collateral }) => {
      const funding = num(m.ctx.funding);
      const mark = num(m.ctx.markPx);
      const oi = num(m.ctx.openInterest);
      const cUsd = collateralUsd.get(collateral) ?? null;
      const vlm = num(m.ctx.dayNtlVlm);
      return { m, funding, mark, oiUsd: oi !== null && mark !== null && cUsd !== null ? oi * mark * cUsd : null, volumeUsd: vlm !== null && cUsd !== null ? vlm * cUsd : null };
    })
    .filter((r): r is typeof r & { funding: number } => r.funding !== null);

  const liquid = rows.filter((r) => (r.oiUsd ?? 0) >= inp.minOpenInterestUsd);
  const picked =
    inp.side === "positive"
      ? liquid.filter((r) => r.funding > 0).sort((a, b) => b.funding - a.funding || (b.oiUsd ?? 0) - (a.oiUsd ?? 0))
      : inp.side === "negative"
        ? liquid.filter((r) => r.funding < 0).sort((a, b) => a.funding - b.funding || (b.oiUsd ?? 0) - (a.oiUsd ?? 0))
        : [...liquid].sort((a, b) => Math.abs(b.funding) - Math.abs(a.funding) || (b.oiUsd ?? 0) - (a.oiUsd ?? 0));

  const out = picked.slice(0, inp.limit).map((r, i) => {
    const premium = num(r.m.ctx.premium);
    return {
    rank: i + 1,
    coin: r.m.meta.name,
    dex: r.m.dex || "main",
    hourlyRatePct: pct(r.funding, 6),
    annualizedPct: annualizedFundingPct(r.funding),
    payer: r.funding > 0 ? "longs pay shorts" : r.funding < 0 ? "shorts pay longs" : "none",
    // What one hour of funding costs (positive) or pays (negative) a $10,000 long at the current rate.
    longPaysPer10kUsdPerHour: fixed(r.funding * 10_000, 4),
    markPx: sig(r.mark),
    premiumPct: pct(num(r.m.ctx.premium), 4),
    openInterestUsd: fixed(r.oiUsd, 0),
    volume24hUsd: fixed(r.volumeUsd, 0),
    maxLeverage: r.m.meta.maxLeverage,
    regime: fundingRegime(r.funding),
    vsBaselineAprPct: fixed((r.funding - FUNDING_RULES.baselineHourly) * HOURS_PER_YEAR * 100, 2),
    longPaysPer10kUsdPerDay: fixed(r.funding * 24 * FUNDING_RULES.referenceNotionalUsd, 2),
    carryBreakEvenHours: breakEvenHours(r.funding),
    flags: rowFlags(r.funding, premium, r.oiUsd),
  };
  });

  const sortedLiquid = liquid.map((r) => r.funding).sort((a, b) => a - b);
  const median = sortedLiquid.length ? sortedLiquid[Math.floor(sortedLiquid.length / 2)]! : null;
  const now = ctx.now();
  const nextFundingAt = iso(Math.floor(now / HOUR) * HOUR + HOUR);
  const notes = [
    inp.includeBuilderDexes
      ? `Main dex and ${dexes.length - 1} builder dex(es) scanned.`
      : "Main Hyperliquid perp dex only; set includeBuilderDexes to scan the builder-deployed (HIP-3) dexes too.",
    "The rate is the current hourly funding rate; funding is settled every hour. The annualized figure assumes the rate holds, which it rarely does.",
    `Hyperliquid's interest component alone is 0.00125% an hour (${FUNDING_RULES.baselineAprPct}% a year, simple; about 11.6% compounded), so a perp with no premium pays longs-to-shorts at that baseline. Funding is capped at 0.5% an hour. Compare across venues only after putting each on the same basis: hourly x 8,760, or an 8-hour rate x 1,095.`,
    `carryBreakEvenHours is how many hours of funding at the current rate equal ${FUNDING_RULES.hedgeRoundTripFeePct}% of notional, the base-tier taker fees for opening and closing a perp leg and a spot hedge; it ignores basis moves and borrowing.`,
  ];
  if (failed.length) notes.push(`Builder dexes that did not answer, so not scanned: ${failed.join(", ")}.`);
  const unpricedDexes = dexes.filter((d) => !collateralUsd.has(d.collateralToken)).map((d) => d.dex);
  if (unpricedDexes.length) notes.push(`No USD price for the collateral token of: ${unpricedDexes.join(", ")}; their markets have no USD open interest and fall under any floor above 0.`);
  if (out.length < inp.limit) notes.push(`Only ${out.length} market(s) matched the side and open-interest filters.`);

  const top = out[0];
  const extremeCount = liquid.filter((r) => {
    const g = fundingRegime(r.funding);
    return g === "extreme" || g === "extreme-negative";
  }).length;
  const marketStats = {
    positiveCount: liquid.filter((r) => r.funding > 0).length,
    negativeCount: liquid.filter((r) => r.funding < 0).length,
    medianAnnualizedPct: annualizedFundingPct(median),
    baselineAprPct: FUNDING_RULES.baselineAprPct,
    atBaselineCount: liquid.filter((r) => fundingRegime(r.funding) === "baseline").length,
    extremeCount,
    extremeAprPct: FUNDING_RULES.extremeAprPct,
  };
  const reading = boardReading({ marketsConsidered: liquid.length, minOpenInterestUsd: inp.minOpenInterestUsd, market: marketStats, top: out[0], referenceNotionalUsd: FUNDING_RULES.referenceNotionalUsd });

  const summary = top
    ? `${liquid.length} perps with at least $${inp.minOpenInterestUsd.toLocaleString("en-US")} open interest; ${inp.side === "negative" ? "most negative" : inp.side === "positive" ? "highest" : "largest"} funding: ${top.coin} at ${top.hourlyRatePct}% per hour (${top.annualizedPct}% a year, ${top.payer}).`
    : `No perp matched: ${liquid.length} market(s) pass the open-interest floor, none on the requested side.`;

  return {
    summary,
    side: inp.side,
    minOpenInterestUsd: inp.minOpenInterestUsd,
    includeBuilderDexes: inp.includeBuilderDexes,
    marketsConsidered: liquid.length,
    marketsTotal: rows.length,
    market: marketStats,
    reading,
    nextFundingAt,
    markets: out,
    asOf: iso(now),
    thresholds: FUNDING_RULES,
    basis: "rules" as const,
    notes,
  };
}

export const fundingBoard: SkillDef<typeof input> = {
  id: "metron/funding-board",
  agent: "metron",
  name: "Funding board",
  summary: "Hyperliquid perps ranked by current funding, with who pays, the yearly equivalent against the 10.95% baseline, a regime label, the fee break-even of a hedged carry, and a plain-English reading.",
  description:
    "Ranks Hyperliquid perps by their current hourly funding rate: the highest positive rates (longs pay shorts), the most negative (shorts pay longs), or the largest either way. Each row gives the hourly rate, its yearly equivalent and its distance from Hyperliquid's 10.95% interest baseline, what an hour and a day cost a $10,000 long, mark price, premium to the oracle, open interest and 24-hour volume in US dollars, and maximum leverage. Fixed rules add a regime (from extreme negative through baseline to extreme, with the same 20% and 50% edges Pheme uses), the hours of funding that equal base taker fees on a hedged round trip, and flags for extreme rates, rates at the 0.5%-an-hour cap, a current premium that points against the rate, and small open interest. The board gives the median rate and counts, and a reading of one to three sentences built from these numbers. Markets below an open-interest floor (default $1M) are left out, delisted markets always are. The main dex is scanned by default; builder-deployed (HIP-3) dexes can be added. It is a live snapshot: the yearly figure assumes the rate holds, which rates far from the baseline rarely do. No language model is used.",
  priceUsd: "0.005",
  input,
  example: { side: "both", limit: 10, minOpenInterestUsd: 1_000_000 },
  timeoutMs: 20_000,
  run,
};

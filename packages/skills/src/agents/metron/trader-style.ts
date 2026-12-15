import { z } from "zod";
import type { SkillContext, SkillDef } from "../../types.ts";
import { addressInput, iso, num, type FillRaw } from "./shared.ts";
import { DAY, HOUR, isPerpFill, momentumCoins, narrative, profile, RULES, type Extras } from "./trader-style-rules.ts";

export { profile } from "./trader-style-rules.ts";

const input = z
  .object({
    address: addressInput.describe("Hyperliquid account whose trading history to profile."),
    days: z.number().int().min(1).max(90).default(30).describe("Look-back window in days, 1 to 90. Default 30."),
  })
  .strict();

type Input = z.output<typeof input>;

const PAGE = 2000; // Hyperliquid's page size for userFillsByTime
export const MAX_PAGES = 5; // Hyperliquid keeps only the 10,000 most recent fills per address
export const FUNDING_PAGE = 500; // Hyperliquid's page size for userFunding
export const MAX_FUNDING_PAGES = 3;
export const MOMENTUM_COINS = 3;

/** Pages through userFillsByTime from the window start, oldest first, deduplicating by trade id. */
export async function fetchFills(ctx: SkillContext, user: string, startTime: number, endTime: number): Promise<{ fills: FillRaw[]; capped: boolean; pages: number }> {
  const seen = new Set<string>();
  const fills: FillRaw[] = [];
  let from = startTime;
  let pages = 0;
  for (; pages < MAX_PAGES; ) {
    if (ctx.signal.aborted) break;
    const page = await ctx.chains.hlInfo<FillRaw[]>({ type: "userFillsByTime", user, startTime: from, endTime, aggregateByTime: true });
    pages++;
    if (!Array.isArray(page) || page.length === 0) return { fills, capped: false, pages };
    let added = 0;
    let last = from;
    for (const f of page) {
      const key = `${f.tid}:${f.hash}:${f.oid}:${f.time}`;
      if (!seen.has(key)) {
        seen.add(key);
        fills.push(f);
        added++;
      }
      if (f.time > last) last = f.time;
    }
    if (page.length < PAGE || added === 0) return { fills, capped: false, pages };
    // Next page starts at the last timestamp seen (not after it), so fills sharing that millisecond are not lost.
    from = last === from ? last + 1 : last;
  }
  return { fills, capped: true, pages };
}

/** Total account value over time from the portfolio endpoint, at the resolution that covers the window. */
export async function loadAccountValue(ctx: SkillContext, user: string, days: number): Promise<[number, number][] | null> {
  const r = await ctx.chains.hlInfo<[string, { accountValueHistory: [number, string][] }][]>({ type: "portfolio", user });
  if (!Array.isArray(r)) return null;
  const period = days <= 7 ? "week" : days <= 30 ? "month" : "allTime";
  const hist = r.find((e) => Array.isArray(e) && e[0] === period)?.[1]?.accountValueHistory;
  if (!Array.isArray(hist)) return null;
  const out: [number, number][] = [];
  for (const [t, val] of hist) {
    const x = num(val);
    if (typeof t === "number" && x !== null) out.push([t, x]);
  }
  return out.length ? out.sort((a, b) => a[0] - b[0]) : null;
}

interface FundingRaw {
  time: number;
  delta: { type: string; coin: string; usdc: string };
}

/** Net funding over the window (positive: received), paged from the start, at most MAX_FUNDING_PAGES pages. */
export async function loadFunding(ctx: SkillContext, user: string, startTime: number, endTime: number): Promise<NonNullable<Extras["funding"]>> {
  const seen = new Set<string>();
  let net = 0;
  let from = startTime;
  for (let page = 0; page < MAX_FUNDING_PAGES; page++) {
    const rows = await ctx.chains.hlInfo<FundingRaw[]>({ type: "userFunding", user, startTime: from, endTime });
    if (!Array.isArray(rows) || rows.length === 0) return { netUsd: net, payments: seen.size, capped: false };
    let last = from;
    let added = 0;
    for (const row of rows) {
      if (row?.delta?.type !== "funding") continue;
      const key = `${row.time}:${row.delta.coin}`;
      if (seen.has(key)) continue;
      seen.add(key);
      added++;
      net += num(row.delta.usdc) ?? 0;
      if (row.time > last) last = row.time;
    }
    if (rows.length < FUNDING_PAGE || added === 0) return { netUsd: net, payments: seen.size, capped: false };
    from = last;
  }
  return { netUsd: net, payments: seen.size, capped: true };
}

/** Hourly closes for the coins this address opened most positions in, from a day before the window. */
export async function loadCandles(ctx: SkillContext, coins: string[], startTime: number, endTime: number): Promise<Map<string, { t: number; c: number }[]>> {
  const res = await Promise.allSettled(
    coins.map((coin) => ctx.chains.hlInfo<{ t: number; c: string }[]>({ type: "candleSnapshot", req: { coin, interval: "1h", startTime: startTime - 26 * HOUR, endTime } })),
  );
  const out = new Map<string, { t: number; c: number }[]>();
  res.forEach((r, i) => {
    if (r.status !== "fulfilled" || !Array.isArray(r.value)) return;
    const rows = r.value
      .map((k) => ({ t: k.t, c: num(k.c) ?? Number.NaN }))
      .filter((k) => typeof k.t === "number" && Number.isFinite(k.c) && k.c > 0)
      .sort((a, b) => a.t - b.t);
    if (rows.length) out.set(coins[i]!, rows);
  });
  return out;
}

async function run(inp: Input, ctx: SkillContext) {
  const endTime = ctx.now();
  const startTime = endTime - inp.days * DAY;
  const { fills, capped, pages } = await fetchFills(ctx, inp.address, startTime, endTime);
  const notes: string[] = [];

  if (fills.length === 0) {
    return {
      address: inp.address,
      days: inp.days,
      status: "no_trades" as const,
      summary: `No fills in the last ${inp.days} day(s), so there is nothing to measure.`,
      message: `No fills on Hyperliquid for this address in the last ${inp.days} day(s).`,
      asOf: iso(endTime),
      basis: "rules" as const,
      notes,
    };
  }

  // Three bounded side reads (1 portfolio, at most 3 funding pages, at most 3 candle series); each may fail alone.
  const coins = momentumCoins(fills, MOMENTUM_COINS);
  const [av, funding, candles] = await Promise.allSettled([
    loadAccountValue(ctx, inp.address, inp.days),
    loadFunding(ctx, inp.address, startTime, endTime),
    coins.length ? loadCandles(ctx, coins, startTime, endTime) : Promise.resolve(new Map<string, { t: number; c: number }[]>()),
  ]);
  const extras: Extras = {
    user: inp.address,
    accountValue: av.status === "fulfilled" ? av.value : null,
    funding: funding.status === "fulfilled" ? funding.value : null,
    candles: candles.status === "fulfilled" ? candles.value : null,
  };
  const p = profile(fills, startTime, endTime, extras);

  if (capped) notes.push(`Stopped after ${pages} pages (${fills.length} fills); Hyperliquid serves at most the 10,000 most recent fills, so older activity in the window is not counted.`);
  else if (fills.length >= PAGE && p.window.firstFill && Date.parse(p.window.firstFill) - startTime > DAY)
    notes.push("The earliest fill returned is well after the window start; Hyperliquid may have dropped older fills for this very active address.");
  notes.push(
    "Realized PnL is the sum of closedPnl on fills, without funding or unrealized PnL. A round trip is a perp position from flat to flat (or to a flip), and its result is closedPnl minus fees; positions already open when the window starts are not counted as round trips.",
  );
  if (fills.some((f) => !isPerpFill(f))) notes.push("Spot fills are included in volume and counts; spot closedPnl is reported by Hyperliquid in the quote token.");
  if (!extras.accountValue) notes.push("Account value history was unavailable, so leverage is not measured.");
  else
    notes.push("Leverage is gross perp notional in the coins traded in the window over total account value at the nearest earlier portfolio point; positions in other coins are missed, so it is a lower bound.");
  if (!extras.funding) notes.push("Funding payments could not be read.");
  else if (extras.funding.capped) notes.push(`Funding was read for the first ${extras.funding.payments} payments only, so the total is partial and is not used to set the style.`);
  if (p.momentum.entriesChecked > 0)
    notes.push(`Momentum is checked on ${coins.join(", ")} only: an entry counts as with the trend when it went the same way as the coin's previous 24 h move of at least ${RULES.momentumFlatPct}%.`);
  if (p.liquidations.counterpartyFills > 0)
    notes.push(`${p.liquidations.counterpartyFills} fill(s) took the other side of another account's liquidation; they are not counted as this account's liquidations.`);
  notes.push("Style, confidence, traits and narrative come from fixed rules over these numbers; no language model is used. They describe past fills and are not advice.");

  const top = p.topCoins
    .slice(0, 3)
    .map((c) => c.coin)
    .join(", ");
  const won =
    p.roundTrips.closed >= 3 && p.roundTrips.winRatePct !== null
      ? `, ${p.roundTrips.winRatePct}% of ${p.roundTrips.closed} round trips won`
      : p.pnl.winRatePct === null
        ? ""
        : `, ${p.pnl.winRatePct}% of closing fills won`;
  const summary = `${p.trades.fills} fills in ${inp.days} day(s): ${p.styleLabel} (${p.confidence} confidence), ${p.direction.bias}; realized $${p.pnl.realizedPnlUsd} minus $${p.pnl.feesUsd} fees = $${p.pnl.netAfterFeesUsd}${won}; mostly ${top}.`;

  const { style, styleLabel, confidence, styleReason, styleEvidence, traits, ...metrics } = p;
  return {
    address: inp.address,
    days: inp.days,
    status: "active" as const,
    summary,
    style,
    styleLabel,
    confidence,
    styleReason,
    styleEvidence,
    traits,
    narrative: narrative(p, inp.address, inp.days, capped),
    ...metrics,
    asOf: iso(endTime),
    basis: "rules" as const,
    notes,
  };
}

export const traderStyle: SkillDef<typeof input> = {
  id: "metron/trader-style",
  agent: "metron",
  name: "Trader style",
  summary: "Rule-based profile of how a HyperCore address trades: style with a confidence level, up to three traits with their numbers, PnL after fees, and a short factual narrative.",
  description:
    "Reads the fills of a HyperCore address over a window of 1 to 90 days, plus its funding, account value history and hourly prices of its three most traded coins, and measures how it trades. It rebuilds round trips (flat to flat) to give win rate, profit factor, payoff ratio, expectancy, losing streaks, holding time of winners and losers, averaging down, and position size after a loss vs after a win. It also measures maker share, two-sided quoting, TWAP use, repeated order sizes, hour-of-day spread, leverage against account value, liquidations, drawdown of realized PnL, fee drag and coin concentration. Fixed rules then name a primary style (market maker, TWAP execution, grid bot, accumulator, funding harvester, martingale-style averaging down, scalper, day, swing or position trader) with a confidence from the sample size and how clearly the thresholds are met, add up to three traits with their evidence, and write a narrative of at most 120 words from templates, so the same fills always give the same answer. No language model is used. Under 30 closed round trips the confidence is low. Hyperliquid keeps only the 10,000 most recent fills of an address, so a very active trader may be covered for less than the window, which the notes state. Unrealized PnL is not counted. It describes past trading and is not advice.",
  priceUsd: "0.03",
  input,
  example: { address: "0x45d26f28196d226497130c4bac709d808fed4029", days: 30 },
  timeoutMs: 45_000,
  run,
};

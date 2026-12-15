import { z } from "zod";
import { SkillError, type SkillContext, type SkillDef } from "../../types.ts";
import type { CitedSentence } from "./cite.ts";
import { coinMatcher } from "./coins.ts";
import { BASE_FUNDING_APR_PCT, loadAverageDailyVolume, loadPerps, signed, usd, type PerpMarket } from "./markets.ts";
import { narrateWhy, type RegimeKey } from "./narrate.ts";
import { errText, loadFeeds, matchHeadlines, type Headline, type SourceStatus } from "./news.ts";
import { SECTORS_AS_OF, sectorContext, type SectorContext } from "./sectors.ts";
import { collectSocial, publicPost, topByEngagement, type PublicPost, type SocialMood } from "./social.ts";

// Which Hyperliquid perps are moving or crowded right now, and what the news and Bluesky say about each.
//
// Scoring (documented here and returned with every answer):
//   Only perps that are listed (not delisted) and pass the liquidity floor: 24 h volume >= minVolumeUsd and open
//   interest >= minOpenInterestUsd. Each candidate gets three capped parts:
//     move     = min(|24 h change %| / 5, 4)               5% = 1 point, capped at 20%
//     volume   = min(max(24 h volume / 7-day avg - 1, 0), 4)  2x the usual day = 1 point, capped at 5x
//     funding  = min(|funding APR - 10.95| / 50, 3)          50 points of APR away from the 10.95% baseline = 1 point
//   score = move + volume + funding. The 7-day average comes from daily candles (the 7 complete UTC days before
//   today). Candles are fetched only for a shortlist: the 3 x limit best by move + funding + turnover proxy, where
//   the proxy is min(max(volume / open interest - 2, 0) / 2, 2). If a coin's candles cannot be read, the proxy
//   stands in for its volume part and the answer says so.
//
// The "why" text is written by fixed rules (narrate.ts): the price / volume / funding regime, the coin's sector
// (sectors.ts) against the other liquid perps of that sector and the other picks, and the strongest matched headline
// or post. No language model is used.

export const SCORING = {
  moveUnitPct: 5,
  moveCap: 4,
  volumeSpikeCap: 4,
  fundingUnitAprPct: 50,
  fundingCap: 3,
  fundingBaselineAprPct: BASE_FUNDING_APR_PCT,
  turnoverProxy: "min(max(volume/OI - 2, 0) / 2, 2), used only when daily candles are unavailable",
} as const;

const input = z
  .object({
    limit: z.number().int().min(1).max(10).default(5).describe("How many perps to return, 1-10. Default 5."),
    minVolumeUsd: z.number().min(100_000).max(1_000_000_000).default(2_000_000).describe("Liquidity floor: least 24 h notional volume in USD. Default 2,000,000."),
    minOpenInterestUsd: z.number().min(0).max(1_000_000_000).default(1_000_000).describe("Liquidity floor: least open interest in USD. Default 1,000,000."),
    newsHours: z.number().int().min(24).max(48).default(48).describe("Headlines from the last N hours, 24-48. Default 48. Posts always cover the last 24 hours."),
  })
  .strict();

export interface ScoreParts {
  move: number;
  volume: number;
  funding: number;
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

export function moveScore(changePct: number): number {
  return round(Math.min(Math.abs(changePct) / SCORING.moveUnitPct, SCORING.moveCap), 2);
}
export function volumeScore(volume: number, avgDaily: number | null, volumeToOi: number): { score: number; ratio: number | null; proxy: boolean } {
  if (avgDaily !== null && avgDaily > 0) {
    const ratio = volume / avgDaily;
    return { score: round(Math.min(Math.max(ratio - 1, 0), SCORING.volumeSpikeCap), 2), ratio: round(ratio, 2), proxy: false };
  }
  return { score: turnoverProxy(volumeToOi), ratio: null, proxy: true };
}
export function turnoverProxy(volumeToOi: number): number {
  return round(Math.min(Math.max(volumeToOi - 2, 0) / 2, 2), 2);
}
export function fundingScore(fundingAprPct: number): number {
  return round(Math.min(Math.abs(fundingAprPct - SCORING.fundingBaselineAprPct) / SCORING.fundingUnitAprPct, SCORING.fundingCap), 2);
}

export function passesFloor(p: PerpMarket, minVolumeUsd: number, minOpenInterestUsd: number): boolean {
  return p.volume24hUsd >= minVolumeUsd && p.openInterestUsd >= minOpenInterestUsd;
}

/** Shortlist for the candle lookups: best by move + funding + turnover proxy. */
export function shortlist(perps: PerpMarket[], size: number): PerpMarket[] {
  return [...perps]
    .map((p) => ({ p, s: moveScore(p.change24hPct) + fundingScore(p.fundingAprPct) + turnoverProxy(p.volumeToOi) }))
    .sort((a, b) => b.s - a.s || b.p.volume24hUsd - a.p.volume24hUsd)
    .slice(0, size)
    .map((x) => x.p);
}

/** Plain-language reasons behind a score, from the numbers only. */
export function reasonsFor(p: PerpMarket, avgDaily: number | null, ratio: number | null): string[] {
  const out: string[] = [];
  if (Math.abs(p.change24hPct) >= 2.5) out.push(`${p.change24hPct > 0 ? "up" : "down"} ${Math.abs(p.change24hPct).toFixed(2)}% in 24 h`);
  if (ratio !== null && avgDaily !== null && ratio >= 1.5) out.push(`24 h volume ${usd(p.volume24hUsd)} is ${ratio.toFixed(1)}x its 7-day daily average of ${usd(avgDaily)}`);
  if (ratio === null && p.volumeToOi >= 3) out.push(`24 h volume is ${p.volumeToOi.toFixed(1)}x open interest (heavy turnover)`);
  const dev = p.fundingAprPct - BASE_FUNDING_APR_PCT;
  if (Math.abs(dev) >= 25) out.push(`funding ${signed(p.fundingAprPct, 1)}% a year (${p.fundingAprPct > 0 ? "longs pay shorts" : "shorts pay longs"}; baseline ${BASE_FUNDING_APR_PCT.toFixed(2)}%)`);
  if (Math.abs(p.premiumPct) >= 0.25) out.push(`perp trades ${Math.abs(p.premiumPct).toFixed(2)}% ${p.premiumPct > 0 ? "above" : "below"} the oracle price`);
  if (out.length === 0) out.push("no single strong signal; ranked on the combined score");
  return out;
}

export interface RadarPick {
  rank: number;
  coin: string;
  score: number;
  scoreParts: ScoreParts;
  reasons: string[];
  market: {
    markPx: number;
    change24hPct: number;
    volume24hUsd: number;
    avgDailyVolume7dUsd: number | null;
    volumeVsAverage: number | null;
    openInterestUsd: number;
    volumeToOi: number;
    fundingHourlyPct: number;
    fundingAprPct: number;
    premiumPct: number;
  };
  headlines: (Headline & { index: number })[];
  /** Matching headlines in the window, before the per-coin cap. */
  headlineMatches: number;
  social: { mood: SocialMood | null; topPosts: (PublicPost & { index: number })[] };
  /** Sector and ecosystem from the static table (sectors.ts); focus is the group the text talks about, with how many
   *  picks share it and the median 24 h change of its other perps that passed the liquidity floor. */
  sector: SectorContext;
  /** A few rule-written sentences on what the numbers, the sector and the coverage say. Always filled.
   *  cites: headlines[].index and social.topPosts[].index used, market: true when the market numbers are used. */
  why: { text: string; cites: { news: number[]; posts: number[]; market: boolean }; sentences: CitedSentence[]; regime: RegimeKey };
}

export interface RadarResult {
  generatedAt: string;
  scanned: { livePerps: number; passedFloor: number; shortlisted: number };
  scoring: typeof SCORING & { floor: { minVolumeUsd: number; minOpenInterestUsd: number } };
  picks: RadarPick[];
  sources: SourceStatus[];
  basis: "rules";
  notes: string[];
}

const HEADLINES_PER_COIN = 5;
const POSTS_PER_COIN = 6;
const POST_HOURS = 24;

export async function runRadar(args: z.output<typeof input>, ctx: SkillContext): Promise<RadarResult> {
  const notes: string[] = [];
  const sources: SourceStatus[] = [];
  // Feeds load while Hyperliquid answers; the market is the anchor, so its failure ends the call.
  const feedsP = loadFeeds(ctx);
  let perps: PerpMarket[];
  try {
    perps = await loadPerps(ctx);
    sources.push({ name: "Hyperliquid perps (metaAndAssetCtxs)", ok: true, detail: `${perps.length} live perps` });
  } catch (e) {
    await feedsP.catch(() => {});
    if (e instanceof SkillError) throw e;
    throw new SkillError("upstream_unavailable", `Hyperliquid market data could not be read: ${errText(e)}`);
  }

  const liquid = perps.filter((p) => passesFloor(p, args.minVolumeUsd, args.minOpenInterestUsd));
  const short = shortlist(liquid, Math.min(args.limit * 3, 15));
  const avg = await Promise.allSettled(short.map((p) => loadAverageDailyVolume(p.coin, ctx)));
  const candleFails = avg.filter((r) => r.status === "rejected").length;
  const noHistory = avg.filter((r) => r.status === "fulfilled" && r.value === null).length;
  sources.push({
    name: "Hyperliquid daily candles (candleSnapshot)",
    ok: short.length === 0 || candleFails < short.length,
    detail: `${short.length - candleFails} of ${short.length} shortlisted coins read${noHistory > 0 ? `; ${noHistory} with under 3 days of history` : ""}`,
  });

  const scored = short.map((p, i) => {
    const r = avg[i]!;
    const avgDaily = r.status === "fulfilled" ? r.value : null;
    const vol = volumeScore(p.volume24hUsd, avgDaily, p.volumeToOi);
    const parts: ScoreParts = { move: moveScore(p.change24hPct), volume: vol.score, funding: fundingScore(p.fundingAprPct) };
    return { p, avgDaily, vol, parts, score: round(parts.move + parts.volume + parts.funding, 2) };
  });
  scored.sort((a, b) => b.score - a.score || b.p.volume24hUsd - a.p.volume24hUsd);
  const top = scored.slice(0, args.limit);
  const proxied = top.filter((t) => t.vol.proxy).map((t) => t.p.coin);
  if (proxied.length > 0) notes.push(`No usable daily candles for ${proxied.join(", ")}: their volume part uses the turnover proxy (volume / open interest).`);

  // Headlines and posts for the picks.
  const feeds = await feedsP;
  sources.push(...feeds.sources);
  if (feeds.feeds.length === 0) notes.push("No news feed could be read: headlines are missing.");
  const social = await Promise.all(top.map((t) => collectSocial(coinMatcher(t.p.coin), { hours: POST_HOURS, limit: 100, useX: false }, ctx)));
  const bskyOk = social.filter((s) => s.available).length;
  const firstError = social.find((s) => !s.available)?.sources[0]?.detail;
  sources.push({ name: "Bluesky", ok: top.length === 0 || bskyOk > 0, detail: `searched for ${top.length} coins, ${top.length - bskyOk} failed${firstError ? ` (${firstError})` : ""}` });
  if (top.length > 0 && bskyOk < top.length) notes.push(`Bluesky could not be searched for ${top.length - bskyOk} of the coins: their social fields are null.`);

  const sectors = sectorContext(top.map((t) => t.p.coin), liquid);
  let nIdx = 0;
  let pIdx = 0;
  const picks: RadarPick[] = top.map((t, i) => {
    const matched = matchHeadlines(feeds, coinMatcher(t.p.coin), { sinceHours: args.newsHours, limit: HEADLINES_PER_COIN, nowMs: ctx.now() });
    const s = social[i]!;
    const pick: Omit<RadarPick, "why"> = {
      rank: i + 1,
      coin: t.p.coin,
      score: t.score,
      scoreParts: t.parts,
      reasons: reasonsFor(t.p, t.avgDaily, t.vol.ratio),
      market: {
        markPx: t.p.markPx,
        change24hPct: t.p.change24hPct,
        volume24hUsd: t.p.volume24hUsd,
        avgDailyVolume7dUsd: t.avgDaily,
        volumeVsAverage: t.vol.ratio,
        openInterestUsd: t.p.openInterestUsd,
        volumeToOi: t.p.volumeToOi,
        fundingHourlyPct: t.p.fundingHourlyPct,
        fundingAprPct: t.p.fundingAprPct,
        premiumPct: t.p.premiumPct,
      },
      headlines: matched.items.map((h) => ({ index: nIdx++, ...h })),
      headlineMatches: matched.total,
      social: { mood: s.available ? s.mood : null, topPosts: s.available ? topByEngagement(s.posts, POSTS_PER_COIN).map((p) => ({ index: pIdx++, ...publicPost(p) })) : [] },
      sector: sectors[i]!,
    };
    const w = narrateWhy({
      market: { coin: pick.coin, ...pick.market },
      headlines: pick.headlines,
      headlineMatches: pick.headlineMatches,
      newsHours: args.newsHours,
      postHours: POST_HOURS,
      social: pick.social,
      sector: pick.sector.focus ? { ...pick.sector.focus, picks: top.length } : null,
    });
    return { ...pick, why: { text: w.text, cites: w.cites, sentences: w.sentences, regime: w.regime } };
  });

  notes.push(`"why" is written from fixed rules, not a model: the 24 h move, volume against the 7-day average, funding against the ${BASE_FUNDING_APR_PCT.toFixed(2)}% baseline and the premium give a regime reading; the sector comes from a static table (as of ${SECTORS_AS_OF}); the most relevant headline is quoted by newsroom; without one, the Bluesky crowd is summed up, quoting an engaged post that matches its tone and does not look automated. Cites point to headlines[].index, social.topPosts[].index and the market numbers.`);
  notes.push("Hyperliquid's snapshot has no open-interest history, so the positioning reading rests on funding and premium, not on a change in open interest.");
  if (liquid.length === 0) notes.push("No perp passed the liquidity floor.");
  notes.push("Scores rank activity, not direction or quality. Headlines and posts are reported, not verified.");

  return {
    generatedAt: new Date(ctx.now()).toISOString(),
    scanned: { livePerps: perps.length, passedFloor: liquid.length, shortlisted: short.length },
    scoring: { ...SCORING, floor: { minVolumeUsd: args.minVolumeUsd, minOpenInterestUsd: args.minOpenInterestUsd } },
    picks,
    sources,
    basis: "rules",
    notes,
  };
}

export const narrativeRadar: SkillDef<typeof input, RadarResult> = {
  id: "pheme/narrative-radar",
  agent: "pheme",
  name: "Narrative radar",
  summary: "The Hyperliquid perps moving or crowded right now, with the headlines and Bluesky talk about each and a rule-written reading of why.",
  description:
    "Scans every listed Hyperliquid perp (metaAndAssetCtxs), drops those under a liquidity floor (24 h volume and open interest), and ranks the rest by a fixed score: 24 h price move (5% = 1 point, cap 4), 24 h volume against the 7-day daily average from candles (2x = 1 point, cap 4) and funding distance from the 10.95% a year baseline (50 points of APR = 1 point, cap 3). For each pick it returns the numbers, plain reasons, headlines from six crypto newsrooms that name the coin (whole-word ticker, cashtag or project name, last 24-48 h, with links) and the Bluesky post count and rules-based mood for the last 24 hours, each author counted once. Each pick also gets a short \"why\" written from fixed rules, not a model: a reading of the price, volume, funding and premium regime (for example rising price with longs paying heavily reads as a crowded long), the coin's sector from a static table compared with the other liquid perps of that sector and with the other picks, and the most relevant headline or post, quoted with its source. Every sentence cites the numbers, headlines or posts it uses. Limits: main Hyperliquid dex only (no HIP-3 markets); the score ranks activity, not direction; news and posts are reported, not verified.",
  priceUsd: "0.02",
  input,
  example: { limit: 5, minVolumeUsd: 2_000_000, minOpenInterestUsd: 1_000_000, newsHours: 48 },
  timeoutMs: 45_000,
  run: (args, ctx) => runRadar(args, ctx),
};

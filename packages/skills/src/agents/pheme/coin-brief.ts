import { z } from "zod";
import { SkillError, type SkillContext, type SkillDef } from "../../types.ts";
import type { CitedSentence } from "./cite.ts";
import type { CrowdBookLabel, CrowdStance } from "./crowd-vs-book.ts";
import { coinInput, coinMatcher } from "./coins.ts";
import { BASE_FUNDING_APR_PCT, findPerp, findSpot, loadAverageDailyVolume, loadPerps, loadSpot, type PerpMarket, type SpotMarket } from "./markets.ts";
import { NARRATION, narrateBrief, type RegimeKey } from "./narrate.ts";
import { errText, loadFeeds, matchHeadlines, type Headline, type SourceStatus } from "./news.ts";
import { PEER_FLOOR, SECTORS_AS_OF, sectorContext, type SectorContext } from "./sectors.ts";
import { collectSocial, publicPost, topByEngagement, type PublicPost, type SocialMood } from "./social.ts";

// One Hyperliquid coin in one call: live perp and spot numbers, the headlines that name it, the social mood and a
// brief of at most 150 words. The facts come from Hyperliquid, the feeds and the social sources; the brief is written
// from them by fixed rules (narrate.ts), never by a model, and every sentence cites what it rests on.

export { coinInput };

const input = z
  .object({
    coin: coinInput,
    newsHours: z.number().int().min(6).max(168).default(48).describe("Headlines from the last N hours, 6-168. Default 48."),
    socialHours: z.number().int().min(6).max(72).default(24).describe("Posts from the last N hours, 6-72. Default 24."),
  })
  .strict();

export interface PerpView {
  coin: string;
  markPx: number;
  oraclePx: number;
  change24hPct: number;
  volume24hUsd: number;
  openInterestUsd: number;
  fundingHourlyPct: number;
  fundingAprPct: number;
  fundingBaselineAprPct: number;
  premiumPct: number;
  maxLeverage: number;
  /** Mean daily notional volume of the 7 complete UTC days before today (daily candles); null when unavailable. */
  avgDailyVolume7dUsd: number | null;
  /** 24 h volume divided by that average. */
  volumeVsAverage: number | null;
}

export interface SpotView {
  pair: string;
  name: string;
  markPx: number;
  change24hPct: number;
  volume24hUsd: number;
  circulatingSupply: number | null;
  /** Hyperliquid-reported circulating supply x spot price; null where that supply is not coins in circulation
   *  (Unit bridge tokens, placeholder supplies) or the pair barely traded. See marketCapNote. */
  marketCapUsd: number | null;
  marketCapBasis: "hyperliquid-circulating-supply" | null;
  marketCapNote: string | null;
}

export interface CoinBriefResult {
  coin: string;
  matchedOn: string[];
  market: { perp: PerpView | null; spot: SpotView | null };
  headlines: (Headline & { index: number })[];
  headlineMatches: number;
  social: { mood: SocialMood | null; topPosts: (PublicPost & { index: number })[] };
  /** Sector and ecosystem from the static table (sectors.ts), with the other liquid perps of the group. */
  sector: SectorContext;
  /** At most 150 words in five parts: market, positioning, news, crowd, one watch line. Written by fixed rules.
   *  Each sentence cites headlines[].index, social.topPosts[].index and/or the market numbers (market: true). */
  brief: { text: string; sentences: CitedSentence[]; regime: RegimeKey | null; crowd: CrowdStance; crowdVsBook: CrowdBookLabel | null };
  sources: SourceStatus[];
  basis: "rules";
  notes: string[];
}

const perpView = (p: PerpMarket, avgDaily: number | null): PerpView => ({
  coin: p.coin,
  markPx: p.markPx,
  oraclePx: p.oraclePx,
  change24hPct: p.change24hPct,
  volume24hUsd: p.volume24hUsd,
  openInterestUsd: p.openInterestUsd,
  fundingHourlyPct: p.fundingHourlyPct,
  fundingAprPct: p.fundingAprPct,
  fundingBaselineAprPct: Math.round(BASE_FUNDING_APR_PCT * 100) / 100,
  premiumPct: p.premiumPct,
  maxLeverage: p.maxLeverage,
  avgDailyVolume7dUsd: avgDaily,
  volumeVsAverage: avgDaily !== null && avgDaily > 0 ? Math.round((p.volume24hUsd / avgDaily) * 100) / 100 : null,
});

const spotView = (s: SpotMarket): SpotView => ({
  pair: s.pair,
  name: `${s.base}/${s.quote}`,
  markPx: s.markPx,
  change24hPct: s.change24hPct,
  volume24hUsd: s.volume24hUsd,
  circulatingSupply: s.circulatingSupply,
  marketCapUsd: s.marketCapUsd,
  marketCapBasis: s.marketCapBasis,
  marketCapNote: s.marketCapNote,
});

export async function runCoinBrief(args: z.output<typeof input>, ctx: SkillContext): Promise<CoinBriefResult> {
  const feedsP = loadFeeds(ctx);
  const [perpsR, spotR] = await Promise.allSettled([loadPerps(ctx), loadSpot(ctx)]);
  const sources: SourceStatus[] = [
    perpsR.status === "fulfilled" ? { name: "Hyperliquid perps (metaAndAssetCtxs)", ok: true } : { name: "Hyperliquid perps (metaAndAssetCtxs)", ok: false, detail: errText(perpsR.reason) },
    spotR.status === "fulfilled" ? { name: "Hyperliquid spot (spotMetaAndAssetCtxs)", ok: true } : { name: "Hyperliquid spot (spotMetaAndAssetCtxs)", ok: false, detail: errText(spotR.reason) },
  ];
  const perp = perpsR.status === "fulfilled" ? findPerp(perpsR.value, args.coin) : null;
  const spot = spotR.status === "fulfilled" ? findSpot(spotR.value, args.coin) : null;
  if (!perp && !spot) {
    await feedsP.catch(() => {});
    if (perpsR.status === "rejected" && spotR.status === "rejected") throw new SkillError("upstream_unavailable", "Hyperliquid market data could not be read right now.");
    if (perpsR.status === "rejected" || spotR.status === "rejected") throw new SkillError("upstream_unavailable", `${args.coin} was not found in the Hyperliquid data that could be read, and part of it is unavailable right now.`);
    throw new SkillError("not_found", `${args.coin.replace(/^\$/, "")} is not a listed Hyperliquid perp or spot token (main dex).`);
  }

  const coin = perp?.coin ?? args.coin.replace(/^\$/, "").toUpperCase();
  const fullName = spot?.baseFullName && !/^Unit\s/i.test(spot.baseFullName) ? spot.baseFullName : null;
  const matcher = coinMatcher(coin, [fullName]);
  const [feeds, social, avgR] = await Promise.all([
    feedsP,
    collectSocial(matcher, { hours: args.socialHours, limit: 100, useX: true }, ctx),
    perp ? loadAverageDailyVolume(perp.coin, ctx).then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })) : Promise.resolve(null),
  ]);
  sources.push(...feeds.sources, ...social.sources);
  if (avgR) sources.push(avgR.ok ? { name: "Hyperliquid daily candles (candleSnapshot)", ok: true, detail: avgR.v === null ? "under 3 days of history" : "7-day average read" } : { name: "Hyperliquid daily candles (candleSnapshot)", ok: false, detail: errText(avgR.e) });
  const avgDaily = avgR?.ok ? avgR.v : null;

  const matched = matchHeadlines(feeds, matcher, { sinceHours: args.newsHours, limit: 10, nowMs: ctx.now() });
  const notes: string[] = [];
  if (!perp) notes.push(`${coin} has no Hyperliquid perp; spot numbers only.`);
  if (!spot) notes.push(`${coin} has no Hyperliquid spot pair${spotR.status === "rejected" ? " that could be read right now" : ""}; perp numbers only.`);
  if (perpsR.status === "rejected") notes.push("Hyperliquid perp data could not be read.");
  if (spot?.marketCapNote) notes.push(spot.marketCapNote);
  else if (spot?.marketCapUsd) notes.push("The spot market cap is Hyperliquid's own circulating supply for the token times the spot price; it can differ from aggregator figures that count supply on other chains.");
  if (feeds.feeds.length === 0) notes.push("No news feed could be read: headlines are missing.");
  if (!social.available) notes.push("No social source could be read: mood is null.");

  const perpV = perp ? perpView(perp, avgDaily) : null;
  const spotV = spot ? spotView(spot) : null;
  const headlines = matched.items.map((h, index) => ({ index, ...h }));
  const mood = social.available ? social.mood : null;
  const topPosts = topByEngagement(social.posts, 8).map((p, index) => ({ index, ...publicPost(p) }));
  const universe = perpsR.status === "fulfilled" ? perpsR.value.filter((p) => p.volume24hUsd >= PEER_FLOOR.minVolumeUsd && p.openInterestUsd >= PEER_FLOOR.minOpenInterestUsd) : [];
  const sector = sectorContext([coin], universe)[0]!;
  const socialNames = social.sources.filter((s) => s.ok).map((s) => (s.name.startsWith("X") ? "X" : s.name));
  const written = narrateBrief({
    coin,
    perp: perpV,
    spot: spotV ? { name: spotV.name, markPx: spotV.markPx, change24hPct: spotV.change24hPct, volume24hUsd: spotV.volume24hUsd, marketCapUsd: spotV.marketCapUsd } : null,
    headlines,
    headlineMatches: matched.total,
    newsHours: args.newsHours,
    socialHours: args.socialHours,
    social: { mood, topPosts, sources: socialNames },
    sector: sector.focus ? { ...sector.focus, picks: 1 } : null,
  });

  notes.push(`The brief is written from fixed rules, not a model, in at most ${NARRATION.maxBriefWords} words: market, positioning (funding against the ${BASE_FUNDING_APR_PCT.toFixed(2)}% baseline, premium, open interest), the most relevant headlines quoted by source, the crowd against the book, and one line on what would change the reading. Sector from a static table as of ${SECTORS_AS_OF}. It is a reading of positioning, not advice.`);
  notes.push("Headlines and posts are reported, not verified. Mood is rules-based tone, not a forecast.");
  return {
    coin,
    matchedOn: matcher.spellings,
    market: { perp: perpV, spot: spotV },
    headlines,
    headlineMatches: matched.total,
    social: { mood, topPosts },
    sector,
    brief: { text: written.text, sentences: written.sentences, regime: written.regime, crowd: written.crowd, crowdVsBook: written.crowdVsBook },
    sources,
    basis: "rules",
    notes,
  };
}

export const coinBrief: SkillDef<typeof input, CoinBriefResult> = {
  id: "pheme/coin-brief",
  agent: "pheme",
  name: "Coin brief",
  summary: "One Hyperliquid coin: live perp and spot numbers, recent headlines, social mood and a short cited brief written from fixed rules.",
  description:
    "For one coin listed on Hyperliquid, returns the live perp numbers (mark price, 24 h change, volume, open interest, hourly and annualized funding against the 10.95% baseline, premium to the oracle) and the main spot pair (price, change, volume, and a market cap from Hyperliquid's circulating supply, withheld with a note for Unit bridge tokens such as UBTC, whose reported supply is the bridge's pre-minted allocation, for placeholder supplies and for pairs that barely traded), the headlines from six crypto newsrooms that name the coin by cashtag, capitalised ticker or project name, and the rules-based mood of recent Bluesky posts (and X posts when an xAI key is configured), each author counted once. Adds a brief of at most 150 words written from fixed rules, not a model: what the market is doing (move, volume against its 7-day average), what positioning says (funding, premium, open interest and the regime they form), the most relevant one or two headlines quoted by newsroom, what the crowd says and whether it diverges from the book, and one line on what would change the reading. Every sentence cites the numbers, headlines or posts it uses. Not advice. Limits: main Hyperliquid dex only; headlines and posts are reported, not verified.",
  priceUsd: "0.03",
  input,
  example: { coin: "HYPE", newsHours: 48, socialHours: 24 },
  timeoutMs: 50_000,
  run: (args, ctx) => runCoinBrief(args, ctx),
};

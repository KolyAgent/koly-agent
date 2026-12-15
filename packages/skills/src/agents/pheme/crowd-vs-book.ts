import { z } from "zod";
import { SkillError, type SkillContext, type SkillDef } from "../../types.ts";
import { coinInput, coinMatcher } from "./coins.ts";
import { BASE_FUNDING_APR_PCT, findPerp, findSpot, loadPerps, loadSpot, signed, usd, type PerpMarket } from "./markets.ts";
import { errText, type SourceStatus } from "./news.ts";
import { collectSocial, publicPost, topByEngagement, type PublicPost, type SocialMood } from "./social.ts";

// What the crowd says about a coin against how the Hyperliquid perp book is positioned. Rules only, no model.
//
// Crowd (public posts, each author weighted once, rules-based tone from mood.ts):
//   thin       fewer than MIN_AUTHORS distinct authors (or no social source could be read)
//   bullish    author-weighted mood score >= +0.15
//   bearish    author-weighted mood score <= -0.15
//   neutral    in between
// Book (Hyperliquid perp; funding is hourly, annualized x 8760; with no premium it sits at the 10.95% baseline):
//   long       funding >= +20% a year (longs pay well above the baseline)
//   short      funding <= 0% a year (shorts pay)
//   balanced   in between; then a premium of at least 0.25% to the oracle decides the lean (above: long, below: short)
//   strong     funding >= +50% or <= -20% a year; or a lean with open interest >= 3x the day's volume and >= $5M
//              (positions held rather than traded) AND the premium agreeing with the lean by >= 0.10%. Open interest
//              alone does not count: some large perps (HYPE) always carry several days of volume in open interest.
// Label:
//   bullish + long  -> crowded-long when strong, else aligned     bearish + short -> crowded-short when strong, else aligned
//   bullish + short -> crowd-bullish-book-short                   bearish + long  -> crowd-bearish-book-long
//   bullish/bearish + balanced -> crowd-bullish-book-flat / crowd-bearish-book-flat
//   neutral or thin + long/short -> book-long-crowd-quiet / book-short-crowd-quiet
//   neutral or thin + balanced -> no-signal

export const THRESHOLDS = {
  minAuthors: 5,
  crowdBullishScore: 0.15,
  crowdBearishScore: -0.15,
  fundingBaselineAprPct: Math.round(BASE_FUNDING_APR_PCT * 100) / 100,
  bookLongAprPct: 20,
  bookShortAprPct: 0,
  strongLongAprPct: 50,
  strongShortAprPct: -20,
  premiumLeanPct: 0.25,
  heldOiToVolume: 3,
  heldMinOiUsd: 5_000_000,
  heldPremiumPct: 0.1,
} as const;

export type CrowdStance = "bullish" | "bearish" | "neutral" | "thin";
export type BookLean = "long" | "short" | "balanced";
export type CrowdBookLabel =
  | "aligned"
  | "crowded-long"
  | "crowded-short"
  | "crowd-bullish-book-short"
  | "crowd-bearish-book-long"
  | "crowd-bullish-book-flat"
  | "crowd-bearish-book-flat"
  | "book-long-crowd-quiet"
  | "book-short-crowd-quiet"
  | "no-signal";

export function crowdStance(mood: SocialMood | null): CrowdStance {
  if (!mood || mood.authors < THRESHOLDS.minAuthors) return "thin";
  if (mood.score >= THRESHOLDS.crowdBullishScore) return "bullish";
  if (mood.score <= THRESHOLDS.crowdBearishScore) return "bearish";
  return "neutral";
}

export interface BookRead {
  lean: BookLean;
  strong: boolean;
  /** What set the lean and the strength, in words. */
  drivers: string[];
}

export function readBook(p: Pick<PerpMarket, "fundingAprPct" | "premiumPct" | "openInterestUsd" | "volume24hUsd">): BookRead {
  const t = THRESHOLDS;
  const drivers: string[] = [];
  let lean: BookLean = "balanced";
  if (p.fundingAprPct >= t.bookLongAprPct) {
    lean = "long";
    drivers.push(`funding ${signed(p.fundingAprPct, 1)}% a year is at or above ${t.bookLongAprPct}%: longs pay`);
  } else if (p.fundingAprPct <= t.bookShortAprPct) {
    lean = "short";
    drivers.push(`funding ${signed(p.fundingAprPct, 1)}% a year is at or below ${t.bookShortAprPct}%: shorts pay`);
  } else {
    drivers.push(`funding ${signed(p.fundingAprPct, 1)}% a year is between ${t.bookShortAprPct}% and ${t.bookLongAprPct}% (baseline ${t.fundingBaselineAprPct}%)`);
    if (p.premiumPct >= t.premiumLeanPct) {
      lean = "long";
      drivers.push(`the perp trades ${p.premiumPct.toFixed(2)}% above the oracle`);
    } else if (p.premiumPct <= -t.premiumLeanPct) {
      lean = "short";
      drivers.push(`the perp trades ${Math.abs(p.premiumPct).toFixed(2)}% below the oracle`);
    }
  }
  let strong = false;
  if (lean === "long" && p.fundingAprPct >= t.strongLongAprPct) {
    strong = true;
    drivers.push(`funding is at or above ${t.strongLongAprPct}% a year`);
  } else if (lean === "short" && p.fundingAprPct <= t.strongShortAprPct) {
    strong = true;
    drivers.push(`funding is at or below ${t.strongShortAprPct}% a year`);
  }
  const oiToVol = p.volume24hUsd > 0 ? p.openInterestUsd / p.volume24hUsd : Infinity;
  const held = oiToVol >= t.heldOiToVolume && p.openInterestUsd >= t.heldMinOiUsd;
  const premiumAgrees = (lean === "long" && p.premiumPct >= t.heldPremiumPct) || (lean === "short" && p.premiumPct <= -t.heldPremiumPct);
  if (held) drivers.push(`open interest ${usd(p.openInterestUsd)} is ${Number.isFinite(oiToVol) ? `${oiToVol.toFixed(1)}x` : "far above"} the day's volume: positions are being held`);
  if (lean !== "balanced" && !strong && held && premiumAgrees) {
    strong = true;
    drivers.push(`with the perp ${Math.abs(p.premiumPct).toFixed(2)}% ${p.premiumPct > 0 ? "above" : "below"} the oracle, held open interest makes the lean strong`);
  }
  return { lean, strong, drivers };
}

export function labelFor(crowd: CrowdStance, book: BookRead): CrowdBookLabel {
  const quiet = crowd === "neutral" || crowd === "thin";
  if (quiet) return book.lean === "long" ? "book-long-crowd-quiet" : book.lean === "short" ? "book-short-crowd-quiet" : "no-signal";
  if (book.lean === "balanced") return crowd === "bullish" ? "crowd-bullish-book-flat" : "crowd-bearish-book-flat";
  if (crowd === "bullish") return book.lean === "long" ? (book.strong ? "crowded-long" : "aligned") : "crowd-bullish-book-short";
  return book.lean === "short" ? (book.strong ? "crowded-short" : "aligned") : "crowd-bearish-book-long";
}

// The reading: one sentence of facts (crowd, then book, with their numbers), one hedged inference per label, and for
// the crowded labels one line on what would end the reading. Every number is a field of the same answer
// (crowd.mood, book.*, thresholds). Research in docs/research/pheme-rules.md and metron-rules.md (section 5):
// - one-sided books with high funding have more often come before pullbacks than further gains (Adler's BTC regimes:
//   rising OI with high funding was followed by a higher price 28% of the time), and high crypto carry has predicted
//   crashes (BIS WP 1087); deeply negative funding is the usual short-squeeze setup, since covering shorts must buy;
// - mood is reported, never used as a direction call: studies disagree on whether crowd attention leads or fades;
// - funding is an hourly average of the premium, so a reading resting on funding lasts only while the rate holds.
const INFERENCE: Record<CrowdBookLabel, string> = {
  aligned: "Talk and positioning point the same way without extreme funding, so the posts match the book rather than run ahead of it.",
  "crowded-long":
    "Talk and positioning are both one-sided long: a book like this is exposed if the price stalls, and in past data high funding has more often come before pullbacks than before further gains.",
  "crowded-short": "Talk and positioning are both one-sided short: a book like this is exposed to a squeeze if the price rises, because shorts that are forced to cover must buy.",
  "crowd-bullish-book-short": "The talk is bullish but traders with money on the line lean short, which suggests the optimism is not shared by positioning or has not reached it yet.",
  "crowd-bearish-book-long": "The talk is bearish but the book leans long, which suggests positioning has not followed the gloomy posts.",
  "crowd-bullish-book-flat": "The bullish talk has not shown up in positioning: funding and premium are near normal.",
  "crowd-bearish-book-flat": "The bearish talk has not shown up in positioning: funding and premium are near normal.",
  "book-long-crowd-quiet": "The book leans long without public talk behind it, so the positioning is not coming from a visible crowd.",
  "book-short-crowd-quiet": "The book leans short without public talk behind it, so the positioning is not coming from a visible crowd.",
  "no-signal": "Neither the posts nor the book lean clearly one way.",
};

const fix = (x: number, d: number) => Number(x.toFixed(d));
const sgn = (x: number, d: number) => `${x > 0 ? "+" : ""}${fix(x, d)}`;

export interface ReadingBook {
  lean: BookLean;
  strong: boolean;
  fundingAprPct: number;
  premiumPct: number;
  oiToVolume: number | null;
}

/** One to three sentences from fixed templates. The same inputs always give the same text. */
export function crowdBookReading(label: CrowdBookLabel, stance: CrowdStance, mood: SocialMood | null, book: ReadingBook): string {
  const t = THRESHOLDS;
  const crowd =
    stance === "thin"
      ? mood && mood.authors > 0
        ? `Only ${mood.authors} author(s) posted, too few to read the crowd (${t.minAuthors} needed)`
        : "No posts could be read, so the crowd is unknown"
      : `Posts ${stance === "neutral" ? "are mixed" : `lean ${stance}`} (mood ${sgn(mood!.score, 2)} from ${mood!.authors} authors)`;
  const prem = Math.abs(book.premiumPct) >= t.heldPremiumPct ? ` and the perp trades ${fix(Math.abs(book.premiumPct), 2)}% ${book.premiumPct > 0 ? "above" : "below"} the oracle` : "";
  const held = book.oiToVolume !== null && book.oiToVolume >= t.heldOiToVolume ? `, with open interest ${fix(book.oiToVolume, 2)}x the day's volume` : "";
  const facts = `${crowd}; funding is ${sgn(book.fundingAprPct, 2)}% a year against the ${t.fundingBaselineAprPct}% baseline${prem}${held}.`;
  const parts = [facts, INFERENCE[label]];
  if (label === "crowded-long") parts.push(`The reading lasts only while funding stays at or above ${t.strongLongAprPct}% a year or positions stay held; funding resets every hour.`);
  else if (label === "crowded-short") parts.push(`The reading lasts only while funding stays at or below ${t.strongShortAprPct}% a year or positions stay held; funding resets every hour.`);
  else if (label === "crowd-bullish-book-short" || label === "crowd-bearish-book-long")
    parts.push(`Funding moving back into the ${t.bookShortAprPct}% to ${t.bookLongAprPct}% band would end the book's lean.`);
  return parts.join(" ");
}

const input = z
  .object({
    coin: coinInput,
    hours: z.number().int().min(6).max(72).default(24).describe("Posts from the last N hours, 6-72. Default 24."),
  })
  .strict();

export interface CrowdVsBookResult {
  coin: string;
  label: CrowdBookLabel;
  reading: string;
  crowd: {
    stance: CrowdStance;
    mood: SocialMood | null;
    bySource: { bluesky: number; x: number };
    samplePosts: PublicPost[];
  };
  book: BookRead & {
    markPx: number;
    change24hPct: number;
    fundingHourlyPct: number;
    fundingAprPct: number;
    premiumPct: number;
    openInterestUsd: number;
    volume24hUsd: number;
    oiToVolume: number | null;
  };
  thresholds: typeof THRESHOLDS;
  sources: SourceStatus[];
  basis: "rules";
  notes: string[];
}

export async function runCrowdVsBook(args: z.output<typeof input>, ctx: SkillContext): Promise<CrowdVsBookResult> {
  let perps: PerpMarket[];
  try {
    perps = await loadPerps(ctx);
  } catch (e) {
    if (e instanceof SkillError) throw e;
    throw new SkillError("upstream_unavailable", `Hyperliquid perp data could not be read: ${errText(e)}`);
  }
  const perp = findPerp(perps, args.coin);
  if (!perp) {
    // Say whether it is a spot-only token, since funding exists only for perps.
    const spot = await loadSpot(ctx).then((s) => findSpot(s, args.coin)).catch(() => null);
    const bare = args.coin.replace(/^\$/, "");
    throw new SkillError("not_found", spot ? `${bare} trades on Hyperliquid spot only; there is no perp book (funding, open interest) to compare with.` : `${bare} is not a listed Hyperliquid perp (main dex).`);
  }

  const social = await collectSocial(coinMatcher(perp.coin), { hours: args.hours, limit: 100, useX: true }, ctx);
  const sources: SourceStatus[] = [{ name: "Hyperliquid perps (metaAndAssetCtxs)", ok: true }, ...social.sources];
  const mood = social.available ? social.mood : null;
  const stance = crowdStance(mood);
  const book = readBook(perp);
  const label = labelFor(stance, book);
  const oiToVolume = perp.volume24hUsd > 0 ? Math.round((perp.openInterestUsd / perp.volume24hUsd) * 100) / 100 : null;

  const notes: string[] = [];
  if (!social.available) notes.push("No social source could be read, so the crowd counts as thin.");
  else if (stance === "thin") notes.push(`Only ${social.mood.authors} distinct author(s) posted about ${perp.coin} in the last ${args.hours} h; at least ${THRESHOLDS.minAuthors} are needed to read the crowd.`);
  notes.push("Crowd tone is rules-based and weighs each author once; funding and premium are live Hyperliquid values that change every hour. This is a reading of positioning, not a forecast.");

  return {
    coin: perp.coin,
    label,
    reading: crowdBookReading(label, stance, mood, { lean: book.lean, strong: book.strong, fundingAprPct: perp.fundingAprPct, premiumPct: perp.premiumPct, oiToVolume }),
    crowd: {
      stance,
      mood,
      bySource: { bluesky: social.posts.filter((p) => p.source === "bluesky").length, x: social.posts.filter((p) => p.source === "x").length },
      samplePosts: topByEngagement(social.posts, 5).map(publicPost),
    },
    book: {
      ...book,
      markPx: perp.markPx,
      change24hPct: perp.change24hPct,
      fundingHourlyPct: perp.fundingHourlyPct,
      fundingAprPct: perp.fundingAprPct,
      premiumPct: perp.premiumPct,
      openInterestUsd: perp.openInterestUsd,
      volume24hUsd: perp.volume24hUsd,
      oiToVolume,
    },
    thresholds: THRESHOLDS,
    sources,
    basis: "rules",
    notes,
  };
}

export const crowdVsBook: SkillDef<typeof input, CrowdVsBookResult> = {
  id: "pheme/crowd-vs-book",
  agent: "pheme",
  name: "Crowd vs book",
  summary: "Does the social talk about a Hyperliquid coin match how its perp book is positioned? One label with the numbers.",
  description:
    "Compares the tone of recent public posts about a coin (Bluesky, plus X when an xAI key is configured; rules-based, each author counted once, at least 5 authors needed) with its Hyperliquid perp positioning: hourly funding annualized against the 10.95% baseline, premium to the oracle, open interest and volume. Returns one label (aligned, crowded-long, crowded-short, crowd-bullish-book-short, crowd-bearish-book-long, crowd-bullish-book-flat, crowd-bearish-book-flat, book-long-crowd-quiet, book-short-crowd-quiet or no-signal), a reading of two or three sentences from fixed templates (the crowd and book numbers, one hedged inference for the label, and for crowded or divergent books the funding level that would end the reading), the numbers and thresholds behind it and sample posts. Mood is reported, never treated as a price call. No model is used. Limits: main Hyperliquid dex perps only; tone is not truth; funding moves every hour.",
  priceUsd: "0.01",
  input,
  example: { coin: "HYPE", hours: 24 },
  timeoutMs: 45_000,
  run: (args, ctx) => runCrowdVsBook(args, ctx),
};

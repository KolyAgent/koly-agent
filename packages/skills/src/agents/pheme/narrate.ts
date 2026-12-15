import type { CitedSentence } from "./cite.ts";
import { wordCount } from "./cite.ts";
import { crowdStance, labelFor, readBook, THRESHOLDS, type BookRead, type CrowdBookLabel, type CrowdStance } from "./crowd-vs-book.ts";
import { signed, usd } from "./markets.ts";
import { scoreText } from "./mood.ts";
import type { Headline } from "./news.ts";
import type { PublicPost, SocialMood } from "./social.ts";
import { truncate } from "./text.ts";

// Pheme's text layer. Fixed rules and templates turn the facts a skill gathered (Hyperliquid numbers, matched
// headlines, Bluesky posts, the rules-based mood, the sector table) into short sentences. No language model.
//
// Every sentence says what it rests on: cites.news / cites.posts are headline and post indices, cites.market is
// the market numbers. Every number in the text is one of those facts, formatted the same way each time (percent
// moves and funding with 2 decimals, dollar amounts as $1.2M, ratios as 3.4x). Wording varies with the
// situation (one template set per regime) and, inside a regime, by a hash of the coin, so the same input always
// gives the same text. The thresholds below come from the research in docs/research/pheme-rules.md.
//
// Regime (price x positioning). Hyperliquid's public snapshot has no open-interest history, so the reading uses
// funding and premium (who pays to hold, per Hyperliquid's funding docs) where desks would also use OI change:
//   move      up / down when |24 h change| >= 2.5%, else flat; "big" from 10%
//   volume    24 h volume against the 7-day daily average: spike >= 2x, high >= 1.5x, low <= 0.7x
//   book      readBook() from crowd-vs-book: lean long (funding >= 20% a year, or premium >= 0.25%), short
//             (funding <= 0%, or premium <= -0.25%), else balanced; strong at >= 50% / <= -20% a year or with
//             held open interest the premium confirms
//   turnover  churn when 24 h volume >= 3x open interest, held when open interest >= 3x volume

export const NARRATION = {
  moveFlatPct: 2.5,
  moveBigPct: 10,
  volumeSpikeX: 2,
  volumeHighX: 1.5,
  volumeLowX: 0.7,
  churnVolumeToOi: 3,
  heldOiToVolume: THRESHOLDS.heldOiToVolume,
  premiumMentionPct: 0.1,
  sectorMinPeers: 3,
  sectorBroadPct: 2.5,
  sectorQuietPct: 1,
  maxWhyWords: 90,
  maxBriefWords: 150,
  quoteChars: 110,
  shortQuoteChars: 70,
} as const;

// Facts

export interface PerpFacts {
  coin: string;
  markPx: number;
  change24hPct: number;
  volume24hUsd: number;
  avgDailyVolume7dUsd: number | null;
  volumeVsAverage: number | null;
  openInterestUsd: number;
  fundingAprPct: number;
  premiumPct: number;
}

export interface SpotFacts {
  name: string;
  markPx: number;
  change24hPct: number;
  volume24hUsd: number;
  marketCapUsd: number | null;
}

export interface SectorFacts {
  /** Sector or ecosystem id from sectors.ts. */
  id: string;
  /** "AI tokens", "meme coins"... */
  plural: string;
  /** Picks in the same answer that share this sector or ecosystem, this coin included. 0 when not a radar answer. */
  picksSharing: number;
  picks: number;
  /** The other perps of the sector that passed the liquidity floor: how many and their median 24 h change. */
  peers: { perps: number; medianChange24hPct: number } | null;
}

export type IndexedHeadline = Headline & { index: number };
export type IndexedPost = PublicPost & { index: number };

// Regime

export type Move = "up" | "down" | "flat";
export type VolumeRead = "spike" | "high" | "normal" | "low" | "unknown";
export type Turnover = "churn" | "held" | "normal";
export type RegimeKey = `${Move}-${BookRead["lean"]}`;

export interface Regime {
  key: RegimeKey;
  move: Move;
  big: boolean;
  volume: VolumeRead;
  turnover: Turnover;
  book: BookRead;
  /** What set the lean: funding beyond its band, or the premium while funding sits in the band. */
  leanBy: "funding" | "premium" | null;
  /** Strong because funding is extreme (not only because open interest is held). */
  fundingExtreme: boolean;
}

export function readRegime(p: PerpFacts): Regime {
  const n = NARRATION;
  const move: Move = p.change24hPct >= n.moveFlatPct ? "up" : p.change24hPct <= -n.moveFlatPct ? "down" : "flat";
  const r = p.volumeVsAverage;
  const volume: VolumeRead = r === null ? "unknown" : r >= n.volumeSpikeX ? "spike" : r >= n.volumeHighX ? "high" : r <= n.volumeLowX ? "low" : "normal";
  const volToOi = p.openInterestUsd > 0 ? p.volume24hUsd / p.openInterestUsd : Infinity;
  const turnover: Turnover = volToOi >= n.churnVolumeToOi ? "churn" : p.volume24hUsd > 0 && p.openInterestUsd / p.volume24hUsd >= n.heldOiToVolume ? "held" : "normal";
  const book = readBook(p);
  const t = THRESHOLDS;
  const fundingLean = p.fundingAprPct >= t.bookLongAprPct || p.fundingAprPct <= t.bookShortAprPct;
  const leanBy = book.lean === "balanced" ? null : fundingLean ? "funding" : "premium";
  const fundingExtreme = p.fundingAprPct >= t.strongLongAprPct || p.fundingAprPct <= t.strongShortAprPct;
  return { key: `${move}-${book.lean}`, move, big: Math.abs(p.change24hPct) >= n.moveBigPct, volume, turnover, book, leanBy, fundingExtreme };
}

/** Stable 32-bit FNV-1a hash: picks a wording variant that depends on the input only. */
export function variantHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}
const pick = <T>(list: readonly T[], seed: string): T => list[variantHash(seed) % list.length]!;

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
/** Counts one to ten as words (newsroom style), larger ones as digits. */
export const countWord = (n: number) => (Number.isInteger(n) && n >= 0 && n <= 10 ? WORDS[n]! : String(n));
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Prices: thousands with separators, then five significant digits, small prices with four. */
export function fmtPx(x: number): string {
  if (!Number.isFinite(x)) return "?";
  if (Math.abs(x) >= 1000) return Math.round(x).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const s = Math.abs(x) >= 1 ? x.toPrecision(5) : x.toPrecision(4);
  return s.includes("e") ? String(x) : s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}
export const fmtPct = (x: number) => `${Math.abs(x).toFixed(2)}%`;
export const fmtApr = (x: number) => `${signed(x, 2)}% a year`;
export const fmtX = (x: number) => `${x.toFixed(1)}x`;

// Positioning phrases. {P} is who pays to hold, worded by what set the lean.

function payer(r: Regime): string {
  const strong = r.book.strong;
  if (r.book.lean === "long") {
    if (r.leanBy === "premium") return strong ? "the perp trades at a premium to the oracle, with open interest far above the day's volume" : "the perp trades at a premium to the oracle";
    return r.fundingExtreme ? "longs are paying heavily to stay long" : strong ? "longs are paying above the baseline, with open interest far above the day's volume" : "longs are paying above the baseline";
  }
  if (r.book.lean === "short") {
    if (r.leanBy === "premium") return strong ? "the perp trades at a discount to the oracle, with open interest far above the day's volume" : "the perp trades at a discount to the oracle";
    return r.fundingExtreme ? "shorts are paying heavily to stay short" : strong ? "shorts are paying to hold, with open interest far above the day's volume" : "shorts are paying to hold";
  }
  return "funding and premium sit near normal";
}

const READINGS: Record<RegimeKey, { base: string[]; strong: string[] }> = {
  "up-long": {
    base: ["{P}, consistent with leveraged buyers joining the move", "{P}, which suggests leverage is adding to the rise"],
    strong: ["{P}: a crowded long that is exposed if the move stalls", "{P}, the profile of a crowded long that can unwind fast if the rise stalls"],
  },
  "up-short": {
    base: ["{P} while the price climbs, a pattern consistent with short covering", "{P} even as the price rises, which fits short covering more than fresh buying"],
    strong: ["{P} while the price climbs, the classic setup of a short squeeze", "{P} into a rising price, consistent with a squeeze on a crowded short"],
  },
  "up-balanced": {
    base: ["{P}, so the rise does not look leverage-driven; that is consistent with spot-led buying", "{P}, which suggests buyers are not leaning on leverage for this move"],
    strong: ["{P}, so the rise does not look leverage-driven"],
  },
  "down-long": {
    base: ["{P} into the drop, which suggests longs have not cut yet and leaves room for long liquidations", "{P} despite the fall, consistent with longs holding on rather than closing"],
    strong: ["{P} into a falling price: a crowded long under pressure, where forced selling can extend the drop", "{P} while the price falls, the setup in which long liquidations tend to cascade"],
  },
  "down-short": {
    base: ["{P} into the drop, consistent with fresh shorts pressing the move", "{P} as the price falls, which suggests short sellers are adding"],
    strong: ["{P} into the drop: a crowded short that is exposed to a squeeze on any bounce", "{P} as the price falls, a one-sided short that a bounce could squeeze"],
  },
  "down-balanced": {
    base: ["{P}, so the drop does not show new shorts piling in; it is more consistent with longs stepping back", "{P}, which suggests the fall is selling without a leverage build-up on either side"],
    strong: ["{P}, so the drop does not show new shorts piling in"],
  },
  "flat-long": {
    base: ["{P} without price progress, positioning that can unwind if the price slips", "{P} while the price goes nowhere, a long lean that has not paid off yet"],
    strong: ["{P}, and the price is stalling: a crowded long, the setup most exposed to a long squeeze", "{P}, and the price is stalling: a one-sided long book"],
  },
  "flat-short": {
    base: ["{P} while the price holds, a setup that has preceded short squeezes", "{P} without the price giving way, which leaves shorts exposed if it turns up"],
    strong: ["{P}, and the price is steady: a crowded short, the setup most exposed to a squeeze", "{P}, and the price is steady: a one-sided short book"],
  },
  "flat-balanced": {
    base: ["{P}, so the book shows no clear lean", "{P}: the book does not lean either way"],
    strong: ["{P}, so the book shows no clear lean"],
  },
};

/** The hedged reading of a regime, without numbers: "longs are paying above the baseline, consistent with ...". */
export function regimeReading(r: Regime, seed: string): string {
  const set = READINGS[r.key];
  const list = r.book.strong && r.book.lean !== "balanced" ? set.strong : set.base;
  return pick(list, `${seed}|${r.key}|reading`).replace("{P}", payer(r));
}

function moveClause(coin: string, p: PerpFacts, r: Regime, seed: string): string {
  if (r.move === "flat") return `${coin} is little changed in 24 h (${signed(p.change24hPct)}%)`;
  const up = r.move === "up";
  return pick(up ? [`${coin} is up ${fmtPct(p.change24hPct)} in 24 h`, `${coin} rose ${fmtPct(p.change24hPct)} in 24 h`] : [`${coin} is down ${fmtPct(p.change24hPct)} in 24 h`, `${coin} fell ${fmtPct(p.change24hPct)} in 24 h`], `${seed}|move`);
}

function volumeClause(p: PerpFacts, r: Regime): string {
  const x = p.volumeVsAverage;
  if (x !== null) {
    if (r.volume === "spike" || r.volume === "high") return ` on ${fmtX(x)} its 7-day average volume`;
    if (r.volume === "low") return ` on light volume (${fmtX(x)} its 7-day average)`;
    return ` on volume near its 7-day average (${fmtX(x)})`;
  }
  if (r.turnover === "churn" && p.openInterestUsd > 0) return ` with volume at ${fmtX(p.volume24hUsd / p.openInterestUsd)} open interest`;
  return "";
}

function fundingClause(p: PerpFacts, r: Regime): string {
  const prem = Math.abs(p.premiumPct) >= THRESHOLDS.premiumLeanPct && r.leanBy !== "funding" ? ` and the perp ${fmtPct(p.premiumPct)} ${p.premiumPct > 0 ? "above" : "below"} the oracle` : "";
  return `funding at ${fmtApr(p.fundingAprPct)}${prem}`;
}

// Headlines and posts

const quoteText = (s: string, max: number) =>
  truncate(
    s
      .replace(/https?:\/\/\S+/g, "")
      .replace(/["“”]/g, "'")
      .replace(/\s+/g, " ")
      .trim(),
    max,
  );

const toneOf = (text: string) => scoreText(text).label;

/** Headlines ranked for quoting: named in the title first, then a tone that matches the move, then newest. */
export function rankHeadlines(headlines: readonly IndexedHeadline[], move: Move | null): IndexedHeadline[] {
  const want = move === "up" ? "bullish" : move === "down" ? "bearish" : null;
  const score = (h: IndexedHeadline) => (h.matchedIn === "title" ? 2 : 0) + (want && toneOf(h.title) === want ? 1 : 0);
  return [...headlines].sort((a, b) => score(b) - score(a) || b.publishedAt.localeCompare(a.publishedAt) || a.index - b.index);
}

/** Up to `n` headlines to quote, preferring different newsrooms. */
export function headlinesToQuote(headlines: readonly IndexedHeadline[], move: Move | null, n: number): IndexedHeadline[] {
  const ranked = rankHeadlines(headlines, move);
  const out: IndexedHeadline[] = [];
  for (const h of ranked) if (out.length < n && !out.some((o) => o.source === h.source)) out.push(h);
  for (const h of ranked) if (out.length < n && !out.includes(h)) out.push(h);
  return out;
}

const AUTOMATED_TEXT = /\b(bot|signals?|alerts?|top gainers?|top losers?|live chart|volume spike|price update|market event|whale alert|liquidation alert|just listed|new listing)\b/i;
const AUTOMATED_AUTHOR = /bot|signal|alert|price|feed|tracker|scanner|news/i;

/** Posts that read like price bots, alert feeds or ticker lists: never quoted as "what people say". */
export function looksAutomated(p: Pick<IndexedPost, "text" | "author">): boolean {
  const cashtags = p.text.match(/\$[A-Za-z][A-Za-z0-9]{1,14}\b/g)?.length ?? 0;
  const hashtags = p.text.match(/#\w+/g)?.length ?? 0;
  return AUTOMATED_TEXT.test(p.text) || AUTOMATED_AUTHOR.test(p.author) || cashtags >= 3 || hashtags >= 3;
}

/** The post to quote: someone engaged with it, it does not look automated, it has some words, and its tone matches
 *  `want` (the crowd's reading when there is one, else the move) when possible. Null when no post qualifies. */
export function postToQuote(posts: readonly IndexedPost[], want: "bullish" | "bearish" | "neutral" | null): IndexedPost | null {
  const usable = posts.filter((p) => p.likes + p.reposts >= 1 && !looksAutomated(p) && wordCount(quoteText(p.text, 400)) >= 4);
  return usable.find((p) => want !== null && p.label === want) ?? (want === "neutral" ? null : usable.find((p) => p.label !== "neutral")) ?? usable[0] ?? null;
}

const quoteHeadline = (h: IndexedHeadline, max: number) => `${h.source}: "${quoteText(h.title, max)}"`;
const moveTone = (m: Move | null) => (m === "up" ? "bullish" : m === "down" ? "bearish" : null);

// Sentences

const sentence = (text: string, cites: Partial<CitedSentence["cites"]> = {}): CitedSentence => ({
  text: /[.!?]$/.test(text) ? text : `${text}.`,
  cites: { news: cites.news ?? [], posts: cites.posts ?? [], market: cites.market ?? false },
});

const words = (list: readonly CitedSentence[]) => list.reduce((a, s) => a + wordCount(s.text), 0);

function mergeCites(list: readonly CitedSentence[]): CitedSentence["cites"] {
  const news = [...new Set(list.flatMap((s) => s.cites.news))];
  const posts = [...new Set(list.flatMap((s) => s.cites.posts))];
  return { news, posts, market: list.some((s) => s.cites.market) };
}

function sectorSentence(coin: string, p: PerpFacts, r: Regime, s: SectorFacts): string | null {
  const n = NARRATION;
  const cluster = s.picks > 1 && s.picksSharing >= 2 ? `${cap(countWord(s.picksSharing))} of the ${countWord(s.picks)} picks are ${s.plural}` : null;
  const peers = s.peers && s.peers.perps >= n.sectorMinPeers ? s.peers : null;
  if (!peers) return cluster;
  const m = peers.medianChange24hPct;
  const dir = m > 0 ? "up" : "down";
  const stat = `(median ${signed(m)}%, ${plural(peers.perps, "perp", "perps")})`;
  const others = `other ${s.plural}`;
  let tail: string;
  if (r.move === "flat") tail = `${others} are ${Math.abs(m) < n.sectorQuietPct ? "flat too" : dir} ${stat}`;
  else if (Math.abs(m) >= n.sectorBroadPct && Math.sign(m) === Math.sign(p.change24hPct)) tail = `${others} are ${dir} too ${stat}, which suggests a sector-wide move`;
  else if (Math.abs(m) < n.sectorQuietPct) tail = `${others} are flat ${stat}, so the move looks specific to ${coin}`;
  else if (Math.sign(m) !== Math.sign(p.change24hPct)) tail = `${others} are ${dir} ${stat}, so ${coin} is moving against its group`;
  else tail = `${others} are ${dir} less ${stat}`;
  return cluster ? `${cluster}; ${tail}` : cap(tail);
}

export interface WhyInput {
  market: PerpFacts;
  headlines: readonly IndexedHeadline[];
  headlineMatches: number;
  newsHours: number;
  postHours: number;
  social: { mood: SocialMood | null; topPosts: readonly IndexedPost[] };
  sector: SectorFacts | null;
}

export interface Narration {
  text: string;
  sentences: CitedSentence[];
  cites: CitedSentence["cites"];
  regime: RegimeKey;
}

/** narrative-radar's "why": the regime reading, the sector context and the strongest headline or post, if any. */
export function narrateWhy(f: WhyInput): Narration {
  const p = f.market;
  const coin = p.coin;
  const r = readRegime(p);
  const seed = coin;
  const facts = sentence(`${moveClause(coin, p, r, seed)}${volumeClause(p, r)}, with ${fundingClause(p, r)}`, { market: true });
  const reading = sentence(cap(regimeReading(r, seed)), { market: true });
  const sec = f.sector ? sectorSentence(coin, p, r, f.sector) : null;
  const sector = sec ? sentence(sec, { market: true }) : null;

  const top = headlinesToQuote(f.headlines, r.move, 1)[0];
  const mood = f.social.mood;
  const readable = crowdStance(mood) !== "thin";
  const post = top ? null : postToQuote(f.social.topPosts, readable ? mood!.label : moveTone(r.move));
  const coverage = (max: number): CitedSentence => {
    if (top && top.matchedIn === "title") {
      const lead = f.headlineMatches > 1 ? pick([`The most relevant of ${f.headlineMatches} headlines, from `, `Of ${f.headlineMatches} headlines naming it, the most relevant is from `], `${seed}|news`) : pick(["The one headline naming it is from ", "One headline names it, from "], `${seed}|news`);
      return sentence(`${lead}${quoteHeadline(top, max)}`, { news: [top.index] });
    }
    if (top) {
      const n = f.headlineMatches === 1 ? "One article mentions" : `${f.headlineMatches} articles mention`;
      return sentence(`${n} ${coin} only in the summary, not the headline; the closest is ${quoteHeadline(top, max)}`, { news: [top.index] });
    }
    const noNews = `No headline named ${coin} in ${f.newsHours} h`;
    const quote = post ? `@${post.author}: "${quoteText(post.text, max)}"` : null;
    if (mood && readable) {
      const tally = `${noNews}; Bluesky posts read ${mood.label} (${plural(mood.posts, "post", "posts")}, ${plural(mood.authors, "author", "authors")})`;
      return sentence(quote ? `${tally}, for example ${quote}` : tally, { posts: post ? [post.index] : f.social.topPosts.filter((x) => x.label === mood.label).slice(0, 3).map((x) => x.index), market: !post });
    }
    if (mood && mood.authors > 0) {
      const few = `${noNews}, and only ${countWord(mood.authors)} Bluesky ${mood.authors === 1 ? "author" : "authors"} posted in ${f.postHours} h, too few to read`;
      return sentence(quote ? `${few}; the most engaged is ${quote}` : `${few}, so this rests mostly on market data`, { posts: post ? [post.index] : [], market: !post });
    }
    const bsky = mood === null ? "Bluesky could not be searched" : `no Bluesky post in ${f.postHours} h`;
    return sentence(`No headline in ${f.newsHours} h named ${coin} and ${bsky}, so this rests on market data alone`, { market: true });
  };

  let parts = [facts, reading, ...(sector ? [sector] : []), coverage(NARRATION.quoteChars)];
  if (words(parts) > NARRATION.maxWhyWords) parts = [facts, reading, ...(sector ? [sector] : []), coverage(NARRATION.shortQuoteChars)];
  if (words(parts) > NARRATION.maxWhyWords && sector) parts = parts.filter((s) => s !== sector);
  return { text: parts.map((s) => s.text).join(" "), sentences: parts, cites: mergeCites(parts), regime: r.key };
}

export interface BriefInput {
  coin: string;
  perp: PerpFacts | null;
  spot: SpotFacts | null;
  headlines: readonly IndexedHeadline[];
  headlineMatches: number;
  newsHours: number;
  socialHours: number;
  social: { mood: SocialMood | null; topPosts: readonly IndexedPost[]; sources: string[] };
  sector: SectorFacts | null;
}

export interface BriefNarration {
  text: string;
  sentences: CitedSentence[];
  regime: RegimeKey | null;
  crowd: CrowdStance;
  /** crowd-vs-book label when there is a perp. */
  crowdVsBook: CrowdBookLabel | null;
}

const DIVERGENCE: Partial<Record<CrowdBookLabel, string>> = {
  aligned: "That matches the book: the talk and the positioning lean the same way",
  "crowded-long": "That matches a book where longs pay heavily, so talk and positioning are both one-sided long",
  "crowded-short": "That matches a book where shorts pay heavily, so talk and positioning are both one-sided short",
  "crowd-bullish-book-short": "That diverges from the book, which leans short: traders with money on the line do not share the optimism",
  "crowd-bearish-book-long": "That diverges from the book, which still leans long: positioning has not followed the gloomy talk",
  "crowd-bullish-book-flat": "The book does not lean, so the bullish talk has not reached positioning",
  "crowd-bearish-book-flat": "The book does not lean, so the bearish talk has not reached positioning",
  "book-long-crowd-quiet": "The talk is neutral while the book leans long: positioning without public conviction behind it",
  "book-short-crowd-quiet": "The talk is neutral while the book leans short: positioning without public conviction behind it",
};

function watchLine(coin: string, p: PerpFacts | null, r: Regime | null, spot: SpotFacts | null): CitedSentence {
  const t = THRESHOLDS;
  if (!p || !r) {
    const vol = spot ? ` against today's ${usd(spot.volume24hUsd)}` : "";
    return sentence(`Watch: spot volume${vol} and whether new headlines name ${coin}; with no perp there is no positioning to track`, { market: true });
  }
  if (r.leanBy === "premium")
    return sentence(`Watch the premium: a return to the oracle price would end the ${r.book.lean} lean; funding ${r.book.lean === "long" ? `above ${t.bookLongAprPct}%` : `below ${t.bookShortAprPct}%`} a year would confirm it`, { market: true });
  if (r.book.lean === "long")
    return sentence(`Watch funding: easing toward the ${t.fundingBaselineAprPct}% baseline would cool the long lean; a price drop with funding still above ${t.bookLongAprPct}% a year would point to long liquidations`, { market: true });
  if (r.book.lean === "short")
    return sentence(`Watch funding: a return above ${t.bookShortAprPct}% a year would end the short lean; a price rise with funding still negative would fit a short squeeze`, { market: true });
  return sentence(`Watch funding: above ${t.bookLongAprPct}% a year would show longs crowding in, below ${t.bookShortAprPct}% shorts taking over`, { market: true });
}

/** coin-brief's text: market, positioning, news, crowd and one watch line, at most 150 words. Not advice. */
export function narrateBrief(f: BriefInput): BriefNarration {
  const coin = f.coin;
  const p = f.perp;
  const r = p ? readRegime(p) : null;
  const seed = coin;
  type Part = { s: CitedSentence; optional: number }; // 0 = required; higher numbers are dropped first
  const parts: Part[] = [];

  // What the market is doing.
  if (p && r) {
    const ratio = p.volumeVsAverage !== null ? `, ${fmtX(p.volumeVsAverage)} its 7-day daily average` : "";
    parts.push({ s: sentence(`${moveClause(`The ${coin} perp`, p, r, seed)} at ${fmtPx(p.markPx)}, on ${usd(p.volume24hUsd)} of volume${ratio}`, { market: true }), optional: 0 });
    if (f.spot) parts.push({ s: sentence(`Spot ${f.spot.name} trades at ${fmtPx(f.spot.markPx)} (${signed(f.spot.change24hPct)}%)${f.spot.marketCapUsd ? `, a market cap of ${usd(f.spot.marketCapUsd)}` : ""}`, { market: true }), optional: 6 });
  } else if (f.spot) {
    const s = f.spot;
    const mv = Math.abs(s.change24hPct) < NARRATION.moveFlatPct ? `is little changed in 24 h (${signed(s.change24hPct)}%)` : `is ${s.change24hPct > 0 ? "up" : "down"} ${fmtPct(s.change24hPct)} in 24 h`;
    parts.push({ s: sentence(`Spot ${s.name} ${mv} at ${fmtPx(s.markPx)}, on ${usd(s.volume24hUsd)} of volume${s.marketCapUsd ? `, a market cap of ${usd(s.marketCapUsd)}` : ""}`, { market: true }), optional: 0 });
  }
  if (f.sector?.peers && f.sector.peers.perps >= NARRATION.sectorMinPeers) {
    const m = f.sector.peers.medianChange24hPct;
    parts.push({ s: sentence(`Other ${f.sector.plural} on Hyperliquid moved a median ${signed(m)}% across ${plural(f.sector.peers.perps, "perp", "perps")}`, { market: true }), optional: 4 });
  }

  // What positioning says.
  if (p && r) {
    const prem = Math.abs(p.premiumPct) >= NARRATION.premiumMentionPct ? `, the perp trades ${fmtPct(p.premiumPct)} ${p.premiumPct > 0 ? "above" : "below"} the oracle` : "";
    const oiVol = p.volume24hUsd > 0 ? ` (${fmtX(p.openInterestUsd / p.volume24hUsd)} the day's volume)` : "";
    parts.push({ s: sentence(`Funding is ${fmtApr(p.fundingAprPct)} against the ${THRESHOLDS.fundingBaselineAprPct}% baseline${prem}, and open interest is ${usd(p.openInterestUsd)}${oiVol}`, { market: true }), optional: 0 });
    parts.push({ s: sentence(cap(regimeReading(r, seed)), { market: true }), optional: 0 });
    if (r.volume === "spike") parts.push({ s: sentence(`Volume at ${fmtX(p.volumeVsAverage!)} its average shows heavy participation`, { market: true }), optional: 5 });
    else if (r.volume === "low") parts.push({ s: sentence(`Volume below its average (${fmtX(p.volumeVsAverage!)}) means thin participation`, { market: true }), optional: 5 });
  } else parts.push({ s: sentence(`${coin} has no Hyperliquid perp, so there is no funding or open interest to read`, { market: true }), optional: 0 });

  // What the news says.
  const quoted = headlinesToQuote(f.headlines, r?.move ?? null, 2);
  const newsPart = (max: number): Part[] => {
    if (quoted.length === 0) return [{ s: sentence(`None of the tracked newsrooms named ${coin} in the last ${f.newsHours} h`), optional: 0 }];
    const [h1, h2] = quoted as [IndexedHeadline, IndexedHeadline | undefined];
    if (h1.matchedIn === "summary") {
      const n = f.headlineMatches === 1 ? "one article mentions" : `${f.headlineMatches} articles mention`;
      return [{ s: sentence(`No headline named ${coin} in ${f.newsHours} h; ${n} it only in the summary, the closest being ${quoteHeadline(h1, max)}`, { news: [h1.index] }), optional: 0 }];
    }
    const count = f.headlineMatches === 1 ? `One headline named ${coin} in ${f.newsHours} h` : `${f.headlineMatches} headlines named ${coin} in ${f.newsHours} h`;
    const out: Part[] = [{ s: sentence(`${count}; ${quoteHeadline(h1, max)}`, { news: [h1.index] }), optional: 0 }];
    if (h2 && h2.matchedIn === "title") out.push({ s: sentence(quoteHeadline(h2, max), { news: [h2.index] }), optional: 3 });
    return out;
  };

  // What the crowd says.
  const mood = f.social.mood;
  const stance = crowdStance(mood);
  const label = p ? labelFor(stance, readBook(p)) : null;
  const crowdParts: Part[] = [];
  const via = f.social.sources.join(" and ") || "Bluesky";
  if (!mood) crowdParts.push({ s: sentence("No social source could be read, so the crowd is unknown"), optional: 0 });
  else if (stance === "thin") {
    crowdParts.push({ s: sentence(`Only ${countWord(mood.authors)} ${mood.authors === 1 ? "author" : "authors"} posted about ${coin} on ${via} in ${f.socialHours} h, too few to read the crowd (${THRESHOLDS.minAuthors} needed)`, { posts: f.social.topPosts.slice(0, 2).map((x) => x.index) }), optional: 0 });
  } else {
    const agree = f.social.topPosts.filter((x) => x.label === mood.label).slice(0, 3).map((x) => x.index);
    crowdParts.push({ s: sentence(`${via} posts read ${mood.label}: ${plural(mood.posts, "post", "posts")} from ${plural(mood.authors, "author", "authors")}, ${mood.counts.bullish} bullish and ${mood.counts.bearish} bearish`, { posts: agree }), optional: 0 });
    const d = label ? DIVERGENCE[label] : undefined;
    if (d) crowdParts.push({ s: sentence(d, { posts: agree, market: true }), optional: 2 });
  }

  const watch = { s: watchLine(coin, p, r, f.spot), optional: 0 };
  const assemble = (max: number, drop: number) => [...parts, ...newsPart(max), ...crowdParts, watch].filter((x) => x.optional === 0 || x.optional < drop);
  // Drop optional sentences, highest number first, then shorten the quotes, until the brief fits.
  let chosen: Part[] = [];
  outer: for (const max of [NARRATION.quoteChars, NARRATION.shortQuoteChars]) {
    for (const drop of [Infinity, 6, 5, 4, 3, 2]) {
      chosen = assemble(max, drop);
      if (words(chosen.map((x) => x.s)) <= NARRATION.maxBriefWords) break outer;
    }
  }
  // Last resort: keep required sentences in order while they fit, always ending on the watch line.
  if (words(chosen.map((x) => x.s)) > NARRATION.maxBriefWords) {
    const budget = NARRATION.maxBriefWords - wordCount(watch.s.text);
    const kept: Part[] = [];
    let used = 0;
    for (const x of chosen) {
      if (x === watch) continue;
      const w = wordCount(x.s.text);
      if (used + w > budget) break;
      kept.push(x);
      used += w;
    }
    chosen = [...kept, watch];
  }
  const sentences = chosen.map((x) => x.s);
  return { text: sentences.map((s) => s.text).join(" "), sentences, regime: r?.key ?? null, crowd: stance, crowdVsBook: label };
}

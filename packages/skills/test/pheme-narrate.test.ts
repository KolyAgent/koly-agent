import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { THRESHOLDS } from "../src/agents/pheme/crowd-vs-book.ts";
import {
  countWord,
  looksAutomated,
  fmtPx,
  NARRATION,
  narrateBrief,
  narrateWhy,
  readRegime,
  regimeReading,
  type BriefInput,
  type IndexedHeadline,
  type IndexedPost,
  type PerpFacts,
  type RegimeKey,
  type SectorFacts,
  type WhyInput,
} from "../src/agents/pheme/narrate.ts";
import { COIN_SECTORS, groupPeers, SECTORS_AS_OF, sectorContext, sectorOf } from "../src/agents/pheme/sectors.ts";
import type { SocialMood } from "../src/agents/pheme/social.ts";

// The rules-only text layer: regimes, citations, numbers traced to facts, word limits, determinism.

const BASE_HOURLY_APR = 10.95;

const perp = (over: Partial<PerpFacts> = {}): PerpFacts => ({
  coin: "ABC",
  markPx: 12.345,
  change24hPct: 0.4,
  volume24hUsd: 40e6,
  avgDailyVolume7dUsd: 40e6,
  volumeVsAverage: 1,
  openInterestUsd: 60e6,
  fundingAprPct: BASE_HOURLY_APR,
  premiumPct: 0,
  ...over,
});

const MOVES = { up: 6.5, down: -7.25, flat: 0.8 } as const;
const LEANS = { long: 30, short: -6, balanced: BASE_HOURLY_APR } as const;
const STRONG = { long: 80, short: -45 } as const;

const headline = (index: number, title: string, over: Partial<IndexedHeadline> = {}): IndexedHeadline => ({
  index,
  title,
  url: `https://news.test/${index}`,
  source: "CoinDesk",
  publishedAt: new Date(Date.UTC(2026, 11, 14, 10 - index)).toISOString(),
  snippet: "",
  matchedIn: "title",
  ...over,
});
const post = (index: number, text: string, label: IndexedPost["label"], over: Partial<IndexedPost> = {}): IndexedPost => ({
  index,
  source: "bluesky",
  text,
  url: `https://bsky.test/${index}`,
  author: `user${index}.bsky.social`,
  createdAt: "2026-12-14T09:00:00.000Z",
  likes: 10 - index,
  reposts: 0,
  label,
  score: label === "bullish" ? 0.5 : label === "bearish" ? -0.5 : 0,
  ...over,
});
const mood = (label: SocialMood["label"], authors: number, score = label === "bullish" ? 0.4 : label === "bearish" ? -0.4 : 0): SocialMood => ({
  label,
  score,
  authors,
  posts: authors + 3,
  counts: { bullish: label === "bullish" ? authors : 1, neutral: 2, bearish: label === "bearish" ? authors : 1 },
});

const whyInput = (over: Partial<WhyInput> = {}): WhyInput => ({
  market: perp(),
  headlines: [],
  headlineMatches: 0,
  newsHours: 48,
  postHours: 24,
  social: { mood: mood("neutral", 0), topPosts: [] },
  sector: null,
  ...over,
});

// Every number token in `text` must be one of the facts, at the precision the text shows (rounded or cut), with
// dollar amounts also accepted in thousands, millions and billions. No exemptions for small numbers.
const NUM = /\d[\d,]*(?:\.\d+)?/g;
function untraced(text: string, facts: readonly number[], factTexts: readonly string[] = []): string[] {
  const pool = [...facts, ...facts.flatMap((f) => [f / 1e3, f / 1e6, f / 1e9])];
  for (const t of factTexts) for (const m of t.matchAll(NUM)) pool.push(Number(m[0].replace(/,/g, "")));
  const bad: string[] = [];
  for (const m of text.matchAll(NUM)) {
    const raw = m[0].replace(/,/g, "");
    const value = Number(raw);
    const d = raw.includes(".") ? raw.length - raw.indexOf(".") - 1 : 0;
    const ok = pool.some((f) => {
      const a = Math.abs(f);
      return Math.abs(Math.round(a * 10 ** d) / 10 ** d - value) < 1e-9 || Math.abs(Math.trunc(a * 10 ** d) / 10 ** d - value) < 1e-9;
    });
    if (!ok) bad.push(m[0]);
  }
  return bad;
}

const marketFacts = (p: PerpFacts) => [
  p.markPx,
  p.change24hPct,
  p.volume24hUsd,
  p.avgDailyVolume7dUsd ?? 0,
  p.volumeVsAverage ?? 0,
  p.openInterestUsd,
  p.fundingAprPct,
  p.premiumPct,
  p.openInterestUsd > 0 ? p.volume24hUsd / p.openInterestUsd : 0,
  p.volume24hUsd > 0 ? p.openInterestUsd / p.volume24hUsd : 0,
];
const ruleFacts = [24, 7, THRESHOLDS.fundingBaselineAprPct, THRESHOLDS.bookLongAprPct, THRESHOLDS.bookShortAprPct, THRESHOLDS.minAuthors];
const sectorFacts = (s: SectorFacts | null) => (s ? [s.picks, s.picksSharing, s.peers?.perps ?? 0, s.peers?.medianChange24hPct ?? 0] : []);
const moodFacts = (m: SocialMood | null) => (m ? [m.authors, m.posts, m.counts.bullish, m.counts.bearish, m.counts.neutral] : []);

const ADVICE = /\b(buy|sell|should|recommend|we suggest you|take profit|go long|go short|entry|stop[- ]loss|target price)\b/i;
const words = (s: string) => s.trim().split(/\s+/).length;

describe("regime reading", () => {
  it("classifies move, volume, lean and turnover with the documented thresholds", () => {
    assert.equal(readRegime(perp({ change24hPct: 2.5 })).move, "up");
    assert.equal(readRegime(perp({ change24hPct: 2.49 })).move, "flat");
    assert.equal(readRegime(perp({ change24hPct: -2.5 })).move, "down");
    assert.equal(readRegime(perp({ change24hPct: -12 })).big, true);
    assert.equal(readRegime(perp({ volumeVsAverage: 2 })).volume, "spike");
    assert.equal(readRegime(perp({ volumeVsAverage: 1.6 })).volume, "high");
    assert.equal(readRegime(perp({ volumeVsAverage: 0.7 })).volume, "low");
    assert.equal(readRegime(perp({ volumeVsAverage: null })).volume, "unknown");
    assert.equal(readRegime(perp({ volume24hUsd: 300e6, openInterestUsd: 50e6 })).turnover, "churn");
    assert.equal(readRegime(perp({ volume24hUsd: 10e6, openInterestUsd: 50e6 })).turnover, "held");
    assert.equal(readRegime(perp({ fundingAprPct: 25 })).leanBy, "funding");
    assert.equal(readRegime(perp({ fundingAprPct: 12, premiumPct: 0.4 })).leanBy, "premium");
    assert.equal(readRegime(perp()).leanBy, null);
  });

  it("gives each of the nine price x positioning combinations its own reading, and strong books a stronger one", () => {
    const seen = new Map<string, RegimeKey>();
    for (const [mv, chg] of Object.entries(MOVES))
      for (const [ln, apr] of Object.entries(LEANS)) {
        const r = readRegime(perp({ change24hPct: chg, fundingAprPct: apr }));
        assert.equal(r.key, `${mv}-${ln}`);
        assert.equal(r.book.strong, false);
        const text = regimeReading(r, "ABC");
        assert.ok(!seen.has(text), `${r.key} repeats the reading of ${seen.get(text)}`);
        seen.set(text, r.key);
        assert.doesNotMatch(text, /\d/, "readings carry no numbers of their own");
        if (ln !== "balanced") {
          const strong = readRegime(perp({ change24hPct: chg, fundingAprPct: STRONG[ln as "long" | "short"] }));
          assert.equal(strong.book.strong, true);
          const st = regimeReading(strong, "ABC");
          assert.notEqual(st, text);
          assert.match(st, /heavily/);
        }
      }
    assert.equal(seen.size, 9);
  });

  it("reads the textbook setups the research describes", () => {
    const read = (o: Partial<PerpFacts>) => regimeReading(readRegime(perp(o)), "ABC");
    assert.match(read({ change24hPct: 9, fundingAprPct: 80 }), /crowded long/);
    assert.match(read({ change24hPct: 9, fundingAprPct: -45 }), /squeeze/);
    assert.match(read({ change24hPct: 9, fundingAprPct: -6 }), /short covering/);
    assert.match(read({ change24hPct: -9, fundingAprPct: 30 }), /long liquidations|longs holding/);
    assert.match(read({ change24hPct: -9, fundingAprPct: BASE_HOURLY_APR }), /longs stepping back|without a leverage build-up/);
    assert.match(read({ change24hPct: 0.5, fundingAprPct: -45 }), /crowded short|one-sided short/);
    assert.match(read({ change24hPct: 9, fundingAprPct: 12, premiumPct: 0.5 }), /premium to the oracle/);
  });

  it("formats numbers one way", () => {
    assert.equal(fmtPx(100_000), "100,000");
    assert.equal(fmtPx(60), "60");
    assert.equal(fmtPx(12.345678), "12.346");
    assert.equal(fmtPx(0.00045678), "0.0004568");
    assert.equal(countWord(3), "three");
    assert.equal(countWord(14), "14");
  });
});

describe("narrative-radar why", () => {
  const combos: { name: string; input: WhyInput }[] = [];
  const hs = [headline(3, "ABC jumps 7% as exchange lists it"), headline(4, "Analysts weigh ABC treasury plan", { source: "The Block", matchedIn: "summary" })];
  const ps = [post(5, "ABC breaking out, very bullish here 🚀", "bullish"), post(6, "ABC looks weak, dumping hard", "bearish")];
  for (const [mv, chg] of Object.entries(MOVES))
    for (const [ln, apr] of Object.entries({ ...LEANS, strongLong: STRONG.long, strongShort: STRONG.short }))
      for (const vol of [3.4, 0.5, null])
        for (const coverage of ["news", "posts", "none"] as const)
          combos.push({
            name: `${mv}/${ln}/vol ${vol}/${coverage}`,
            input: whyInput({
              market: perp({ change24hPct: chg, fundingAprPct: apr, volumeVsAverage: vol, avgDailyVolume7dUsd: vol === null ? null : 40e6 / vol }),
              headlines: coverage === "news" ? hs : [],
              headlineMatches: coverage === "news" ? 7 : 0,
              social: coverage === "none" ? { mood: mood("neutral", 0), topPosts: [] } : { mood: mood("bullish", 6), topPosts: ps },
              sector: { id: "ai", plural: "AI tokens", picksSharing: 3, picks: 5, peers: { perps: 14, medianChange24hPct: 4.2 } },
            }),
          });

  it("writes a cited, traced, bounded and deterministic text for every regime combination", () => {
    const texts = new Set<string>();
    for (const { name, input } of combos) {
      const w = narrateWhy(input);
      assert.deepEqual(narrateWhy(structuredClone(input)), w, `${name}: not deterministic`);
      assert.ok(words(w.text) <= NARRATION.maxWhyWords, `${name}: ${words(w.text)} words`);
      assert.ok(w.sentences.length >= 3, name);
      for (const s of w.sentences) assert.ok(s.cites.market || s.cites.news.length + s.cites.posts.length > 0, `${name}: uncited "${s.text}"`);
      assert.equal(w.text, w.sentences.map((s) => s.text).join(" "));
      const cited = [...input.headlines.filter((h) => w.cites.news.includes(h.index)).map((h) => h.title), ...input.social.topPosts.filter((p) => w.cites.posts.includes(p.index)).flatMap((p) => [p.text, p.author])];
      const bad = untraced(w.text, [...marketFacts(input.market), ...ruleFacts, ...sectorFacts(input.sector), ...moodFacts(input.social.mood), input.headlineMatches, input.newsHours, input.postHours], cited);
      assert.deepEqual(bad, [], `${name}: numbers not in the facts: ${bad.join(", ")} in "${w.text}"`);
      for (const i of w.cites.news) assert.ok(input.headlines.some((h) => h.index === i), `${name}: cites a headline it was not given`);
      for (const i of w.cites.posts) assert.ok(input.social.topPosts.some((p) => p.index === i), `${name}: cites a post it was not given`);
      assert.doesNotMatch(w.text, ADVICE, name);
      texts.add(w.text);
    }
    assert.equal(texts.size, combos.length, "different situations get different texts");
  });

  it("quotes the most relevant headline: named in the title, tone agreeing with the move", () => {
    const w = narrateWhy(whyInput({ market: perp({ change24hPct: 8 }), headlines: [headline(0, "Weekly market wrap", { matchedIn: "summary" }), headline(1, "ABC slides on hack fears"), headline(2, "ABC rallies to record high")], headlineMatches: 3 }));
    assert.deepEqual(w.cites.news, [2]);
    assert.match(w.text, /CoinDesk: "ABC rallies to record high"/);
    assert.match(w.text, /most relevant of 3 headlines/);
  });

  it("without a headline, sums up the crowd and quotes a post that matches its tone", () => {
    const w = narrateWhy(whyInput({ market: perp({ change24hPct: 8 }), social: { mood: mood("bearish", 7), topPosts: [post(0, "gm", "neutral"), post(1, "ABC up only, buying more", "bullish"), post(2, "ABC is dumping, team sold their bags", "bearish")] } }));
    assert.deepEqual(w.cites.posts, [2], "the crowd reads bearish, so a bullish post is not picked to fit the rise");
    assert.match(w.text, /No headline named ABC in 48 h; Bluesky posts read bearish \(10 posts, 7 authors\), for example @user2\.bsky\.social: "ABC is dumping, team sold their bags"\./);
  });

  it("never quotes bots, alert feeds, ticker lists or posts nobody engaged with", () => {
    const bots = [
      post(0, "📡 MARKET EVENT Volume Spike #ABC/USDT 4h", "bullish"),
      post(1, "Top gainer today: ABC +15.1% Live chart", "bullish"),
      post(2, "$ABC +35% $XYZ +4% $QRS +3% movers", "bullish"),
      post(3, "ABC looks really strong into the weekend", "bullish", { author: "pricebot.bsky.social" }),
      post(4, "ABC looks really strong into the weekend", "bullish", { likes: 0 }),
    ];
    assert.ok(bots.slice(0, 4).every((p) => looksAutomated(p)));
    const w = narrateWhy(whyInput({ market: perp({ change24hPct: 8 }), social: { mood: mood("bullish", 2), topPosts: bots } }));
    assert.deepEqual(w.cites.posts, []);
    assert.match(w.text, /No headline named ABC in 48 h, and only two Bluesky authors posted in 24 h, too few to read, so this rests mostly on market data\./);
    const one = narrateWhy(whyInput({ market: perp({ change24hPct: 8 }), social: { mood: mood("bullish", 2), topPosts: [...bots, post(5, "ABC treasury news looks good for holders", "bullish")] } }));
    assert.match(one.text, /too few to read; the most engaged is @user5\.bsky\.social: "ABC treasury news looks good for holders"\./);
  });

  it("says when the coin is only named in an article summary", () => {
    const w = narrateWhy(whyInput({ headlines: [headline(0, "Bitcoin ETFs snap outflow streak", { matchedIn: "summary", source: "The Block" })], headlineMatches: 1 }));
    assert.match(w.text, /One article mentions ABC only in the summary, not the headline; the closest is The Block: "Bitcoin ETFs snap outflow streak"\./);
    const b = narrateBrief({ coin: "ABC", perp: perp(), spot: null, headlines: [headline(0, "Bitcoin ETFs snap outflow streak", { matchedIn: "summary", source: "The Block" })], headlineMatches: 1, newsHours: 48, socialHours: 24, social: { mood: null, topPosts: [], sources: [] }, sector: null });
    assert.match(b.text, /No headline named ABC in 48 h; one article mentions it only in the summary, the closest being The Block: "Bitcoin ETFs snap outflow streak"\./);
  });

  it("says honestly when there is no coverage, and what the market data alone suggests", () => {
    const w = narrateWhy(whyInput({ market: perp({ change24hPct: 9, fundingAprPct: 80 }) }));
    assert.match(w.text, /No headline in 48 h named ABC and no Bluesky post in 24 h, so this rests on market data alone\./);
    assert.match(w.text, /crowded long/);
    assert.deepEqual([w.cites.news, w.cites.posts], [[], []]);
    const down = narrateWhy(whyInput({ social: { mood: null, topPosts: [] } }));
    assert.match(down.text, /Bluesky could not be searched/);
  });

  it("puts the move in its sector: clusters among the picks, sector-wide or coin-specific", () => {
    const sector = (peers: SectorFacts["peers"], picksSharing = 1): SectorFacts => ({ id: "meme", plural: "meme coins", picksSharing, picks: 5, peers });
    const t = (chg: number, s: SectorFacts) => narrateWhy(whyInput({ market: perp({ change24hPct: chg }), sector: s })).text;
    assert.match(t(9, sector({ perps: 20, medianChange24hPct: 6.1 }, 3)), /Three of the five picks are meme coins; other meme coins are up too \(median \+6\.10%, 20 perps\), which suggests a sector-wide move\./);
    assert.match(t(9, sector({ perps: 20, medianChange24hPct: 0.3 })), /Other meme coins are flat \(median \+0\.30%, 20 perps\), so the move looks specific to ABC\./);
    assert.match(t(-9, sector({ perps: 20, medianChange24hPct: 3 })), /so ABC is moving against its group/);
    assert.match(t(9, sector(null, 2)), /Two of the five picks are meme coins\./);
    assert.doesNotMatch(t(9, sector({ perps: 2, medianChange24hPct: 5 })), /meme/, "too few peers and no cluster: no sector sentence");
  });
});

describe("coin-brief text", () => {
  const longTitle = "ABC " + Array.from({ length: 40 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}`).join(" ");
  const brief = (over: Partial<BriefInput> = {}): BriefInput => ({
    coin: "ABC",
    perp: perp({ change24hPct: 9, fundingAprPct: 80, volumeVsAverage: 3.2, premiumPct: 0.18 }),
    spot: { name: "ABC/USDC", markPx: 12.36, change24hPct: 9.1, volume24hUsd: 5.5e6, marketCapUsd: 1.2e9 },
    headlines: [headline(0, "ABC rallies after exchange listing"), headline(1, "ABC treasury buys more tokens", { source: "The Block" }), headline(2, "Weekly recap", { matchedIn: "summary" })],
    headlineMatches: 3,
    newsHours: 48,
    socialHours: 24,
    social: { mood: mood("bullish", 9), topPosts: [post(0, "ABC breaking out, love it 🚀", "bullish"), post(1, "ABC overvalued, careful", "bearish")], sources: ["Bluesky"] },
    sector: { id: "ai", plural: "AI tokens", picksSharing: 1, picks: 1, peers: { perps: 12, medianChange24hPct: 2.4 } },
    ...over,
  });

  const check = (name: string, f: BriefInput) => {
    const b = narrateBrief(f);
    assert.deepEqual(narrateBrief(structuredClone(f)), b, `${name}: not deterministic`);
    assert.ok(words(b.text) <= NARRATION.maxBriefWords, `${name}: ${words(b.text)} words`);
    assert.match(b.sentences.at(-1)!.text, /^Watch/, `${name}: ends on the watch line`);
    const cited = [...f.headlines.filter((h) => b.sentences.some((s) => s.cites.news.includes(h.index))).map((h) => h.title)];
    const spot = f.spot ? [f.spot.markPx, f.spot.change24hPct, f.spot.volume24hUsd, f.spot.marketCapUsd ?? 0] : [];
    const bad = untraced(b.text, [...(f.perp ? marketFacts(f.perp) : []), ...spot, ...ruleFacts, ...sectorFacts(f.sector), ...moodFacts(f.social.mood), f.headlineMatches, f.newsHours, f.socialHours], cited);
    assert.deepEqual(bad, [], `${name}: numbers not in the facts: ${bad.join(", ")} in "${b.text}"`);
    assert.doesNotMatch(b.text, ADVICE, name);
    return b;
  };

  it("covers market, positioning, news by source, crowd and a watch line, in that order", () => {
    const b = check("full", brief());
    assert.match(b.text, /^The ABC perp is up 9\.00% in 24 h at 12\.345, on \$40\.0M of volume, 3\.2x its 7-day daily average\./);
    assert.match(b.text, /Funding is \+80\.00% a year against the 10\.95% baseline, the perp trades 0\.18% above the oracle, and open interest is \$60\.0M \(1\.5x the day's volume\)\./);
    assert.match(b.text, /3 headlines named ABC in 48 h; CoinDesk: "ABC rallies after exchange listing"\. The Block: "ABC treasury buys more tokens"\./);
    assert.match(b.text, /Bluesky posts read bullish: 12 posts from 9 authors, 9 bullish and 1 bearish\./);
    assert.match(b.text, /one-sided long/);
    assert.match(b.text, /Watch funding: easing toward the 10\.95% baseline would cool the long lean/);
    const order = ["The ABC perp", "Funding is", "headlines named", "posts read", "Watch"].map((k) => b.text.indexOf(k));
    assert.deepEqual([...order].sort((x, y) => x - y), order);
    const news = b.sentences.filter((s) => s.cites.news.length > 0);
    assert.deepEqual(news.map((s) => s.cites.news), [[0], [1]], "two headlines, two newsrooms");
    assert.equal(b.crowdVsBook, "crowded-long");
  });

  it("says when there is no news", () => {
    const b = check("no news", brief({ headlines: [], headlineMatches: 0 }));
    assert.match(b.text, /None of the tracked newsrooms named ABC in the last 48 h\./);
  });

  it("does not read a thin crowd", () => {
    const b = check("thin", brief({ social: { mood: mood("bullish", 2), topPosts: [post(0, "ABC ok", "bullish")], sources: ["Bluesky"] } }));
    assert.match(b.text, /Only two authors posted about ABC on Bluesky in 24 h, too few to read the crowd \(5 needed\)\./);
    assert.equal(b.crowd, "thin");
    assert.doesNotMatch(b.text, /diverges|matches/);
    const none = check("no social", brief({ social: { mood: null, topPosts: [], sources: [] } }));
    assert.match(none.text, /No social source could be read, so the crowd is unknown\./);
  });

  it("flags a crowd that diverges from positioning", () => {
    const b = check("divergence", brief({ perp: perp({ change24hPct: -4, fundingAprPct: -8 }), social: { mood: mood("bullish", 8), topPosts: [post(0, "ABC to the moon", "bullish")], sources: ["Bluesky", "X"] } }));
    assert.equal(b.crowdVsBook, "crowd-bullish-book-short");
    assert.match(b.text, /Bluesky and X posts read bullish/);
    assert.match(b.text, /That diverges from the book, which leans short/);
    assert.match(b.text, /Watch funding: a return above 0% a year would end the short lean/);
  });

  it("stays within 150 words with long headlines, dropping optional parts and shortening quotes first", () => {
    const many = [0, 1, 2].map((i) => headline(i, `${longTitle} ${i}`, { source: ["CoinDesk", "The Block", "Decrypt"][i]! }));
    const b = check("long", brief({ headlines: many, headlineMatches: 9 }));
    assert.ok(words(b.text) <= 150);
    assert.match(b.text, /…"/, "quotes are shortened with an ellipsis");
    assert.ok(b.sentences.some((s) => s.cites.news.length > 0), "keeps at least one headline");
    assert.ok(b.sentences.some((s) => /^Funding is/.test(s.text)), "keeps positioning");
  });

  it("handles every regime and a spot-only coin", () => {
    for (const chg of Object.values(MOVES))
      for (const apr of [...Object.values(LEANS), ...Object.values(STRONG)])
        for (const prem of [0, 0.4, -0.4]) check(`${chg}/${apr}/${prem}`, brief({ perp: perp({ change24hPct: chg, fundingAprPct: apr, premiumPct: prem }) }));
    const s = check("spot only", brief({ perp: null }));
    assert.match(s.text, /^Spot ABC\/USDC is up 9\.10% in 24 h at 12\.36/);
    assert.match(s.text, /ABC has no Hyperliquid perp, so there is no funding or open interest to read\./);
    assert.equal(s.regime, null);
  });
});

describe("sector table", () => {
  it("is dated, classifies known coins and never guesses unknown ones", () => {
    assert.match(SECTORS_AS_OF, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Object.keys(COIN_SECTORS).length >= 150);
    assert.deepEqual(sectorOf("BTC"), { sector: "bitcoin", ecosystem: null });
    assert.equal(sectorOf("HYPE").ecosystem, "hyperliquid");
    assert.equal(sectorOf("$wif").sector, "meme");
    assert.equal(sectorOf("PEPE").sector, "meme", "the 1000x contract kPEPE");
    assert.equal(sectorOf("TAO").sector, "ai");
    assert.deepEqual(sectorOf("NOTACOIN"), { sector: "unclassified", ecosystem: null });
  });

  it("groups picks by sector or ecosystem and measures the other liquid perps of the group", () => {
    const universe = [
      { coin: "WIF", change24hPct: 10 },
      { coin: "kBONK", change24hPct: 8 },
      { coin: "POPCAT", change24hPct: 6 },
      { coin: "kPEPE", change24hPct: 2 },
      { coin: "BTC", change24hPct: 1 },
    ];
    assert.deepEqual(groupPeers("WIF", "meme", universe), { perps: 3, medianChange24hPct: 6 });
    const [wif, bonk, btc] = sectorContext(["WIF", "kBONK", "BTC"], universe);
    assert.equal(wif!.focus?.picksSharing, 2);
    assert.equal(bonk!.focus?.plural, wif!.focus?.plural);
    assert.equal(btc!.focus?.id, "bitcoin");
    assert.equal(sectorContext(["NOTACOIN"], universe)[0]!.focus, null);
  });
});

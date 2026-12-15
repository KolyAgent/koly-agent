import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SkillError } from "../src/types.ts";
import { capSentences, checkCites, checkSentences, unsupportedNumbers } from "../src/agents/pheme/cite.ts";
import { bareTickerCounts, coinMatcher, textTicker } from "../src/agents/pheme/coins.ts";
import { parseFeed } from "../src/agents/pheme/feeds.ts";
import { averageDailyVolume, BASE_FUNDING_APR_PCT, findPerp, findSpot, marketCapOf, parsePerps, parseSpot, usd } from "../src/agents/pheme/markets.ts";
import { scoreText } from "../src/agents/pheme/mood.ts";
import { cleanLink, loadFeeds, matchHeadlines } from "../src/agents/pheme/news.ts";
import { authorMood, collectSocial, topByEngagement, type ScoredPost } from "../src/agents/pheme/social.ts";
import { BSKY, bskyPost, bskyRoute, ctxWith, dailyCandles, feedRoutes, fakeNet, hoursAgo, metaAndAssetCtxs, NOW, rss, rssItem, spotMetaAndAssetCtxs } from "./pheme-fakes.ts";

describe("Hyperliquid parsing", () => {
  const raw = metaAndAssetCtxs([
    { name: "BTC", markPx: 100_000, prevDayPx: 98_000, volume: 2e9, oiUsd: 2.1e9 },
    { name: "MATIC", markPx: 0.37, prevDayPx: 0.37, volume: 0, oiUsd: 0, delisted: true },
    { name: "HYPE", markPx: 62.5, prevDayPx: 50, volume: 180e6, oiUsd: 1.1e9, funding: 0.0001, premium: -0.0025 },
    { name: "kPEPE", markPx: 0.01, prevDayPx: 0.01, volume: 5e6, oiUsd: 20e6 },
  ]);

  it("skips delisted perps and computes change, OI in USD, funding APR and premium", () => {
    const perps = parsePerps(raw);
    assert.deepEqual(perps.map((p) => p.coin), ["BTC", "HYPE", "kPEPE"]);
    const hype = perps.find((p) => p.coin === "HYPE")!;
    assert.equal(hype.change24hPct, 25);
    assert.equal(hype.openInterestUsd, 1.1e9);
    assert.equal(hype.fundingAprPct, 87.6); // 0.0001 per hour x 8760
    assert.equal(hype.fundingHourlyPct, 0.01);
    assert.equal(hype.premiumPct, -0.25);
    assert.equal(hype.volumeToOi, 0.16);
    assert.equal(Math.round(BASE_FUNDING_APR_PCT * 100) / 100, 10.95);
  });

  it("rejects an answer of the wrong shape as upstream_unavailable", () => {
    assert.throws(() => parsePerps({ universe: [] }), (e: unknown) => e instanceof SkillError && e.code === "upstream_unavailable");
    assert.throws(() => parsePerps([{ universe: [] }, []]), (e: unknown) => e instanceof SkillError && e.code === "upstream_unavailable");
  });

  it("finds perps by any spelling, including 1000x contracts", () => {
    const perps = parsePerps(raw);
    assert.equal(findPerp(perps, "$hype")?.coin, "HYPE");
    assert.equal(findPerp(perps, "PEPE")?.coin, "kPEPE");
    assert.equal(findPerp(perps, "kpepe")?.coin, "kPEPE");
    assert.equal(findPerp(perps, "MATIC"), null); // delisted
  });

  it("joins spot contexts by coin, not by position, and prefers the USDC pair with most volume", () => {
    const spot = parseSpot(
      spotMetaAndAssetCtxs([
        { pair: "@207", base: "HYPE", quote: "USDT0", fullName: "Hyperliquid", markPx: 62.7, volume: 50e6 },
        { pair: "@107", base: "HYPE", fullName: "Hyperliquid", markPx: 62.6, prevDayPx: 60, volume: 22e6, circ: 300e6 },
        { pair: "@142", base: "UBTC", fullName: "Unit Bitcoin", markPx: 100_100, volume: 22e6 },
      ]),
    );
    assert.equal(spot.length, 3);
    const hype = findSpot(spot, "hype")!;
    assert.equal(hype.pair, "@107");
    assert.equal(hype.quote, "USDC");
    assert.equal(hype.markPx, 62.6);
    assert.equal(hype.marketCapUsd, 62.6 * 300e6);
    assert.equal(hype.baseFullName, "Hyperliquid");
    assert.equal(findSpot(spot, "BTC")?.pair, "@142"); // Unit token stands in
    assert.equal(findSpot(spot, "ETH"), null);
  });

  it("averages the 7 complete days before today and ignores the open candle", () => {
    assert.equal(averageDailyVolume(dailyCandles("X", 4e6), NOW), 4e6);
    assert.equal(averageDailyVolume(dailyCandles("X", 4e6, 2), NOW), null); // fewer than 3 days
    assert.equal(averageDailyVolume(null, NOW), null);
  });

  it("formats dollars compactly", () => {
    assert.equal(usd(1.16e9), "$1.16B");
    assert.equal(usd(183_306_102), "$183.3M");
    assert.equal(usd(45_600), "$45.6K");
  });
});

describe("coin matching", () => {
  it("matches HYPE by cashtag, capital ticker or name, not the English word", () => {
    const m = coinMatcher("HYPE");
    assert.ok(m.test("HYPE rallies 10%"));
    assert.ok(m.test("why $hype keeps going"));
    assert.ok(m.test("Hyperliquid volume hits a record"));
    assert.ok(!m.test("The AI hype cycle is over"));
    assert.ok(!m.test("HYPEs and hopes"));
    assert.ok(!m.test("hyperlink rot"));
    const mon = coinMatcher("MON");
    assert.ok(mon.test("Monad mainnet traffic grows"));
    assert.ok(!mon.test("isn't it funny how we have to ask which monad"));
    assert.deepEqual(m.searchQueries, ["Hyperliquid", "HYPE"]);
  });

  it("treats word-like tickers as cashtag or name only", () => {
    const mon = coinMatcher("MON");
    assert.ok(!bareTickerCounts("MON"));
    assert.ok(!mon.test("Reopened after roadworks, reported MON 14 Dec"));
    assert.ok(mon.test("$MON up 8% after the Monad upgrade"));
    assert.ok(mon.test("Monad mainnet traffic grows"));
    assert.deepEqual(mon.searchQueries, ["Monad"]);
    const trump = coinMatcher("TRUMP");
    assert.ok(!trump.test("TRUMP SAYS TARIFFS ARE BACK"));
    assert.ok(trump.test("$TRUMP memecoin unlock"));
    assert.deepEqual(trump.searchQueries, ["TRUMP"]); // no name: search the ticker, filter by cashtag
  });

  it("uses the plain ticker for 1000x contracts and run-time names", () => {
    assert.equal(textTicker("kPEPE"), "PEPE");
    assert.equal(textTicker("KAITO"), "KAITO");
    const pepe = coinMatcher("kPEPE");
    assert.ok(pepe.test("PEPE whales are back"));
    assert.ok(!pepe.test("kPEPE"));
    const hfun = coinMatcher("HFUN", ["Hypurr Fun"]);
    assert.ok(hfun.test("Hypurr Fun ships a new feature"));
  });

  it("matches whole words only", () => {
    const btc = coinMatcher("BTC");
    assert.ok(btc.test("Bitcoin's dominance climbs"));
    assert.ok(!btc.test("WBTC supply on Ethereum"));
    assert.ok(!btc.test("UBTC listed"));
  });
});

describe("news", () => {
  it("parses RSS items and strips tracking parameters", () => {
    const items = parseFeed(rss(rssItem({ title: "Hyperliquid &amp; friends", link: "https://ex.com/a?utm_source=rss&id=3", date: hoursAgo(2), desc: "<p>Big <b>news</b></p>", cats: ["DeFi"] })));
    assert.equal(items.length, 1);
    assert.equal(items[0]!.title, "Hyperliquid & friends");
    assert.equal(cleanLink(items[0]!.url), "https://ex.com/a?id=3");
  });

  it("matches title or summary, never the body, inside the window, without duplicates", async () => {
    const feed0 = [
      rssItem({ title: "HYPE climbs as volumes jump", link: "https://a.test/1", date: hoursAgo(2) }),
      rssItem({ title: "Perp DEX roundup", link: "https://a.test/2", date: hoursAgo(3), desc: "Hyperliquid led the week." }),
      rssItem({ title: "Market wrap", link: "https://a.test/3", date: hoursAgo(1), body: "Hyperliquid was mentioned only in the body." }),
      rssItem({ title: "HYPE old story", link: "https://a.test/4", date: hoursAgo(60) }),
    ].join("");
    const feed1 = rssItem({ title: "HYPE climbs as volumes jump", link: "https://b.test/copy", date: hoursAgo(2) });
    const ctx = ctxWith(fakeNet(feedRoutes([feed0, feed1, new Error("HTTP 503")])));
    const loaded = await loadFeeds(ctx);
    assert.equal(loaded.sources.filter((s) => !s.ok).length, 1);
    assert.match(loaded.sources.find((s) => !s.ok)!.detail!, /503/);
    const m = matchHeadlines(loaded, coinMatcher("HYPE"), { sinceHours: 48, limit: 10, nowMs: NOW });
    assert.deepEqual(m.items.map((h) => [h.title, h.matchedIn]), [["HYPE climbs as volumes jump", "title"], ["Perp DEX roundup", "summary"]]);
    assert.equal(m.total, 2);
  });
});

describe("mood and social", () => {
  it("scores crypto slang and negation", () => {
    assert.equal(scoreText("HYPE breaking out, new ATH incoming 🚀").label, "bullish");
    assert.equal(scoreText("Got rekt, this is a rug pull").label, "bearish");
    assert.equal(scoreText("Not bullish at all").label, "bearish");
  });

  it("weighs each author once", () => {
    const mk = (author: string, score: number): ScoredPost => ({ source: "bluesky", id: `${author}${score}${Math.random()}`, text: "", url: "", author, createdAt: null, likes: 0, reposts: 0, replies: 0, score, label: score > 0.15 ? "bullish" : score < -0.15 ? "bearish" : "neutral", confidence: 0.8 });
    const bot = Array.from({ length: 10 }, () => mk("bot", 0.9));
    const mood = authorMood([...bot, mk("a", -0.6), mk("b", -0.6)]);
    assert.equal(mood.authors, 3);
    assert.equal(mood.posts, 12);
    assert.ok(mood.score < 0, `one bot with ten posts must not outweigh two people: ${mood.score}`);
    assert.equal(topByEngagement([...bot, mk("a", 0)], 5).filter((p) => p.author === "bot").length, 2);
  });

  it("keeps only posts that name the coin and reports a failing source", async () => {
    const net = fakeNet({}, {
      [BSKY]: bskyRoute({
        Hyperliquid: [bskyPost({ text: "Hyperliquid volumes look strong", author: "a" }), bskyPost({ text: "the AI hype is unreal", author: "b" })],
        HYPE: new Error("HTTP 500"),
      }),
    });
    const s = await collectSocial(coinMatcher("HYPE"), { hours: 24, limit: 50, useX: true }, ctxWith(net));
    assert.equal(s.posts.length, 1);
    assert.equal(s.available, true);
    assert.deepEqual(s.sources.map((x) => [x.name, x.ok]), [["Bluesky", true], ["X (via xAI)", false]]);
    assert.match(s.sources[1]!.detail!, /not configured/);
    const since = new URL(net.jsonCalls[0]!.url).searchParams.get("since");
    assert.equal(since, hoursAgo(24).toISOString());
  });

  it("says Bluesky is down when every search fails", async () => {
    const s = await collectSocial(coinMatcher("HYPE"), { hours: 24, limit: 50, useX: false }, ctxWith(fakeNet({}, { [BSKY]: new Error("HTTP 502") })));
    assert.equal(s.available, false);
    assert.equal(s.sources[0]!.ok, false);
  });
});

describe("citation checks", () => {
  it("keeps only cited indices that exist", () => {
    assert.deepEqual(checkCites([0, 2, 2, 7, -1, 1.5], new Set([0, 1, 2])), { kept: [0, 2], dropped: 3 });
  });

  it("finds numbers the material does not contain, allowing rounding", () => {
    assert.deepEqual(unsupportedNumbers("HYPE rose 8.7% to 62.66", "markPx 62.658, change +8.69%"), []);
    assert.deepEqual(unsupportedNumbers("HYPE rose 15% on 3 listings", "change +8.69%"), [15]);
    assert.deepEqual(unsupportedNumbers("Volume hit $183 million", "volume $183.3M"), []);
  });

  it("drops uncited sentences, bad citations and invented numbers", () => {
    const news = new Map([[0, "Hyperliquid volume jumps 40% on ETF talk"]]);
    const posts = new Map([[3, "HYPE looking strong"]]);
    const r = checkSentences(
      [
        { text: "CoinDesk reports volume up 40%.", news: [0], posts: [] },
        { text: "No source for this.", news: [], posts: [] },
        { text: "Posters expect 300% gains.", news: [], posts: [3] },
        { text: "Funding sits at 87.6% a year.", news: [], posts: [], market: true },
        { text: "Points to a missing item.", news: [9], posts: [] },
      ],
      news,
      posts,
      "funding +87.60% a year",
    );
    assert.deepEqual(r.kept.map((s) => s.text), ["CoinDesk reports volume up 40%.", "Funding sits at 87.6% a year."]);
    assert.equal(r.droppedSentences, 3);
    assert.equal(r.droppedCites, 1);
  });

  it("caps whole sentences by word count", () => {
    const s = [{ text: "one two three" }, { text: "four five" }, { text: "six seven eight" }];
    assert.deepEqual(capSentences(s, 6).map((x) => x.text), ["one two three", "four five"]);
  });
});

describe("spot market cap", () => {
  it("withholds the market cap of Unit bridge tokens, placeholder supplies and idle pairs, and labels the rest", () => {
    // Live on 2026-12-15: UBTC reported a circulating supply of 21,000,000 (the bridge's genesis mint) at $46,481,
    // which made a "market cap" of about $976B.
    const spot = parseSpot(
      spotMetaAndAssetCtxs([
        { pair: "@142", base: "UBTC", fullName: "Unit Bitcoin", markPx: 46_481, volume: 27e6, circ: 20_999_999.996592734 },
        { pair: "@107", base: "HYPE", fullName: "Hyperliquid", markPx: 62.165, volume: 28.9e6, circ: 300_600_414.08 },
        { pair: "@166", base: "USDT0", markPx: 0.99937, volume: 325_536, circ: 184_467_440_736.92 },
        { pair: "@300", base: "IDLE", markPx: 620, volume: 0, circ: 10e6 },
      ]),
    );
    const by = (b: string) => spot.find((x) => x.base === b)!;
    assert.equal(by("UBTC").marketCapUsd, null);
    assert.equal(by("UBTC").marketCapBasis, null);
    assert.match(by("UBTC").marketCapNote!, /^UBTC is a Unit bridge token: Hyperliquid counts the 21,000,000 UBTC the bridge minted up front as circulating/);
    assert.equal(by("UBTC").circulatingSupply, 20_999_999.996592734, "the raw supply is still reported");
    assert.equal(by("HYPE").marketCapUsd, Math.round(300_600_414.08 * 62.165));
    assert.equal(by("HYPE").marketCapBasis, "hyperliquid-circulating-supply");
    assert.equal(by("HYPE").marketCapNote, null);
    assert.equal(by("USDT0").marketCapUsd, null);
    assert.match(by("USDT0").marketCapNote!, /64-bit maximum/);
    assert.equal(by("IDLE").marketCapUsd, null);
    assert.match(by("IDLE").marketCapNote!, /traded under \$1,000 in 24 h/);
  });

  it("gives no note when there is no supply figure at all", () => {
    assert.deepEqual(marketCapOf({ base: "X", baseFullName: null, weiDecimals: 8, circulatingSupply: null, markPx: 1, volume24hUsd: 1e6 }), { marketCapUsd: null, marketCapBasis: null, marketCapNote: null });
    assert.equal(marketCapOf({ base: "X", baseFullName: null, weiDecimals: null, circulatingSupply: 100, markPx: 2, volume24hUsd: 1000 }).marketCapUsd, 200);
  });
});

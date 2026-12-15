import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inputJsonSchema, runSkill } from "../src/runtime.ts";
import type { SkillDef } from "../src/types.ts";
import { pheme } from "../src/agents/pheme/index.ts";
import { coinBrief, type CoinBriefResult } from "../src/agents/pheme/coin-brief.ts";
import { crowdBookReading, crowdStance, crowdVsBook, labelFor, readBook, THRESHOLDS, type CrowdVsBookResult } from "../src/agents/pheme/crowd-vs-book.ts";
import { ADVICE, assertNumbersTrace, sentences } from "./metron-fakes.ts";
import { fundingScore, moveScore, narrativeRadar, passesFloor, shortlist, turnoverProxy, volumeScore, type RadarResult } from "../src/agents/pheme/narrative-radar.ts";
import { parsePerps } from "../src/agents/pheme/markets.ts";
import type { SocialMood } from "../src/agents/pheme/social.ts";
import { BSKY, bskyPost, bskyRoute, dailyCandles, deps, fakeChains, feedRoutes, fakeNet, hoursAgo, metaAndAssetCtxs, rssItem, spotMetaAndAssetCtxs, type PerpSpec } from "./pheme-fakes.ts";

const PERPS: PerpSpec[] = [
  { name: "BTC", markPx: 100_000, prevDayPx: 99_000, volume: 2e9, oiUsd: 2e9 }, // quiet giant
  { name: "HYPE", markPx: 60, prevDayPx: 50, volume: 200e6, oiUsd: 1e9, funding: 0.00008 }, // +20%, funding 70% APR
  { name: "ZEC", markPx: 400, prevDayPx: 396, volume: 70e6, oiUsd: 180e6, funding: -0.00005 }, // volume spike, -43.8% APR
  { name: "TRUMP", markPx: 8, prevDayPx: 7.36, volume: 10e6, oiUsd: 10e6 }, // +8.7%
  { name: "TINY", markPx: 1, prevDayPx: 0.5, volume: 50_000, oiUsd: 20_000 }, // +100% but under the floor
  { name: "OLD", markPx: 1, prevDayPx: 1, volume: 0, oiUsd: 0, delisted: true },
];

const candles = (body: Record<string, unknown>) => {
  const coin = (body.req as { coin: string }).coin;
  const avg: Record<string, number> = { BTC: 2e9, HYPE: 200e6, ZEC: 14e6, TRUMP: 10e6 };
  if (!(coin in avg)) throw new Error("unknown coin");
  return dailyCandles(coin, avg[coin]!);
};

const hl = (over: Record<string, unknown> = {}) => fakeChains({ metaAndAssetCtxs: metaAndAssetCtxs(PERPS), spotMetaAndAssetCtxs: spotMetaAndAssetCtxs([{ pair: "@107", base: "HYPE", fullName: "Hyperliquid", markPx: 60.1, prevDayPx: 50, volume: 22e6, circ: 300e6 }]), candleSnapshot: candles, ...over });

const FEED0 = [
  rssItem({ title: "Hyperliquid's HYPE jumps 20% after buyback news", link: "https://news.test/hype-1", date: hoursAgo(3), desc: "The Assistance Fund bought more HYPE." }),
  rssItem({ title: "Zcash rallies as privacy coins return", link: "https://news.test/zec-1", date: hoursAgo(5) }),
  rssItem({ title: "Trump speaks on tariffs", link: "https://news.test/politics", date: hoursAgo(2) }), // not about the TRUMP perp
].join("");

const BSKY_ROUTES = {
  Hyperliquid: [bskyPost({ text: "Hyperliquid buyback is bullish, HYPE breaking out 🚀", author: "alice", likes: 30 }), bskyPost({ text: "HYPE to the moon", author: "bob", likes: 5 })],
  HYPE: [bskyPost({ text: "the AI hype is fading", author: "carol" })],
  Zcash: [bskyPost({ text: "Zcash looks strong, ZEC rally", author: "dan" })],
  ZEC: [],
  TRUMP: [bskyPost({ text: "Trump at the summit today", author: "eve" })],
};

const net = (feeds: (string | Error)[] = [FEED0], bsky: Record<string, unknown[] | Error> = BSKY_ROUTES) => fakeNet(feedRoutes(feeds), { [BSKY]: bskyRoute(bsky) });

describe("pheme agent definition", () => {
  it("has exactly the three skills, valid examples and strict inputs", () => {
    assert.deepEqual(pheme.skills.map((s) => s.id), ["pheme/narrative-radar", "pheme/coin-brief", "pheme/crowd-vs-book"]);
    assert.deepEqual(pheme.skills.map((s) => s.priceUsd), ["0.02", "0.03", "0.01"]);
    for (const s of pheme.skills as SkillDef[]) {
      assert.equal(s.agent, "pheme");
      assert.ok(s.input.safeParse(s.example).success, `${s.id} example`);
      assert.ok(!s.input.safeParse({ ...(s.example as object), extra: 1 }).success, `${s.id} must be strict`);
      assert.ok(s.timeoutMs && s.timeoutMs <= 60_000);
      const schema = inputJsonSchema(s) as { properties: Record<string, { description?: string }> };
      for (const [k, v] of Object.entries(schema.properties)) assert.ok(v.description, `${s.id}.${k} needs a description`);
    }
    const copy = [pheme.tagline, pheme.description, ...pheme.skills.flatMap((s) => [s.summary, s.description])].join(" ");
    assert.doesNotMatch(copy, /AI-powered|revolutionary|cutting-edge|seamless|—/i);
    assert.doesNotMatch(copy, /\bwith a model\b|\bthe model\b|\bClaude\b|where a model is used/i, "no skill says it uses a model");
    for (const s of [narrativeRadar, coinBrief]) assert.match(s.description, /fixed rules, not a model/);
  });

  it("rejects malformed coins", () => {
    assert.ok(!coinBrief.input.safeParse({ coin: "HY PE" }).success);
    assert.ok(!coinBrief.input.safeParse({ coin: "" }).success);
    assert.ok(coinBrief.input.safeParse({ coin: "$hype" }).success);
  });
});

describe("narrative radar scoring", () => {
  it("scores each part with its documented unit and cap", () => {
    assert.equal(moveScore(5), 1);
    assert.equal(moveScore(-30), 4);
    assert.deepEqual(volumeScore(30e6, 10e6, 1), { score: 2, ratio: 3, proxy: false });
    assert.deepEqual(volumeScore(500e6, 10e6, 1), { score: 4, ratio: 50, proxy: false });
    assert.deepEqual(volumeScore(5e6, null, 6), { score: 2, ratio: null, proxy: true });
    assert.equal(turnoverProxy(1), 0);
    assert.equal(fundingScore(10.95), 0);
    assert.equal(fundingScore(60.95), 1);
    assert.equal(fundingScore(-500), 3);
  });

  it("applies the liquidity floor and shortlists by move, funding and turnover", () => {
    const perps = parsePerps(metaAndAssetCtxs(PERPS));
    const liquid = perps.filter((p) => passesFloor(p, 2e6, 1e6));
    assert.deepEqual(liquid.map((p) => p.coin), ["BTC", "HYPE", "ZEC", "TRUMP"]);
    assert.deepEqual(shortlist(liquid, 2).map((p) => p.coin), ["HYPE", "TRUMP"]);
  });
});

describe("pheme/narrative-radar", () => {
  it("ranks liquid perps and attaches matching headlines and Bluesky mood", async () => {
    const r = await runSkill(narrativeRadar, { limit: 3 }, deps(net(), hl()));
    assert.ok(r.ok, JSON.stringify(r));
    const o = r.output as RadarResult;
    // ZEC: 1% move (0.2) + volume 5x its average (4) + funding -43.8% a year (1.1) = 5.3; HYPE: 20% move (4) + funding 70% (1.18).
    assert.deepEqual(o.picks.map((p) => [p.coin, p.score]), [["ZEC", 5.3], ["HYPE", 5.18], ["TRUMP", 1.74]]);
    assert.deepEqual(o.scanned, { livePerps: 5, passedFloor: 4, shortlisted: 4 });
    const [zec, hype, trump] = o.picks as [RadarResult["picks"][0], RadarResult["picks"][0], RadarResult["picks"][0]];
    assert.deepEqual(hype.scoreParts, { move: 4, volume: 0, funding: 1.18 });
    assert.ok(hype.reasons.some((x) => /up 20\.00% in 24 h/.test(x)));
    assert.ok(hype.reasons.some((x) => /longs pay shorts/.test(x)));
    assert.equal(zec.market.volumeVsAverage, 5);
    assert.ok(zec.reasons.some((x) => /5\.0x its 7-day daily average/.test(x)));
    assert.ok(zec.reasons.some((x) => /shorts pay longs/.test(x)));
    assert.deepEqual(hype.headlines.map((h) => h.url), ["https://news.test/hype-1"]);
    assert.equal(trump.headlines.length, 0, "a headline about the person is not about the TRUMP perp");
    assert.equal(hype.social.mood?.authors, 2);
    assert.equal(hype.social.mood?.label, "bullish");
    assert.equal(trump.social.mood?.posts, 0);
    assert.equal(o.basis, "rules");
    assert.ok(o.notes.some((n) => /fixed rules, not a model/.test(n)));
    assert.ok(o.sources.every((s) => s.ok));
    // Every pick gets a rule-written "why", citing its own items only.
    assert.match(hype.why.text, /^HYPE (is up|rose) 20\.00% in 24 h on volume near its 7-day average \(1\.0x\), with funding at \+70\.08% a year\./);
    assert.match(hype.why.text, /crowded long/);
    assert.match(hype.why.text, /CoinDesk: "Hyperliquid's HYPE jumps 20% after buyback news"/);
    assert.deepEqual(hype.why.cites, { news: [1], posts: [], market: true });
    assert.equal(hype.why.regime, "up-long");
    assert.match(zec.why.text, /^ZEC is little changed in 24 h \(\+1\.01%\) on 5\.0x its 7-day average volume, with funding at -43\.80% a year\./);
    assert.deepEqual(zec.why.cites.news, [0]);
    assert.match(trump.why.text, /No headline in 48 h named TRUMP and no Bluesky post in 24 h, so this rests on market data alone\./);
    for (const p of o.picks) {
      assert.ok(p.why.sentences.length >= 3);
      assert.ok(p.why.cites.news.every((i) => p.headlines.some((h) => h.index === i)));
      assert.ok(p.why.cites.posts.every((i) => p.social.topPosts.some((x) => x.index === i)));
    }
    assert.equal(hype.sector.ecosystem, "hyperliquid");
    assert.equal(zec.sector.sector, "privacy");
    assert.equal(trump.sector.sector, "meme");
  });

  it("answers without the failed sources and says so", async () => {
    const r = await runSkill(narrativeRadar, { limit: 2 }, deps(net([new Error("HTTP 503"), new Error("x"), new Error("x"), new Error("x"), new Error("x"), new Error("x")], { Hyperliquid: new Error("down"), HYPE: new Error("down"), TRUMP: new Error("down") }), hl({ candleSnapshot: new Error("rate limited") })));
    assert.ok(r.ok, JSON.stringify(r));
    const o = r.output as RadarResult;
    assert.equal(o.picks.length, 2);
    assert.ok(o.picks.every((p) => p.headlines.length === 0));
    assert.equal(o.picks[0]!.social.mood, null);
    assert.ok(o.notes.some((n) => /turnover proxy/.test(n)));
    assert.ok(o.notes.some((n) => /No news feed/.test(n)));
    assert.ok(o.sources.find((s) => s.name.startsWith("Hyperliquid daily candles"))!.ok === false);
    assert.ok(o.sources.filter((s) => !s.ok).length >= 7);
  });

  it("fails as upstream_unavailable when Hyperliquid is down", async () => {
    const r = await runSkill(narrativeRadar, { limit: 2 }, deps(net(), hl({ metaAndAssetCtxs: new Error("HTTP 502") })));
    assert.ok(!r.ok);
    assert.equal(r.error.code, "upstream_unavailable");
  });

  it("writes the same text for the same input", async () => {
    const r = await runSkill(narrativeRadar, { limit: 3 }, deps(net(), hl()));
    assert.ok(r.ok, JSON.stringify(r));
    const again = await runSkill(narrativeRadar, { limit: 3 }, deps(net(), hl()));
    assert.ok(again.ok);
    assert.deepEqual((again.output as RadarResult).picks.map((p) => p.why.text), (r.output as RadarResult).picks.map((p) => p.why.text), "same input, same text");
  });
});

describe("pheme/coin-brief", () => {
  it("returns perp and spot numbers, headlines, mood and a rule-written brief", async () => {
    const r = await runSkill(coinBrief, { coin: "$hype" }, deps(net(), hl()));
    assert.ok(r.ok, JSON.stringify(r));
    const o = r.output as CoinBriefResult;
    assert.equal(o.coin, "HYPE");
    assert.equal(o.market.perp?.fundingAprPct, 70.08);
    assert.equal(o.market.perp?.fundingBaselineAprPct, 10.95);
    assert.equal(o.market.spot?.name, "HYPE/USDC");
    assert.equal(o.market.spot?.marketCapUsd, 60.1 * 300e6);
    assert.equal(o.headlines.length, 1);
    assert.equal(o.social.mood?.authors, 2);
    assert.equal(o.market.perp?.avgDailyVolume7dUsd, 200e6);
    assert.equal(o.market.perp?.volumeVsAverage, 1);
    assert.equal(o.basis, "rules");
    assert.match(o.brief.text, /^The HYPE perp (is up|rose) 20\.00% in 24 h at 60, on \$200\.0M of volume, 1\.0x its 7-day daily average\./);
    assert.match(o.brief.text, /Funding is \+70\.08% a year against the 10\.95% baseline, and open interest is \$1\.00B \(5\.0x the day's volume\)\./);
    assert.match(o.brief.text, /One headline named HYPE in 48 h; CoinDesk: "Hyperliquid's HYPE jumps 20% after buyback news"\./);
    assert.match(o.brief.text, /Only two authors posted about HYPE on Bluesky in 24 h, too few to read the crowd \(5 needed\)\./);
    assert.match(o.brief.text, /Watch funding:/);
    assert.ok(o.brief.text.split(/\s+/).length <= 150);
    assert.equal(o.brief.text, o.brief.sentences.map((s) => s.text).join(" "));
    assert.deepEqual(o.brief.sentences.filter((s) => s.cites.news.length > 0).map((s) => s.cites.news), [[0]]);
    assert.equal(o.brief.regime, "up-long");
    assert.equal(o.brief.crowd, "thin");
    assert.equal(o.sector.ecosystem, "hyperliquid");
    assert.deepEqual(o.sources.find((s) => s.name === "X (via xAI)"), { name: "X (via xAI)", ok: false, detail: "not configured (no xAI key)" });
  });

  it("still writes the brief when candles are down", async () => {
    const r = await runSkill(coinBrief, { coin: "ZEC" }, deps(net(), hl({ candleSnapshot: new Error("rate limited") })));
    assert.ok(r.ok, JSON.stringify(r));
    const o = r.output as CoinBriefResult;
    assert.equal(o.market.perp?.volumeVsAverage, null);
    assert.ok(o.sources.some((s) => s.name.startsWith("Hyperliquid daily candles") && !s.ok));
    assert.match(o.brief.text, /^The ZEC perp is little changed in 24 h \(\+1\.01%\) at 400, on \$70\.0M of volume\./);
    assert.match(o.brief.text, /Shorts are paying heavily/);
    assert.match(o.brief.text, /CoinDesk: "Zcash rallies as privacy coins return"/);
    assert.match(o.brief.text, /Watch funding: a return above 0% a year would end the short lean/);
  });

  it("answers for a perp when spot data is down, and says so", async () => {
    const r = await runSkill(coinBrief, { coin: "ZEC" }, deps(net(), hl({ spotMetaAndAssetCtxs: new Error("HTTP 500") })));
    assert.ok(r.ok, JSON.stringify(r));
    const o = r.output as CoinBriefResult;
    assert.equal(o.market.spot, null);
    assert.ok(o.sources.some((s) => s.name.startsWith("Hyperliquid spot") && !s.ok));
    assert.ok(o.notes.some((n) => /could be read right now/.test(n)));
  });

  it("returns not_found for a coin Hyperliquid does not list", async () => {
    const r = await runSkill(coinBrief, { coin: "NOPE" }, deps(net(), hl()));
    assert.ok(!r.ok);
    assert.equal(r.error.code, "not_found");
  });

  it("does not claim not_found when part of the market data is missing", async () => {
    const r = await runSkill(coinBrief, { coin: "NOPE" }, deps(net(), hl({ spotMetaAndAssetCtxs: new Error("down") })));
    assert.ok(!r.ok);
    assert.equal(r.error.code, "upstream_unavailable");
  });
});

describe("crowd vs book rules", () => {
  const mood = (score: number, authors: number): SocialMood => ({ score, authors, posts: authors, label: "neutral", counts: { bullish: 0, neutral: 0, bearish: 0 } });
  const book = (fundingAprPct: number, premiumPct = 0, openInterestUsd = 10e6, volume24hUsd = 10e6) => readBook({ fundingAprPct, premiumPct, openInterestUsd, volume24hUsd });

  it("reads the crowd with a minimum of authors", () => {
    assert.equal(crowdStance(null), "thin");
    assert.equal(crowdStance(mood(0.8, THRESHOLDS.minAuthors - 1)), "thin");
    assert.equal(crowdStance(mood(0.15, 5)), "bullish");
    assert.equal(crowdStance(mood(-0.15, 5)), "bearish");
    assert.equal(crowdStance(mood(0.1, 50)), "neutral");
  });

  it("reads the book from funding, then premium, then held open interest", () => {
    assert.deepEqual([book(10.95).lean, book(10.95).strong], ["balanced", false]);
    assert.deepEqual([book(25).lean, book(25).strong], ["long", false]);
    assert.deepEqual([book(55).lean, book(55).strong], ["long", true]);
    assert.deepEqual([book(-5).lean, book(-5).strong], ["short", false]);
    assert.deepEqual([book(-25).lean, book(-25).strong], ["short", true]);
    assert.equal(book(5, 0.3).lean, "long");
    assert.equal(book(5, -0.3).lean, "short");
    assert.equal(book(25, 0.15, 30e6, 5e6).strong, true); // OI 6x volume, above $5M, premium agrees
    assert.equal(book(25, 0, 30e6, 5e6).strong, false); // held, but the premium does not confirm the lean
    assert.equal(book(-5, -0.15, 30e6, 5e6).strong, true);
    assert.equal(book(25, 0.15, 3e6, 0.5e6).strong, false); // held but too small
  });

  it("maps every crowd and book combination to one label", () => {
    const L = (c: Parameters<typeof labelFor>[0], f: number) => labelFor(c, book(f));
    assert.equal(L("bullish", 25), "aligned");
    assert.equal(L("bullish", 80), "crowded-long");
    assert.equal(L("bearish", -5), "aligned");
    assert.equal(L("bearish", -40), "crowded-short");
    assert.equal(L("bullish", -5), "crowd-bullish-book-short");
    assert.equal(L("bearish", 30), "crowd-bearish-book-long");
    assert.equal(L("bullish", 10.95), "crowd-bullish-book-flat");
    assert.equal(L("bearish", 10.95), "crowd-bearish-book-flat");
    assert.equal(L("neutral", 30), "book-long-crowd-quiet");
    assert.equal(L("thin", -5), "book-short-crowd-quiet");
    assert.equal(L("thin", 10.95), "no-signal");
  });
});

describe("pheme/crowd-vs-book", () => {
  const bullishCrowd = Object.fromEntries([
    ["Hyperliquid", ["a", "b", "c", "d", "e", "f"].map((a) => bskyPost({ text: `HYPE is bullish, breaking out to new highs 🚀 (${a})`, author: a }))],
    ["HYPE", []],
  ]);

  it("labels a bullish crowd with heavy long funding as crowded-long", async () => {
    const r = await runSkill(crowdVsBook, { coin: "hype" }, deps(net([FEED0], bullishCrowd), hl()));
    assert.ok(r.ok, JSON.stringify(r));
    const o = r.output as CrowdVsBookResult;
    assert.equal(o.crowd.stance, "bullish");
    assert.equal(o.crowd.mood?.authors, 6);
    assert.equal(o.book.lean, "long");
    assert.equal(o.book.fundingAprPct, 70.08);
    assert.equal(o.label, "crowded-long");
    assert.match(o.reading, /one-sided/);
    assert.equal(o.basis, "rules");
  });

  it("is no-signal when the crowd is thin and the book is balanced", async () => {
    const r = await runSkill(crowdVsBook, { coin: "TRUMP" }, deps(net(), hl()));
    assert.ok(r.ok, JSON.stringify(r));
    const o = r.output as CrowdVsBookResult;
    assert.equal(o.crowd.stance, "thin");
    assert.equal(o.label, "no-signal");
  });

  it("still answers from the book when Bluesky is down", async () => {
    const r = await runSkill(crowdVsBook, { coin: "ZEC" }, deps(net([FEED0], { Zcash: new Error("502"), ZEC: new Error("502") }), hl()));
    assert.ok(r.ok, JSON.stringify(r));
    const o = r.output as CrowdVsBookResult;
    assert.equal(o.crowd.mood, null);
    assert.equal(o.label, "book-short-crowd-quiet");
    assert.ok(o.sources.some((s) => s.name === "Bluesky" && !s.ok));
    assert.ok(o.notes.some((n) => /No social source/.test(n)));
  });

  it("uses X posts when an xAI key is set, keeping only cited posts", async () => {
    const xai = {
      output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ posts: [{ url: "https://x.com/al/status/111", handle: "al", text: "$HYPE bullish breakout", created_at: hoursAgo(2).toISOString() }, { url: "https://x.com/zz/status/222", handle: "zz", text: "$HYPE invented", created_at: hoursAgo(2).toISOString() }] }), annotations: [{ type: "url_citation", url: "https://x.com/al/status/111" }] }] }],
    };
    const n = fakeNet(feedRoutes([FEED0]), { [BSKY]: bskyRoute(bullishCrowd), "https://api.x.ai/v1/responses": xai });
    const r = await runSkill(crowdVsBook, { coin: "HYPE" }, deps(n, hl(), { xaiApiKey: "k" }));
    assert.ok(r.ok, JSON.stringify(r));
    const o = r.output as CrowdVsBookResult;
    assert.deepEqual(o.crowd.bySource, { bluesky: 6, x: 1 });
    assert.ok(o.sources.some((s) => s.name === "X (via xAI)" && s.ok && /1 listed post\(s\) dropped/.test(s.detail ?? "")));
  });

  it("explains that a spot-only token has no book", async () => {
    const chains = fakeChains({ metaAndAssetCtxs: metaAndAssetCtxs(PERPS), spotMetaAndAssetCtxs: spotMetaAndAssetCtxs([{ pair: "@2", base: "HFUN", markPx: 5, volume: 1e5 }]) });
    const r = await runSkill(crowdVsBook, { coin: "HFUN" }, deps(net(), chains));
    assert.ok(!r.ok);
    assert.equal(r.error.code, "not_found");
    assert.match(r.error.message, /spot only/);
  });
});

describe("crowd vs book reading", () => {
  const mood = (score: number, authors: number): SocialMood => ({ score, authors, posts: authors, label: "neutral", counts: { bullish: 0, neutral: 0, bearish: 0 } });
  const cases: [Parameters<typeof crowdStance>[0], number, number, number | null][] = [
    [mood(0.4, 6), 80, 0.12, 5.2], // crowded-long
    [mood(-0.3, 9), -45, -0.2, 1.1], // crowded-short
    [mood(0.2, 7), 25, 0, 0.8], // aligned
    [mood(0.3, 8), -5, 0, 2], // crowd-bullish-book-short
    [mood(-0.3, 8), 30, 0.05, 2], // crowd-bearish-book-long
    [mood(0.3, 8), 10.95, 0, 1], // crowd-bullish-book-flat
    [mood(0.05, 20), 30, 0, 1], // book-long-crowd-quiet
    [mood(0.9, 2), -5, 0, 1], // thin crowd, book-short-crowd-quiet
    [null, 10.95, 0, null], // no-signal, no posts at all
  ];

  it("writes a templated reading for every label whose numbers trace to the answer", () => {
    const seen = new Set<string>();
    for (const [m, apr, prem, oiv] of cases) {
      const stance = crowdStance(m);
      const book = readBook({ fundingAprPct: apr, premiumPct: prem, openInterestUsd: (oiv ?? 1) * 10e6, volume24hUsd: 10e6 });
      const label = labelFor(stance, book);
      seen.add(label);
      const text = crowdBookReading(label, stance, m, { lean: book.lean, strong: book.strong, fundingAprPct: apr, premiumPct: prem, oiToVolume: oiv });
      const s = sentences(text);
      assert.ok(s.length >= 2 && s.length <= 3, `${label}: ${text}`);
      assert.doesNotMatch(text, ADVICE);
      assertNumbersTrace(text, { mood: m, book: { fundingAprPct: apr, premiumPct: prem, oiToVolume: oiv }, thresholds: THRESHOLDS });
      assert.equal(crowdBookReading(label, stance, m, { lean: book.lean, strong: book.strong, fundingAprPct: apr, premiumPct: prem, oiToVolume: oiv }), text, "deterministic");
    }
    assert.equal(seen.size, 9);
  });

  it("states the crowd, the funding against the baseline, and the line that would end a crowded reading", () => {
    const m = mood(0.4, 6);
    const text = crowdBookReading("crowded-long", "bullish", m, { lean: "long", strong: true, fundingAprPct: 80, premiumPct: 0.12, oiToVolume: 5.2 });
    assert.equal(
      text,
      "Posts lean bullish (mood +0.4 from 6 authors); funding is +80% a year against the 10.95% baseline and the perp trades 0.12% above the oracle, with open interest 5.2x the day's volume. Talk and positioning are both one-sided long: a book like this is exposed if the price stalls, and in past data high funding has more often come before pullbacks than before further gains. The reading lasts only while funding stays at or above 50% a year or positions stay held; funding resets every hour.",
    );
    const thin = crowdBookReading("book-short-crowd-quiet", "thin", mood(0.9, 2), { lean: "short", strong: false, fundingAprPct: -5, premiumPct: 0, oiToVolume: 1 });
    assert.match(thin, /^Only 2 author\(s\) posted, too few to read the crowd \(5 needed\); funding is -5% a year/);
  });

  it("the skill's reading traces to its own answer", async () => {
    const bullish = Object.fromEntries([
      ["Hyperliquid", ["a", "b", "c", "d", "e", "f"].map((a) => bskyPost({ text: `HYPE is bullish, breaking out to new highs 🚀 (${a})`, author: a }))],
      ["HYPE", []],
    ]);
    const r = await runSkill(crowdVsBook, { coin: "hype" }, deps(net([FEED0], bullish), hl()));
    assert.ok(r.ok, JSON.stringify(r));
    const o = r.output as CrowdVsBookResult;
    assertNumbersTrace(o.reading, o);
    assert.match(o.reading, /one-sided long/);
  });
});

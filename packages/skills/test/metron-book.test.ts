import assert from "node:assert/strict";
import { test } from "node:test";
import { bookDepth } from "../src/agents/metron/index.ts";
import { BOOK_RULES, compactUsd, costClass, depthClass, depthWithin, findWalls, imbalance, leanOf, LEVELS_PER_SIDE, parseBook, reaches, spreadClass, walk, type Level } from "../src/agents/metron/book-depth.ts";
import { runSkill } from "../src/runtime.ts";
import { SkillError } from "../src/types.ts";
import { ADVICE, assertNumbersTrace, deps, marketHandler, NOW, out, sentences, type Handler } from "./metron-fakes.ts";

const L = (px: number, sz: number, n = 1): Level => ({ px, sz, n });

// ---------------------------------------------------------------------------------------------------------------
// The level arithmetic

test("walk: by size, by notional, partial fills and the worst level", () => {
  const asks = [L(100, 1), L(101, 2), L(103, 5)];
  const w = walk(asks, { size: 2.5 });
  assert.deepEqual({ ...w, avgPx: Number(w.avgPx!.toFixed(6)) }, { filledSize: 2.5, filledNotional: 251.5, avgPx: 100.6, worstPx: 101, levelsUsed: 2, complete: true });

  const big = walk(asks, { size: 10 });
  assert.equal(big.complete, false);
  assert.equal(big.filledSize, 8);
  assert.equal(big.levelsUsed, 3);
  assert.equal(big.worstPx, 103);

  const byNotional = walk(asks, { notional: 301.5 });
  assert.equal(byNotional.complete, true);
  assert.ok(Math.abs(byNotional.filledNotional - 301.5) < 1e-9);
  assert.ok(Math.abs(byNotional.filledSize - (1 + 201.5 / 101)) < 1e-9);
  assert.equal(byNotional.worstPx, 101);

  const exact = walk(asks, { size: 1 });
  assert.deepEqual({ used: exact.levelsUsed, worst: exact.worstPx, avg: exact.avgPx }, { used: 1, worst: 100, avg: 100 }, "an order that ends on a level boundary does not touch the next level");
  assert.equal(walk([], { size: 1 }).avgPx, null);
});

test("depthWithin, reaches and imbalance", () => {
  const bids = [L(100, 1, 3), L(99, 2, 1), L(98, 3, 2)];
  assert.deepEqual(depthWithin(bids, "bid", 99), { coins: 3, notional: 298, levels: 2, orders: 4 });
  assert.deepEqual(depthWithin(bids, "bid", 100.5), { coins: 0, notional: 0, levels: 0, orders: 0 });
  const asks = [L(101, 1), L(102, 1)];
  assert.equal(depthWithin(asks, "ask", 101.5).coins, 1);

  // A side shorter than the cap is the whole side: it always reaches.
  assert.equal(reaches(bids, "bid", 50), true);
  const full = Array.from({ length: LEVELS_PER_SIDE }, (_, i) => L(100 - i * 0.01, 1));
  assert.equal(reaches(full, "bid", 99.85), true);
  assert.equal(reaches(full, "bid", 99.5), false, "20 levels that stop short of the edge may hide more");
  const fullAsks = Array.from({ length: LEVELS_PER_SIDE }, (_, i) => L(100 + i * 0.01, 1));
  assert.equal(reaches(fullAsks, "ask", 100.19), true);
  assert.equal(reaches(fullAsks, "ask", 100.5), false);

  assert.equal(imbalance(300, 100), 0.5);
  assert.equal(imbalance(100, 300), -0.5);
  assert.equal(imbalance(0, 0), null);
});

test("parseBook drops malformed levels and refuses a wrong shape", () => {
  const b = parseBook({ coin: "BTC", time: NOW, levels: [[{ px: "100.0", sz: "1.5", n: 2 }, { px: "x", sz: "1", n: 1 }, { px: "99", sz: "0", n: 0 }], []] });
  assert.deepEqual(b, { bids: [{ px: 100, sz: 1.5, n: 2 }], asks: [], time: NOW });
  assert.throws(() => parseBook(null), (e: unknown) => e instanceof SkillError && e.code === "upstream_unavailable");
  assert.throws(() => parseBook({ levels: [[]] }), SkillError);
});

// ---------------------------------------------------------------------------------------------------------------
// The skill, on a synthetic book around mid 100 (shapes as Hyperliquid's l2Book answers them)

const lv = (px: number, sz: number, n = 1) => ({ px: String(px), sz: String(sz), n });
const range = (count: number, f: (i: number) => ReturnType<typeof lv>) => Array.from({ length: count }, (_, i) => f(i));
const r2 = (x: number) => Math.round(x * 100) / 100;
const r1 = (x: number) => Math.round(x * 10) / 10;

// Full precision: 20 ticks of 0.01 a side, 10 coins per bid level, 5 per ask level: reaches only 0.2% from mid.
const FULL = { coin: "BTC", time: NOW, levels: [range(20, (i) => lv(r2(99.99 - i * 0.01), 10, 2)), range(20, (i) => lv(r2(100.01 + i * 0.01), 5))] };
// 4 significant figures: buckets of 0.1, bids shown at the bucket floor and asks at the ceiling, reaching 2%.
const SIG4 = { coin: "BTC", time: NOW, levels: [range(20, (i) => lv(r1(99.9 - i * 0.1), 100)), range(20, (i) => lv(r1(100.1 + i * 0.1), 50))] };
// 3 and 2 significant figures: short books, so the whole side is visible.
const SIG3 = { coin: "BTC", time: NOW, levels: [range(5, (i) => lv(99 - i, 1000)), range(5, (i) => lv(101 + i, 500))] };
const SIG2 = { coin: "BTC", time: NOW, levels: [[lv(90, 5000)], [lv(110, 2500)]] };

function bookHandler(opts: { failCoarse?: boolean; book?: unknown } = {}): Handler {
  const base = marketHandler();
  return (body) => {
    if (body.type !== "l2Book") return base(body);
    if (opts.book !== undefined) return opts.book;
    if (body.nSigFigs === undefined) return FULL;
    if (body.nSigFigs === 4) return SIG4;
    if (opts.failCoarse) throw new Error("HTTP 500");
    return body.nSigFigs === 3 ? SIG3 : SIG2;
  };
}

test("book-depth: touch, spread and the four bands, each from the finest book that reaches it", async () => {
  const { deps: d, calls } = deps(bookHandler());
  const o = out(await runSkill(bookDepth, { coin: "BTC" }, d));
  assert.equal(o.status, "ok");
  assert.deepEqual(o.bestBid, { px: 99.99, sz: 10, orders: 2 });
  assert.deepEqual(o.bestAsk, { px: 100.01, sz: 5, orders: 1 });
  assert.equal(o.midPx, 100);
  assert.deepEqual(o.spread, { abs: 0.02, bps: 2 });
  assert.deepEqual(o.visibleLevels, { bids: 20, asks: 20, capPerSide: 20 });
  assert.equal(o.order, null);

  const [b01, b05, b1, b2] = o.bands;
  // ±0.1%: full precision reaches 99.80 / 100.20, so the band is exact: 10 bid levels of 10, 10 ask levels of 5.
  assert.equal(b01.resolution, "full");
  assert.equal(b01.exact, true);
  assert.equal(b01.bid.coins, 100);
  assert.equal(b01.bid.usd, 9994.5);
  assert.equal(b01.bid.orders, 20);
  assert.equal(b01.ask.coins, 50);
  assert.equal(b01.ask.usd, 5002.75);
  assert.equal(b01.imbalance, Number(((9994.5 - 5002.75) / (9994.5 + 5002.75)).toFixed(3)));
  // ±0.5%, ±1%, ±2%: full precision stops at 0.2%, so the 0.1-wide buckets are used and the figures are floors.
  assert.deepEqual([b05.resolution, b05.exact, b05.bid.coins, b05.ask.coins], ["sig4", false, 500, 250]);
  assert.deepEqual([b1.bid.coins, b1.ask.coins, b1.imbalance], [1000, 500, Number(((b1.bid.notional - b1.ask.notional) / (b1.bid.notional + b1.ask.notional)).toFixed(3))]);
  assert.deepEqual([b2.resolution, b2.bid.coins, b2.ask.coins, b2.complete], ["sig4", 2000, 1000, true]);

  const books = calls.filter((c) => c.type === "l2Book");
  assert.deepEqual(books.map((c) => c.nSigFigs ?? "full").sort(), [2, 3, 4, "full"]);
  assert.ok(books.every((c) => c.coin === "BTC" && !("mantissa" in c)));
  assert.ok(o.notes.some((n: string) => n.includes("at most 20 price levels per side") && n.includes("0.2% below")));
  assert.ok(o.notes.some((n: string) => n.includes("floor")));
  // ±1%: bids 99.9..99.0 x 100 = $99,450, asks 100.1..101.0 x 50 = $50,275.
  assert.equal(o.summary, "BTC perp: mid 100, spread 2 bps; within 1% of mid $99.5k bid / $50.3k ask (imbalance +0.328).");
});

test("book-depth: market buy and sell of a size, walked on the finest book that fills it", async () => {
  const { deps: d } = deps(bookHandler());
  const small = out(await runSkill(bookDepth, { coin: "BTC", size: 15 }, d));
  const { buy, sell } = small.order;
  assert.deepEqual(small.order.requested, { size: 15 });
  // Buy 15: 5 each at 100.01, 100.02, 100.03.
  assert.deepEqual(
    { canFill: buy.canFill, avg: buy.avgPx, worst: buy.worstPx, slip: buy.slippageBps, worstBps: buy.worstLevelBps, used: buy.levelsUsed, res: buy.resolution, exact: buy.exact, usd: buy.filledUsd },
    { canFill: true, avg: 100.02, worst: 100.03, slip: 2, worstBps: 3, used: 3, res: "full", exact: true, usd: 1500.3 },
  );
  // Sell 15: 10 at 99.99 and 5 at 99.98.
  assert.deepEqual({ avg: sell.avgPx, worst: sell.worstPx, slip: sell.slippageBps, worstBps: sell.worstLevelBps }, { avg: 99.986667, worst: 99.98, slip: 1.33, worstBps: 2 });
  assert.match(small.summary, /15 BTC: buy 2 bps, sell 1\.33 bps\.$/);

  // 150 coins is more than the 100 visible at full precision on the ask side: the 0.1 buckets are walked instead.
  const mid = out(await runSkill(bookDepth, { coin: "BTC", size: 150 }, d));
  assert.deepEqual([mid.order.buy.canFill, mid.order.buy.resolution, mid.order.buy.exact, mid.order.buy.avgPx, mid.order.buy.slippageBps], [true, "sig4", false, 100.2, 20]);
  // The bid side holds 200 coins at full precision, so the sell stays exact: 15 levels of 10, 99.99 down to 99.85.
  assert.deepEqual([mid.order.sell.resolution, mid.order.sell.exact, mid.order.sell.avgPx, mid.order.sell.worstPx, mid.order.sell.levelsUsed], ["full", true, 99.92, 99.85, 15]);

  // Larger than every book: the coarsest book is short, so the whole side is visible and the book really is too thin.
  const huge = out(await runSkill(bookDepth, { coin: "BTC", size: 1_000_000 }, d));
  assert.deepEqual([huge.order.buy.canFill, huge.order.buy.resolution, huge.order.buy.filledSize, huge.order.buy.cappedByVisibleLevels], [false, "sig2", 2500, false]);
  assert.ok(huge.notes.some((n: string) => n.includes("larger than everything resting")));
  assert.match(huge.summary, /buy only 2500 BTC visible/);
});

test("book-depth: when coarser books fail, answers are capped by the 20 visible levels and say so", async () => {
  const { deps: d } = deps(bookHandler({ failCoarse: true }));
  const o = out(await runSkill(bookDepth, { coin: "BTC", size: 5000 }, d));
  assert.equal(o.order.buy.resolution, "sig4");
  assert.equal(o.order.buy.canFill, false);
  assert.equal(o.order.buy.filledSize, 1000);
  assert.equal(o.order.buy.cappedByVisibleLevels, true);
  assert.ok(o.notes.some((n: string) => n.includes("limit of the data")));
  // ±2% still reaches with the 0.1 buckets; nothing wider was asked for.
  assert.equal(o.bands[3].complete, true);

  // With only the full book, wide bands cannot be reached and are marked incomplete.
  const onlyFull: Handler = (body) => {
    if (body.type !== "l2Book") return marketHandler()(body);
    if (body.nSigFigs === undefined) return FULL;
    throw new Error("HTTP 500");
  };
  const f = out(await runSkill(bookDepth, { coin: "BTC" }, deps(onlyFull).deps));
  assert.deepEqual(f.bands.map((b: any) => [b.resolution, b.complete]), [["full", true], ["full", false], ["full", false], ["full", false]]);
  assert.equal(f.bands[3].bid.coins, 200, "an incomplete band reports what is visible");
  assert.ok(f.notes.some((n: string) => n.includes("complete: false")));
});

test("book-depth: notionalUsd converts through the quote token; spot pairs use the API coin name", async () => {
  const { deps: d, calls } = deps(bookHandler());
  const o = out(await runSkill(bookDepth, { coin: "HYPE/USDH", notionalUsd: 999 }, d));
  assert.deepEqual(o.market, { coin: "@232", label: "HYPE/USDH", kind: "spot", dex: null, quote: "USDH", quoteUsd: 0.999 });
  assert.ok(calls.filter((c) => c.type === "l2Book").every((c) => c.coin === "@232"));
  // $999 at 0.999 is 1,000 USDH: 5 at 100.01 (500.05) and the rest at 100.02.
  assert.equal(o.order.buy.filledNotional, 1000);
  assert.equal(o.order.buy.filledUsd, 999);
  assert.equal(o.order.buy.filledSize, Number((5 + 499.95 / 100.02).toPrecision(8)));
  assert.equal(o.bands[0].bid.usd, Math.round(9994.5 * 0.999 * 100) / 100);
  assert.ok(o.notes.some((n: string) => n.includes("USDH")));
  assert.match(o.summary, /^HYPE\/USDH spot:.*\$999: buy/);
});

test("book-depth: empty and one-sided books, unknown coins and bad input", async () => {
  const empty = out(await runSkill(bookDepth, { coin: "MATIC" }, deps(bookHandler({ book: { coin: "MATIC", time: NOW, levels: [[], []] } })).deps));
  assert.equal(empty.status, "empty_book");
  assert.match(empty.summary, /no resting orders; the market is delisted/);

  const oneSided = out(await runSkill(bookDepth, { coin: "BTC", size: 1 }, deps(bookHandler({ book: { coin: "BTC", time: NOW, levels: [[lv(99, 1)], []] } })).deps));
  assert.equal(oneSided.status, "one_sided");
  assert.equal(oneSided.bestBid, 99);
  assert.equal(oneSided.bestAsk, null);

  const { deps: d, calls } = deps(bookHandler());
  const nf = await runSkill(bookDepth, { coin: "BTCC" }, d);
  assert.equal(nf.ok, false);
  if (!nf.ok) {
    assert.equal(nf.error.code, "not_found");
    assert.match(nf.error.message, /Did you mean: BTC/);
  }
  assert.ok(!calls.some((c) => c.type === "l2Book"), "an unknown coin never reaches l2Book");

  for (const bad of [{}, { coin: "" }, { coin: "BTC", size: 0 }, { coin: "BTC", size: -1 }, { coin: "BTC", size: 1, notionalUsd: 100 }, { coin: "BTC", depth: 5 }]) {
    const r = await runSkill(bookDepth, bad, d);
    assert.equal(r.ok, false, JSON.stringify(bad));
    if (!r.ok) assert.equal(r.error.code, "invalid_input");
  }

  const down = await runSkill(bookDepth, { coin: "BTC" }, deps(bookHandler({ book: null })).deps);
  assert.equal(down.ok, false);
  if (!down.ok) assert.equal(down.error.code, "upstream_unavailable");
});

// ---------------------------------------------------------------------------------------------------------------
// Liquidity classes, walls and the reading

test("liquidity classes follow the thresholds at their edges", () => {
  assert.deepEqual([0.2, 2, 2.01, 10, 10.5, 50, 51].map(spreadClass), ["tight", "tight", "normal", "normal", "wide", "wide", "very-wide"]);
  assert.deepEqual([null, 5_000_000, 4_999_999, 500_000, 50_000, 49_999].map(depthClass), [null, "deep", "moderate", "moderate", "thin", "very-thin"]);
  assert.deepEqual([[3, true], [5, true], [20, true], [100, true], [101, true], [1, false], [null, true]].map(([b, c]) => costClass(b as number | null, c as boolean)), [
    "low",
    "low",
    "moderate",
    "high",
    "severe",
    "severe",
    "severe",
  ]);
  assert.deepEqual(leanOf(0.24), { lean: "balanced", strong: false });
  assert.deepEqual(leanOf(0.25), { lean: "bid-heavy", strong: false });
  assert.deepEqual(leanOf(-0.5), { lean: "ask-heavy", strong: true });
  assert.deepEqual(leanOf(null), { lean: "balanced", strong: false });
  assert.equal(compactUsd(1_234_567), "$1.23M");
  assert.equal(compactUsd(45_640), "$45.6k");
  assert.equal(compactUsd(12.4), "$12");
});

test("findWalls: one outsized level is a wall; several large levels on one side are a stack", () => {
  const bids = Array.from({ length: 20 }, (_, i) => L(100 - i * 0.01, i === 5 ? 300 : 10, i === 5 ? 1 : 3));
  const { walls, stacked } = findWalls(bids, "bid", 100);
  assert.equal(walls.length, 1);
  assert.deepEqual([walls[0]!.px, walls[0]!.orders, walls[0]!.distanceBps], [99.95, 1, 5]);
  assert.ok(walls[0]!.multipleOfMedian >= BOOK_RULES.wallMedianMultiple && walls[0]!.sideSharePct >= BOOK_RULES.wallSideSharePct);
  assert.equal(stacked, 1);
  // Four levels of 4x: a stack, but none is a quarter of the side, so no wall.
  const layered = Array.from({ length: 20 }, (_, i) => L(100 + i * 0.01, i >= 4 && i < 8 ? 40 : 10));
  const l = findWalls(layered, "ask", 100);
  assert.deepEqual([l.walls.length, l.stacked], [0, 4]);
  // Too few levels for a median.
  assert.deepEqual(findWalls([L(100, 1), L(99, 100)], "bid", 100), { walls: [], stacked: 0 });
});

const wallBook = (bidWall: boolean) => ({
  coin: "BTC",
  time: NOW,
  levels: [
    Array.from({ length: 20 }, (_, i) => lv(r2(99.99 - i * 0.01), bidWall && i === 5 ? 300 : 10, bidWall && i === 5 ? 1 : 2)),
    Array.from({ length: 20 }, (_, i) => lv(r2(100.01 + i * 0.01), 5)),
  ],
});

function wallHandler(bidWall = true): Handler {
  const base = bookHandler();
  return (body) => (body.type === "l2Book" && body.nSigFigs === undefined ? wallBook(bidWall) : base(body));
}

test("book-depth: liquidity block, flags and a reading whose numbers are all fields of the answer", async () => {
  const o = out(await runSkill(bookDepth, { coin: "BTC", size: 15 }, deps(wallHandler()).deps));
  assert.equal(o.liquidity.spreadClass, "tight");
  assert.equal(o.liquidity.depthClass, "thin"); // $50.3k on the ask side within 1%: at least $50k, under $500k
  assert.equal(o.liquidity.walls.length, 1);
  assert.deepEqual([o.liquidity.walls[0].side, o.liquidity.walls[0].orders, o.liquidity.walls[0].distanceBps], ["bid", 1, 6]);
  assert.ok(o.liquidity.flags.includes("wall_bid"));
  assert.deepEqual(o.thresholds, BOOK_RULES);
  assert.equal(o.order.buy.costClass, "low");

  const s = sentences(o.reading);
  assert.ok(s.length >= 1 && s.length <= 3, o.reading);
  assert.match(s[0]!, /^BTC has a tight spread of 2 bps and thin depth: \$\d/);
  assert.match(o.reading, /The bid level 6 bps from mid holds [\d.]+x the side's median level from 1 order; one snapshot cannot tell resting interest from an order that may be pulled\./);
  assert.match(o.reading, /A market order of 15 BTC would pay about 2 bps from mid to buy and [\d.]+ bps to sell, a low cost before fees\./);
  assertNumbersTrace(o.reading, o);
  assert.doesNotMatch(o.reading, ADVICE);

  // Same book, same words.
  const again = out(await runSkill(bookDepth, { coin: "BTC", size: 15 }, deps(wallHandler()).deps));
  assert.equal(again.reading, o.reading);
});

test("book-depth: reading without walls reports the lean; empty books still get a reading", async () => {
  const o = out(await runSkill(bookDepth, { coin: "BTC" }, deps(bookHandler()).deps));
  // Within 1%: bids $99.5k against asks $50.3k, imbalance +0.328: bid-heavy.
  assert.equal(o.liquidity.lean, "bid-heavy");
  assert.match(o.reading, /Resting size within 1% leans to the bid side \(imbalance 0\.328\); imbalance has been linked to the next few price ticks, not to direction over hours\./);
  assertNumbersTrace(o.reading, o);

  const big = out(await runSkill(bookDepth, { coin: "BTC", size: 1_000_000 }, deps(bookHandler()).deps));
  assert.match(big.reading, /A market buy of 1,000,000 BTC finds only 2,500 BTC in the whole book\./);
  assert.ok(big.liquidity.flags.includes("order_exceeds_visible_book"));
  assertNumbersTrace(big.reading, big);

  const empty = out(await runSkill(bookDepth, { coin: "MATIC" }, deps(bookHandler({ book: { coin: "MATIC", time: NOW, levels: [[], []] } })).deps));
  assert.equal(empty.reading, "MATIC has no resting orders, so spread, depth and order cost cannot be measured; the market is delisted.");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { SkillError } from "../src/types.ts";
import { orderCheck, type Finding } from "../src/agents/phylax/order-check.ts";
import { checkPrice, minSizeFor, resolveMarket, roundPrice, roundSize, walkBook } from "../src/agents/phylax/hl.ts";
import { BOOKS, USER, book, clearinghouse, ctxWith, marketRouter, type MarketWorld } from "./phylax-fakes.ts";

type Out = {
  verdict: string;
  findings: Finding[];
  normalized: { size: string; price: string | null; tif: string; valueUsd: number | null } | null;
  estimate: Record<string, unknown> | null;
  account: Record<string, unknown> | null;
  market: { coin: string; kind: string; dex: string | null };
  summary: string;
};

const run = async (order: Record<string, unknown>, world: MarketWorld = {}, calls: Record<string, unknown>[] = []) =>
  (await orderCheck.run(orderCheck.input.parse(order), ctxWith({}, marketRouter(world), calls))) as Out;
const find = (o: Out, check: string) => o.findings.filter((f) => f.check === check);
const level = (o: Out, check: string) => find(o, check).map((f) => f.level);

/* ---------- Hyperliquid price and size rules (examples from the tick-and-lot-size docs) ---------- */

test("price rules: the documented perp and spot examples", () => {
  assert.equal(checkPrice("1234.5", 0, 6).ok, true);
  assert.equal(checkPrice("1234.56", 0, 6).ok, false);
  assert.equal(checkPrice("0.001234", 0, 6).ok, true);
  assert.equal(checkPrice("0.0012345", 0, 6).ok, false);
  assert.equal(checkPrice("0.01234", 1, 6).ok, true);
  assert.equal(checkPrice("0.012345", 1, 6).ok, false);
  assert.equal(checkPrice("123456", 0, 6).ok, true, "integers are always allowed");
  assert.equal(checkPrice("12345.6", 0, 6).ok, false);
  assert.equal(checkPrice("0.0001234", 0, 8).ok, true);
  assert.equal(checkPrice("0.0001234", 1, 8).ok, true);
  assert.equal(checkPrice("0.0001234", 3, 8).ok, false);
  assert.equal(checkPrice("1234.50", 0, 6).ok, true, "trailing zeros do not count");
});

test("rounding: prices round toward the passive side, sizes never round up", () => {
  assert.equal(roundPrice(46853.7, 5, 6, "down"), "46853");
  assert.equal(roundPrice(46853.2, 5, 6, "up"), "46854");
  assert.equal(roundPrice(0.0012345, 0, 6, "down"), "0.001234");
  assert.equal(roundPrice(62.7395, 2, 8, "down"), "62.739");
  assert.equal(roundPrice(99999.5, 0, 6, "up"), "100000");
  for (const px of ["46853", "0.001234", "62.739"]) assert.equal(checkPrice(px, 2, 8).ok || checkPrice(px, 0, 6).ok, true);
  assert.equal(roundSize("0.123456", 5), "0.12345");
  assert.equal(roundSize("12.99", 0), "12");
  assert.equal(minSizeFor(10, 46852, 5), "0.00022");
});

test("book walk: average, worst level, exhaustion and limit stop", () => {
  const b = book("X", 100, 101, 1, 1, 3); // asks 101, 102, 103
  const full = walkBook(b as never, "buy", 2);
  assert.equal(full.filled, 2);
  assert.equal(full.avgPx, 101.5);
  assert.equal(full.worstPx, 102);
  assert.equal(full.exhausted, false);
  const tooBig = walkBook(b as never, "buy", 5);
  assert.equal(tooBig.filled, 3);
  assert.equal(tooBig.exhausted, true);
  const limited = walkBook(b as never, "buy", 5, 101);
  assert.equal(limited.filled, 1);
  assert.equal(limited.exhausted, false, "stopped by the limit, not by the book");
  assert.equal(walkBook(b as never, "sell", 1).avgPx, 100);
});

/* ---------- market lookup ---------- */

test("markets: perp, builder dex, spot pair, spot index and unknowns", async () => {
  const ctx = ctxWith({}, marketRouter());
  assert.equal((await resolveMarket(ctx, "btc")).coin, "BTC");
  const tsla = await resolveMarket(ctx, "xyz:TSLA");
  assert.equal(tsla.dex, "xyz");
  assert.equal(tsla.base, "TSLA");
  const hype = await resolveMarket(ctx, "HYPE/USDC");
  assert.equal(hype.coin, "@107", "two pairs share the token names: the most traded wins");
  assert.equal(hype.maxDecimals, 8);
  assert.equal(hype.szDecimals, 2);
  assert.equal((await resolveMarket(ctx, "@107")).label, "HYPE/USDC");
  assert.equal((await resolveMarket(ctx, "PURR/USDC")).coin, "PURR/USDC");
  for (const bad of ["NOPE", "abc:TSLA", "FOO/USDC", "@9999"]) {
    await assert.rejects(resolveMarket(ctx, bad), (e: unknown) => e instanceof SkillError && e.code === "not_found", bad);
  }
});

/* ---------- order-check ---------- */

test("order-check: the example passes", async () => {
  const o = await run(orderCheck.example as Record<string, unknown>);
  assert.equal(o.verdict, "ok", JSON.stringify(o.findings));
  assert.equal(o.normalized?.price, "45000");
  assert.equal(o.normalized?.tif, "Gtc");
});

test("order-check: size with too many decimals is rejected and truncated", async () => {
  const o = await run({ coin: "BTC", side: "buy", size: "0.0012345", price: "46000" });
  assert.deepEqual(level(o, "size-precision"), ["reject"]);
  assert.equal(o.normalized?.size, "0.00123");
  const zero = await run({ coin: "BTC", side: "buy", size: "0.000001", price: "46000" });
  assert.equal(zero.verdict, "reject");
  assert.equal(zero.normalized, null);
});

test("order-check: invalid tick is rejected with a valid, more passive price", async () => {
  const buy = await run({ coin: "BTC", side: "buy", size: "0.01", price: "46000.5" });
  assert.deepEqual(level(buy, "price-tick"), ["reject"]);
  assert.equal(buy.normalized?.price, "46000");
  const sell = await run({ coin: "BTC", side: "sell", size: "0.01", price: "47000.5" });
  assert.equal(sell.normalized?.price, "47001");
  const spot = await run({ coin: "HYPE/USDC", side: "buy", size: "1", price: "62.7395" });
  assert.deepEqual(level(spot, "price-tick"), ["reject"]);
  assert.equal(spot.normalized?.price, "62.739");
});

test("order-check: under $10 is rejected and the minimum size is suggested", async () => {
  const o = await run({ coin: "BTC", side: "buy", size: "0.0002", price: "46000" });
  assert.deepEqual(level(o, "min-value"), ["reject"]);
  assert.match(find(o, "min-value")[0]!.detail, /0\.00022/);
  const spot = await run({ coin: "PURR/USDC", side: "buy", size: "100", price: "0.0553" });
  assert.match(find(spot, "min-value")[0]!.detail, /10 USDC/);
  const edge = await run({ coin: "SOL", side: "buy", size: "0.18", price: "56" });
  assert.deepEqual(level(edge, "min-value"), ["warn"], "10.08 is barely over the minimum");
});

test("order-check: fat-finger and misplaced-decimal prices", async () => {
  assert.deepEqual(level(await run({ coin: "BTC", side: "buy", size: "0.01", price: "52000" }), "price-distance"), ["reject"]);
  const decimal = await run({ coin: "BTC", side: "sell", size: "0.01", price: "4685" });
  assert.deepEqual(level(decimal, "price-distance"), ["reject"]);
  assert.match(find(decimal, "price-distance")[0]!.detail, /decimal/);
  assert.deepEqual(level(await run({ coin: "BTC", side: "buy", size: "0.01", price: "48500" }), "price-distance"), ["warn"]);
  assert.deepEqual(level(await run({ coin: "BTC", side: "buy", size: "0.01", price: "30000" }), "price-distance"), ["warn"], "far below: rests unfilled");
  assert.deepEqual(level(await run({ coin: "BTC", side: "buy", size: "0.01", price: "46000" }), "price-distance"), ["ok"]);
});

test("order-check: a crossing limit reports the part that fills at once", async () => {
  const o = await run({ coin: "BTC", side: "buy", size: "1", price: "46854" });
  const f = find(o, "crosses-book")[0];
  assert.ok(f, JSON.stringify(o.findings));
  assert.match(f.detail, /0\.5 of 1/);
  assert.equal(o.estimate?.immediateFillSize, 0.5);
  assert.equal(find(await run({ coin: "BTC", side: "buy", size: "1", price: "46800" }), "crosses-book").length, 0);
});

test("order-check: market order walks the book and suggests a capped IOC price", async () => {
  const o = await run({ coin: "BTC", side: "buy", size: "0.8" });
  assert.equal(o.verdict, "ok", JSON.stringify(o.findings));
  assert.equal(o.normalized?.tif, "Ioc");
  assert.equal(o.normalized?.price, "46855");
  assert.equal(o.estimate?.bookExhausted, false);
  const big = await run({ coin: "BTC", side: "buy", size: "50" });
  assert.deepEqual(level(big, "liquidity"), ["warn"]);
  assert.equal(big.estimate?.bookExhausted, true);
});

test("order-check: market order slippage over 5% is rejected, an empty side cannot fill", async () => {
  const thin = { ...BOOKS, SOL: book("SOL", 58, 58.01, 2, 1) };
  const o = await run({ coin: "SOL", side: "buy", size: "5" }, { books: thin });
  assert.deepEqual(level(o, "slippage"), ["reject"]);
  const empty = { ...BOOKS, SOL: { coin: "SOL", time: 0, levels: [[{ px: "58", sz: "1", n: 1 }], []] } };
  assert.deepEqual(level(await run({ coin: "SOL", side: "buy", size: "1" }, { books: empty }), "liquidity"), ["reject"]);
});

test("order-check: delisted market, leverage cap, margin tier, isolated-only", async () => {
  assert.equal((await run({ coin: "MATIC", side: "buy", size: "100", price: "0.37" })).verdict, "reject");
  assert.deepEqual(level(await run({ coin: "BTC", side: "buy", size: "0.01", price: "46000", leverage: 50 }), "leverage"), ["reject"]);
  assert.deepEqual(level(await run({ coin: "BTC", side: "buy", size: "3500", price: "46000", leverage: 30 }), "margin-tier"), ["reject"]);
  assert.deepEqual(level(await run({ coin: "BTC", side: "buy", size: "3500", price: "46000", leverage: 20 }), "margin-tier"), []);
  assert.deepEqual(level(await run({ coin: "HPOS", side: "buy", size: "200", price: "0.1" }), "margin-mode"), ["info"]);
  assert.deepEqual(level(await run({ coin: "@107", side: "buy", size: "1", price: "62", leverage: 3 }), "leverage"), ["warn"]);
});

test("order-check: reduce-only against the account's position", async () => {
  const long = { state: clearinghouse([{ coin: "BTC", szi: "0.5" }]) };
  assert.deepEqual(level(await run({ coin: "BTC", side: "sell", size: "0.1", price: "47000", reduceOnly: true, user: USER }), "reduce-only"), ["reject"], "flat");
  assert.deepEqual(level(await run({ coin: "BTC", side: "buy", size: "0.1", price: "46000", reduceOnly: true, user: USER }, long), "reduce-only"), ["reject"], "same side");
  assert.deepEqual(level(await run({ coin: "BTC", side: "sell", size: "0.8", price: "47000", reduceOnly: true, user: USER }, long), "reduce-only"), ["warn"], "larger than position");
  const ok = await run({ coin: "BTC", side: "sell", size: "0.2", price: "47000", reduceOnly: true, user: USER }, long);
  assert.deepEqual(level(ok, "reduce-only"), ["ok"]);
  assert.deepEqual(level(ok, "margin"), [], "reduce-only needs no new margin");
});

test("order-check: exact reduce-only close is exempt from the $10 minimum", async () => {
  const dust = { state: clearinghouse([{ coin: "BTC", szi: "0.0001" }]) };
  const o = await run({ coin: "BTC", side: "sell", size: "0.0001", price: "47000", reduceOnly: true, user: USER }, dust);
  assert.deepEqual(level(o, "min-value"), ["ok"]);
  const notExact = await run({ coin: "BTC", side: "sell", size: "0.0001", price: "47000", user: USER }, dust);
  assert.deepEqual(level(notExact, "min-value"), ["reject"]);
});

test("order-check: flips, adds and reduces are told apart", async () => {
  const short = { state: clearinghouse([{ coin: "BTC", szi: "-0.5" }]) };
  const flip = await run({ coin: "BTC", side: "buy", size: "0.8", price: "46000", user: USER }, short);
  assert.deepEqual(level(flip, "position-flip"), ["warn"]);
  assert.match(find(flip, "position-flip")[0]!.detail, /0\.3 long/);
  assert.match(find(await run({ coin: "BTC", side: "buy", size: "0.2", price: "46000", user: USER }, short), "position")[0]!.detail, /reduces/);
  assert.match(find(await run({ coin: "BTC", side: "sell", size: "0.2", price: "47000", user: USER }, short), "position")[0]!.detail, /adds/);
});

test("order-check: margin uses Hyperliquid's max trade size and the account's leverage setting", async () => {
  const active = { leverage: { type: "cross", value: 5 }, maxTradeSzs: ["0.05", "0.05"], availableToTrade: ["470.0", "470.0"], markPx: "46852.0" };
  const tooBig = await run({ coin: "BTC", side: "buy", size: "0.1", price: "46000", user: USER }, { active });
  assert.deepEqual(level(tooBig, "margin"), ["reject"]);
  const tight = await run({ coin: "BTC", side: "buy", size: "0.048", price: "46000", user: USER }, { active });
  assert.deepEqual(level(tight, "margin"), ["warn"]);
  const mismatch = await run({ coin: "BTC", side: "buy", size: "0.01", price: "46000", leverage: 10, user: USER }, { active });
  assert.deepEqual(level(mismatch, "leverage-setting"), ["warn"]);
  assert.equal((mismatch.account?.leverageSetting as { value: number }).value, 5);
});

test("order-check: an API wallet passed as user is called out", async () => {
  const o = await run(
    { coin: "BTC", side: "buy", size: "0.01", price: "46000", user: "0x57ea93cf8e94a4673c9774e607a4c2f962d2caae" },
    { state: clearinghouse([], "0.0", "0.0"), role: { role: "agent", data: { user: USER } }, active: { leverage: { type: "cross", value: 20 }, maxTradeSzs: ["0.0", "0.0"], availableToTrade: ["0.0", "0.0"] } },
  );
  assert.match(find(o, "account")[0]!.detail, /API wallet/);
  assert.equal(o.verdict, "reject");
});

test("order-check: builder-dex accounts are read on their own dex", async () => {
  const calls: Record<string, unknown>[] = [];
  const o = await run({ coin: "xyz:TSLA", side: "buy", size: "1", price: "350", user: USER }, {}, calls);
  assert.equal(o.market.dex, "xyz");
  assert.ok(calls.some((c) => c.type === "clearinghouseState" && c.dex === "xyz"), JSON.stringify(calls));
  assert.ok(calls.some((c) => c.type === "activeAssetData" && c.coin === "xyz:TSLA"));
});

test("order-check: spot balances are checked on the right token", async () => {
  const spotState = { balances: [{ coin: "USDC", token: 0, total: "100.0", hold: "60.0", entryNtl: "0" }, { coin: "HYPE", token: 150, total: "3.0", hold: "0.0", entryNtl: "0" }] };
  assert.deepEqual(level(await run({ coin: "HYPE/USDC", side: "buy", size: "1", price: "62", user: USER }, { spotState }), "spot-balance"), ["reject"], "40 USDC free < 62");
  assert.deepEqual(level(await run({ coin: "HYPE/USDC", side: "sell", size: "2", price: "63", user: USER }, { spotState }), "spot-balance"), ["ok"]);
  assert.deepEqual(level(await run({ coin: "HYPE/USDC", side: "sell", size: "2", price: "63", reduceOnly: true, user: USER }, { spotState }), "reduce-only"), ["warn"]);
});

test("order-check: input is strict", () => {
  assert.equal(orderCheck.input.safeParse({ coin: "BTC", side: "buy", size: "1", extra: 1 }).success, false);
  assert.equal(orderCheck.input.safeParse({ coin: "BTC", side: "buy", size: "0" }).success, false);
  assert.equal(orderCheck.input.safeParse({ coin: "BTC", side: "buy", size: "1e-3" }).success, false);
  assert.equal(orderCheck.input.safeParse({ coin: "BTC", side: "long", size: "1" }).success, false);
  assert.equal(orderCheck.input.safeParse({ coin: "BTC", side: "buy", size: "1", leverage: 2.5 }).success, false);
});

// Live smoke test for Metron against Hyperliquid's real info API. Runs every skill on its example input and on
// extra cases, checks the answers against independent reads of the same API, and prints a condensed view of each.
//
//   node e2e/metron-live.ts                 (Metron uses no language model)

import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createChains } from "../src/chains.ts";
import { createNet } from "../src/net.ts";
import { runSkill } from "../src/runtime.ts";
import type { SkillDef, SkillRun } from "../src/types.ts";
import { metron } from "../src/agents/metron/index.ts";
import { ADVICE, assertNumbersTrace, sentences } from "../test/metron-fakes.ts";

const net = createNet();
const chains = createChains({ net });
const deps = { net, chains };
const skill = (id: string) => metron.skills.find((s) => s.id === id) as SkillDef;
const info = <T>(body: Record<string, unknown>) => chains.hlInfo<T>(body);

let failures = 0;

async function call(id: string, inputValue: unknown, view: (o: any) => unknown, check?: (r: SkillRun<any>) => void | Promise<void>) {
  // Hyperliquid rate-limits by request weight per IP; account reads fan out over every builder dex, so pace the run.
  await new Promise((r) => setTimeout(r, 1500));
  const r = await runSkill(skill(id), inputValue, deps);
  const label = `${id} ${JSON.stringify(inputValue)}`;
  try {
    if (check) await check(r);
    else assert.equal(r.ok, true, r.ok ? "" : `${r.error.code}: ${r.error.message}`);
    // Every answer except trader-style (which has its narrative) carries a reading built from its own numbers.
    if (r.ok && id !== "metron/trader-style") {
      const o = r.output as { reading?: unknown };
      assert.equal(typeof o.reading, "string", "reading is always present");
      const n = sentences(o.reading as string).length;
      assert.ok(n >= 1 && n <= 3, `1 to 3 sentences, got ${n}`);
      assert.doesNotMatch(o.reading as string, ADVICE);
      assertNumbersTrace(o.reading as string, o);
    }
    console.log(`\nPASS ${label} (${r.ms} ms)`);
  } catch (e) {
    failures++;
    console.log(`\nFAIL ${label}: ${(e as Error).message}`);
  }
  if (r.ok && typeof (r.output as { reading?: unknown }).reading === "string") console.log(`READING: ${(r.output as { reading: string }).reading}`);
  console.log(JSON.stringify(r.ok ? view(r.output) : r.error, null, 1).slice(0, 2500));
  // trader-style reads up to five fill pages plus funding, portfolio and candles: most of a minute's request weight.
  if (id === "metron/trader-style") await new Promise((res) => setTimeout(res, 30_000));
  return r;
}

const ok = (r: SkillRun<any>): any => {
  assert.ok(r.ok, r.ok ? "" : `${r.error.code}: ${r.error.message}`);
  return r.output;
};
const notFound = (r: SkillRun) => {
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, "not_found");
};
const bandView = (b: any) => `±${b.withinPct}% bid ${b.bid.coins} ($${b.bid.usd}) ask ${b.ask.coins} ($${b.ask.usd}) imb ${b.imbalance} [${b.resolution}${b.complete ? "" : ", incomplete"}]`;
const depthView = (o: any) => ({ summary: o.summary, status: o.status, market: o.market, bestBid: o.bestBid, bestAsk: o.bestAsk, spread: o.spread, bands: o.bands?.map(bandView), liquidity: o.liquidity, order: o.order, notes: o.notes });

console.log(`Metron live smoke, ${new Date().toISOString()}`);

// Every example input must run.
for (const s of metron.skills) await call(s.id, s.example, (o) => o.summary ?? Object.keys(o));

// ---------------------------------------------------------------------------------------------------------------
// book-depth

await call("metron/book-depth", { coin: "BTC", size: 5 }, depthView, async (r) => {
  const o = ok(r);
  assert.equal(o.status, "ok");
  assert.ok(o.bestBid.px < o.bestAsk.px, "book is not crossed");
  const mids = await info<Record<string, string>>({ type: "allMids" });
  const ref = Number(mids.BTC);
  assert.ok(Math.abs(o.midPx - ref) / ref < 0.002, `mid ${o.midPx} vs allMids ${ref}`);
  for (let i = 1; i < o.bands.length; i++) assert.ok(o.bands[i].bid.coins >= o.bands[i - 1].bid.coins * 0.95, "wider bands hold at least as much");
  assert.ok(o.order.buy.avgPx >= o.bestAsk.px && o.order.sell.avgPx <= o.bestBid.px);
  assert.ok(o.order.buy.slippageBps >= 0 && o.order.sell.slippageBps >= 0);
});
await call("metron/book-depth", { coin: "HYPE/USDC", notionalUsd: 25_000 }, depthView, (r) => {
  const o = ok(r);
  assert.equal(o.market.coin, "@107");
  assert.equal(o.market.kind, "spot");
});
await call("metron/book-depth", { coin: "xyz:TSLA", size: 10 }, depthView);
// A pair quoted in USDT0: the dollar size is converted at USDT0's own spot price. (HYPE/USDH exists but had an empty book when checked.)
await call("metron/book-depth", { coin: "HYPE/USDT0", notionalUsd: 5_000 }, depthView, (r) => {
  const o = ok(r);
  assert.equal(o.market.quote, "USDT0");
  assert.ok(o.market.quoteUsd > 0.95 && o.market.quoteUsd < 1.05);
  assert.equal(o.status, "ok");
  assert.ok(Math.abs(o.order.buy.filledUsd - 5_000) < 0.05 || !o.order.buy.canFill);
});
// flx settles in USDH and has no live market at the time of writing; a delisted builder perp is an empty book.
await call("metron/book-depth", { coin: "flx:GOLD" }, (o) => ({ summary: o.summary, market: o.market }), (r) => {
  const o = ok(r);
  assert.equal(o.market.quote, "USDH");
  assert.equal(o.status, "empty_book");
});
await call("metron/book-depth", { coin: "HYPE", size: 5_000_000 }, (o) => ({ summary: o.summary, buy: o.order.buy, notes: o.notes }), (r) => {
  const o = ok(r);
  assert.equal(o.order.buy.canFill, false, "5M HYPE should exceed the visible book");
});
await call("metron/book-depth", { coin: "MATIC" }, (o) => o, (r) => {
  const o = ok(r);
  assert.equal(o.status, "empty_book");
});
await call("metron/book-depth", { coin: "BTCC" }, () => null, notFound);

// ---------------------------------------------------------------------------------------------------------------
// validator-board

await call("metron/validator-board", { sortBy: "apr" }, (o) => ({ summary: o.summary, counts: o.counts, top: o.validators.slice(0, 5).map((v: any) => [v.name, v.stakeHype, v.commissionPct, v.week, v.flags.map((f: any) => f.code)]), flagged: o.validators.filter((v: any) => v.flags.length).map((v: any) => [v.name, v.flags.map((f: any) => f.message)]) }), async (r) => {
  const o = ok(r);
  assert.ok(o.counts.validators > 10 && o.counts.active > 10);
  assert.ok(o.totalStakedHype > 1e8, "hundreds of millions of HYPE are staked");
  // The note says predictedApr already reflects commission: check it against the zero-commission validators.
  const zero = o.validators.find((v: any) => v.active && !v.jailed && v.commissionPct === 0 && v.week.uptimePct === 100);
  if (zero) for (const v of o.validators.filter((x: any) => x.active && !x.jailed && x.week.uptimePct === 100)) {
    const expected = zero.week.predictedAprPct * (1 - v.commissionPct / 100);
    assert.ok(Math.abs(v.week.predictedAprPct - expected) < 0.002, `${v.name}: APR ${v.week.predictedAprPct} vs ${expected}`);
  }
});
await call("metron/validator-board", { user: "0xecb63caa47c7c4e77f60f1ce858cf28dc2b82b00" }, (o) => ({ summary: o.summary, delegator: o.delegator }), async (r) => {
  const o = ok(r);
  const s = await info<{ delegated: string }>({ type: "delegatorSummary", user: "0xecb63caa47c7c4e77f60f1ce858cf28dc2b82b00" });
  assert.equal(o.delegator.delegatedHype, Number(Number(s.delegated).toFixed(8)));
});
await call("metron/validator-board", { user: privateKeyToAccount(generatePrivateKey()).address }, (o) => ({ summary: o.summary, delegator: o.delegator }), (r) => {
  assert.equal(ok(r).delegator.status, "no_staking");
});

// ---------------------------------------------------------------------------------------------------------------
// funding-board

await call("metron/funding-board", { side: "negative", limit: 5 }, (o) => ({ summary: o.summary, considered: o.marketsConsidered, market: o.market, next: o.nextFundingAt, top: o.markets }), (r) => {
  for (const m of ok(r).markets) assert.ok(m.hourlyRatePct < 0 && m.openInterestUsd >= 1_000_000);
});
await call("metron/funding-board", { side: "both", limit: 8, includeBuilderDexes: true }, (o) => ({ summary: o.summary, considered: o.marketsConsidered, rows: o.markets.map((m: any) => [m.coin, m.dex, m.hourlyRatePct, m.openInterestUsd]), notes: o.notes }), (r) => {
  const o = ok(r);
  assert.ok(o.notes.some((n: string) => /builder dex\(es\) scanned/.test(n)));
});

// ---------------------------------------------------------------------------------------------------------------
// account-book, liq-distance, trader-style

const acct = "0xecb63caa47c7c4e77f60f1ce858cf28dc2b82b00";
await call("metron/account-book", { address: acct }, (o) => ({ summary: o.summary, positions: o.positions?.slice(0, 3), totals: o.totals, riskFlags: o.riskFlags }), (r) => {
  const o = ok(r);
  assert.equal(o.status, "active");
  assert.ok(o.positionCount > 0 && o.totals.reportedTotalUsd > 0);
});
await call("metron/account-book", { address: privateKeyToAccount(generatePrivateKey()).address }, (o) => o, (r) => {
  assert.equal(ok(r).status, "no_activity");
});
await call("metron/liq-distance", { address: "0x45d26f28196d226497130c4bac709d808fed4029", thresholdPct: 15 }, (o) => ({ summary: o.summary, level: o.level, positions: o.positions.slice(0, 4) }));
const styleView = (o: any) => ({ summary: o.summary, style: o.style, confidence: o.confidence, styleReason: o.styleReason, traits: o.traits, narrative: o.narrative, roundTrips: o.roundTrips, notes: o.notes });
const styleCheck = (r: SkillRun<any>) => {
  const o = ok(r);
  assert.ok(o.status === "active" ? o.trades.fills > 0 : o.status === "no_trades");
  if (o.status !== "active") return;
  assert.equal(o.basis, "rules");
  assert.ok(["high", "medium", "low"].includes(o.confidence));
  assert.ok(o.traits.length <= 3);
  assert.ok(o.narrative.split(/\s+/).length <= 120, "narrative of at most 120 words");
  assert.match(o.narrative, /not advice/);
  if (o.roundTrips.closed < 30 && !["market-maker", "grid-bot", "execution-algo", "accumulator", "funding-harvester"].includes(o.style)) assert.equal(o.confidence, "low");
};
await call("metron/trader-style", { address: "0xf5d81a135f756ca16544e53c20fc20643ec3ad53", days: 7 }, styleView, styleCheck);
// An HLP market-making sub-vault: resting orders on both sides of many books.
await call("metron/trader-style", { address: "0x010461c14e146ac35fe42271bdc1134ee31c703a", days: 1 }, styleView, (r) => {
  styleCheck(r);
  const o = ok(r);
  if (o.status === "active") assert.equal(o.style, "market-maker");
});

console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`}`);
process.exitCode = failures === 0 ? 0 : 1;

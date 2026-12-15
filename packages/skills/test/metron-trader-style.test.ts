import assert from "node:assert/strict";
import { test } from "node:test";
import { traderStyle } from "../src/agents/metron/index.ts";
import type { FillRaw } from "../src/agents/metron/shared.ts";
import { profile } from "../src/agents/metron/trader-style.ts";
import { narrative, RULES } from "../src/agents/metron/trader-style-rules.ts";
import { runSkill } from "../src/runtime.ts";
import { deps, NOW, out, type Handler } from "./metron-fakes.ts";

// Synthetic fill sets, one per archetype the rules support. No network: every Hyperliquid answer is faked.

const M = 60_000;
const H = 3_600_000;
const D = 86_400_000;
const USER = "0x45d26f28196d226497130c4bac709d808fed4029";
const OTHER = "0x1111111111111111111111111111111111111111";

let seq = 0;
function fill(o: Partial<FillRaw>): FillRaw {
  seq++;
  return {
    coin: "BTC",
    px: "100",
    sz: "1",
    side: "B",
    time: NOW - D,
    startPosition: "0",
    dir: "Open Long",
    closedPnl: "0",
    hash: `0x${seq.toString(16).padStart(64, "0")}`,
    oid: seq,
    crossed: true,
    fee: "0.05",
    tid: seq,
    feeToken: "USDC",
    twapId: null,
    ...o,
  };
}

interface TripSpec {
  coin?: string;
  long?: boolean;
  t: number;
  holdMs: number;
  entry: number;
  exit: number;
  sz: number;
  crossed?: boolean;
  fee?: number;
  adds?: { px: number; sz: number; dt: number }[];
  liquidated?: boolean;
  closeLiquidationOf?: string;
}

/** One round trip: an opening fill, optional adds, and one closing fill with the matching closedPnl. */
function trip(s: TripSpec): FillRaw[] {
  const coin = s.coin ?? "BTC";
  const sign = s.long === false ? -1 : 1;
  const openSide = sign > 0 ? "B" : "A";
  const openDir = sign > 0 ? "Open Long" : "Open Short";
  const crossed = s.crossed ?? true;
  const fee = String(s.fee ?? 0.05);
  const out: FillRaw[] = [fill({ coin, px: String(s.entry), sz: String(s.sz), side: openSide, time: s.t, startPosition: "0", dir: openDir, crossed, fee })];
  let size = s.sz;
  let cost = s.entry * s.sz;
  for (const a of s.adds ?? []) {
    out.push(fill({ coin, px: String(a.px), sz: String(a.sz), side: openSide, time: s.t + a.dt, startPosition: String(sign * size), dir: openDir, crossed, fee }));
    size += a.sz;
    cost += a.px * a.sz;
  }
  const pnl = (s.exit - cost / size) * size * sign;
  const liquidatedUser = s.liquidated ? USER : s.closeLiquidationOf;
  out.push(
    fill({
      coin,
      px: String(s.exit),
      sz: String(size),
      side: sign > 0 ? "A" : "B",
      time: s.t + s.holdMs,
      startPosition: String(sign * size),
      dir: sign > 0 ? "Close Long" : "Close Short",
      closedPnl: String(pnl),
      crossed,
      fee,
      ...(liquidatedUser ? { liquidation: { liquidatedUser, markPx: String(s.exit), method: "market" } } : {}),
    }),
  );
  return out;
}

interface Fake {
  funding?: { time: number; delta: { type: string; coin: string; usdc: string; szi: string; fundingRate: string } }[];
  accountValue?: [number, string][];
  candles?: Record<string, { t: number; c: string }[]>;
}

function handlerFor(fills: FillRaw[], fake: Fake = {}): Handler {
  const sorted = [...fills].sort((a, b) => a.time - b.time);
  return (body) => {
    switch (body.type) {
      case "userFillsByTime":
        return sorted.filter((f) => f.time >= (body.startTime as number) && f.time <= (body.endTime as number)).slice(0, 2000);
      case "userFunding":
        return (fake.funding ?? []).filter((r) => r.time >= (body.startTime as number)).slice(0, 500);
      case "portfolio": {
        const h = fake.accountValue ?? [];
        return ["day", "week", "month", "allTime"].map((p) => [p, { accountValueHistory: h, pnlHistory: [], vlm: "0" }]);
      }
      case "candleSnapshot":
        return fake.candles?.[(body.req as { coin: string }).coin] ?? [];
      default:
        throw new Error(`unexpected info call ${JSON.stringify(body)}`);
    }
  };
}

async function styleOf(fills: FillRaw[], days: number, fake: Fake = {}) {
  return out(await runSkill(traderStyle, { address: USER, days }, deps(handlerFor(fills, fake)).deps));
}

// ---------------------------------------------------------------------------------------------------------------
// Every number in the narrative must be one of the output's numbers, at the narrative's precision.

function numericLeaves(x: unknown, acc: number[] = []): number[] {
  if (typeof x === "number" && Number.isFinite(x)) acc.push(x);
  else if (Array.isArray(x)) for (const y of x) numericLeaves(y, acc);
  else if (x && typeof x === "object") for (const y of Object.values(x)) numericLeaves(y, acc);
  return acc;
}

function assertTraceable(o: any) {
  const { narrative: text, ...rest } = o;
  const leaves = numericLeaves(rest);
  const body = String(text).replace(/0x[0-9a-fA-F]+…[0-9a-fA-F]+/g, "ADDR");
  const tokens = body.match(/\d[\d,]*(?:\.\d+)?/g) ?? [];
  assert.ok(tokens.length >= 3, "a narrative states numbers");
  for (const tok of tokens) {
    const plain = tok.replace(/,/g, "");
    const decimals = plain.includes(".") ? plain.split(".")[1]!.length : 0;
    const value = Number(plain);
    const f = 10 ** decimals;
    const found = leaves.some((v) => Math.abs(Math.round(Math.abs(v) * f) / f - value) < 1e-9);
    assert.ok(found, `narrative number ${tok} does not come from the metrics: ${text}`);
  }
}

function assertNarrative(o: any) {
  assert.equal(typeof o.narrative, "string");
  assert.ok(o.narrative.split(/\s+/).length <= RULES.narrativeMaxWords, `too long: ${o.narrative}`);
  assert.match(o.narrative, /not advice/);
  assert.match(o.narrative, /In the last (day|\d+ days)/, "states the window");
  assert.match(o.narrative, /confidence/i, "states the confidence and its sample");
  assert.doesNotMatch(o.narrative, /—|you should|we recommend|buy |sell /i);
  assert.equal(o.basis, "rules");
  assertTraceable(o);
}

// ---------------------------------------------------------------------------------------------------------------
// Archetypes

const marketMakerFills = () =>
  Array.from({ length: 400 }, (_, i) =>
    trip({ coin: i % 2 ? "ETH" : "BTC", long: i % 2 === 0, t: NOW - 30 * H + i * 4 * M, holdMs: 2 * M, entry: 100, exit: i % 2 === 0 ? 100.02 : 99.98, sz: 1, crossed: false, fee: -0.001 }),
  ).flat();

test("archetype: a market maker (maker fills on both sides, many per day, tiny edge)", async () => {
  const o = await styleOf(marketMakerFills(), 2);
  assert.equal(o.style, "market-maker");
  assert.equal(o.confidence, "high");
  assert.equal(o.execution.makerVolumeSharePct, 100);
  assert.ok(o.execution.twoSidedMakerHoursPct >= RULES.mmTwoSidedPct);
  assert.ok(o.trades.fillsPerActiveDay >= RULES.mmFillsPerDay);
  assert.ok(o.pnl.netEdgeBps > 0 && o.pnl.netEdgeBps < 5);
  assert.match(o.narrative, /consistent with market making/);
  assert.match(o.narrative, /maker rebates/);
  assertNarrative(o);
});

const scalperFills = () =>
  Array.from({ length: 60 }, (_, i) => {
    const day = Math.floor(i / 6);
    const t = NOW - (12 - day) * D + (9 + (i % 6)) * H - (NOW % D);
    const win = i % 5 < 3;
    return trip({ coin: ["BTC", "ETH", "SOL"][i % 3], t, holdMs: 5 * M, entry: 100, exit: win ? 100.3 : 99.8, sz: 10 });
  }).flat();

test("archetype: a scalper (minutes-long round trips, taker)", async () => {
  const o = await styleOf(scalperFills(), 14);
  assert.equal(o.style, "scalper");
  assert.equal(o.confidence, "medium", "60 closed round trips is a medium sample");
  assert.equal(o.holding.medianHoldMinutes, 5);
  assert.equal(o.holding.shareInBandPct, 100);
  assert.equal(o.roundTrips.closed, 60);
  assert.equal(o.roundTrips.winRatePct, 60);
  assert.ok(o.traits.some((t: any) => t.code === "mostly-taker"));
  assert.ok(o.traits.some((t: any) => t.code === "daily-schedule"), "trades six hours a day");
  assert.match(o.narrative, /consistent with scalping/);
  assertNarrative(o);
});

test("archetype: a swing trader (positions held for days)", async () => {
  const fills = Array.from({ length: 35 }, (_, i) =>
    trip({ coin: ["BTC", "ETH", "SOL"][i % 3], t: NOW - 88 * D + i * 2.4 * D, holdMs: 3 * D, entry: 100, exit: i % 3 ? 104 : 97, sz: 5, long: i % 4 !== 0 }),
  ).flat();
  const o = await styleOf(fills, 90);
  assert.equal(o.style, "swing");
  assert.equal(o.confidence, "medium");
  assert.equal(o.holding.medianHoldDays, 3);
  assert.match(o.narrative, /consistent with swing trading/);
  assertNarrative(o);
});

test("archetype: martingale-style averaging down (adds bigger as price falls)", async () => {
  const fills = Array.from({ length: 35 }, (_, i) =>
    trip({
      t: NOW - 40 * D + i * D,
      holdMs: 5 * H,
      entry: 100,
      adds: [
        { px: 98, sz: 2, dt: H },
        { px: 96, sz: 4, dt: 2 * H },
      ],
      exit: i % 7 === 0 ? 90 : 97.5,
      sz: 1,
    }),
  ).flat();
  const o = await styleOf(fills, 45);
  assert.equal(o.style, "martingale");
  assert.equal(o.confidence, "medium");
  assert.equal(o.averagingDown.sharePct, 100);
  assert.equal(o.averagingDown.medianLargestAddToFirstEntry, 4);
  assert.ok(!o.traits.some((t: any) => t.code === "adds-to-losers"), "the style already says it");
  assert.match(o.narrative, /martingale-style averaging down/);
  assertNarrative(o);
});

test("archetype: a revenge trader (bigger positions right after losses)", async () => {
  const fills: FillRaw[] = [];
  let t = NOW - 20 * D;
  let lastWasLoss = false;
  for (let i = 0; i < 40; i++) {
    const loss = i % 2 === 0;
    fills.push(...trip({ coin: "ETH", t, holdMs: 2 * H, entry: 100, exit: loss ? 99 : 101, sz: lastWasLoss ? 3 : 1 }));
    lastWasLoss = loss;
    t += 3 * H;
  }
  const o = await styleOf(fills, 30);
  const revenge = o.traits.find((x: any) => x.code === "sizes-up-after-losses");
  assert.ok(revenge, JSON.stringify(o.traits));
  assert.equal(revenge.evidence.sizeAfterLossVsWin, 3);
  assert.equal(o.afterOutcome.nextAfterLoss, 20);
  assert.equal(o.afterOutcome.nextAfterWin, 19);
  assert.match(o.narrative, /3x larger right after a loss/);
  assertNarrative(o);
});

test("archetype: losers held longer than winners (disposition effect)", async () => {
  const fills = Array.from({ length: 20 }, (_, i) =>
    trip({ coin: "SOL", t: NOW - 25 * D + i * D, holdMs: i % 2 ? 5 * H : H, entry: 100, exit: i % 2 ? 98 : 102, sz: 2 }),
  ).flat();
  const o = await styleOf(fills, 30);
  const d = o.traits.find((x: any) => x.code === "holds-losers-longer");
  assert.ok(d, JSON.stringify(o.traits));
  assert.equal(o.holding.loserToWinnerHoldRatio, 5);
  assertNarrative(o);
});

test("archetype: a tiny sample gets low confidence and says why", async () => {
  const fills = [0, 1, 2, 3].flatMap((i) => trip({ t: NOW - (10 - i) * D, holdMs: 30 * M, entry: 100, exit: 101, sz: 1 }));
  const o = await styleOf(fills, 30);
  assert.equal(o.confidence, "low");
  assert.equal(o.roundTrips.closed, 4);
  assert.match(o.narrative, /Low confidence: 4 closed round trips is too small a sample/);
  assertNarrative(o);
});

test("archetype: an account that was liquidated, at high leverage", async () => {
  const fills: FillRaw[] = [];
  for (let i = 0; i < 12; i++) {
    const liq = i % 4 === 3;
    fills.push(...trip({ coin: "BTC", t: NOW - 20 * D + i * D, holdMs: 6 * H, entry: 100, exit: liq ? 95 : 101, sz: 10, liquidated: liq }));
  }
  // A fill where this account took the other side of someone else's liquidation is not its own liquidation.
  fills.push(...trip({ coin: "ETH", t: NOW - 3 * D, holdMs: H, entry: 50, exit: 51, sz: 1, closeLiquidationOf: OTHER }));
  const o = await styleOf(fills, 30, { accountValue: [[NOW - 40 * D, "50"]] });
  assert.equal(o.liquidations.events, 3);
  assert.equal(o.liquidations.fills, 3);
  assert.equal(o.liquidations.counterpartyFills, 1);
  assert.equal(o.liquidations.realizedPnlUsd, -150);
  assert.equal(o.traits[0].code, "liquidated", "a liquidation is the first trait");
  assert.ok(o.traits.some((t: any) => t.code === "high-leverage"));
  assert.equal(o.leverage.peakGrossLeverage, 20, "10 BTC at 100 on a $50 account");
  assert.match(o.narrative, /was liquidated 3 times/);
  assert.ok(o.notes.some((n: string) => /other side of another account's liquidation/.test(n)));
  assertNarrative(o);
});

test("archetype: TWAP execution", async () => {
  const fills = Array.from({ length: 40 }, (_, i) =>
    fill({ coin: "HYPE", px: String(30 + i * 0.01), sz: "10", time: NOW - 5 * H + i * 30_000, startPosition: String(i * 10), twapId: 3156, hash: `0x${"0".repeat(64)}` }),
  );
  const o = await styleOf(fills, 1);
  assert.equal(o.style, "execution-algo");
  assert.equal(o.execution.twapFillSharePct, 100);
  assertNarrative(o);
});

test("archetype: a grid bot (one repeated size, resting orders, around the clock)", async () => {
  const fills = Array.from({ length: 72 }, (_, i) =>
    trip({ coin: "BTC", t: NOW - 3 * D + i * H, holdMs: 40 * M, entry: 100 - (i % 5), exit: 101 - (i % 5), sz: 0.5, crossed: false }),
  ).flat();
  const o = await styleOf(fills, 4);
  assert.equal(o.style, "grid-bot");
  assert.equal(o.execution.repeatedSizeOrderSharePct, 100);
  assert.equal(o.timing.activeUtcHours, 24);
  assertNarrative(o);
});

test("archetype: an accumulator (spot buys of one size, never sold)", async () => {
  const fills = Array.from({ length: 20 }, (_, i) => fill({ coin: "@107", px: String(60 + (i % 3)), sz: "10", time: NOW - 25 * D + i * D, dir: "Buy", startPosition: String(i * 10) }));
  const o = await styleOf(fills, 30);
  assert.equal(o.style, "accumulator");
  assert.equal(o.styleEvidence.oneSideSharePct, 100);
  assertNarrative(o);
});

test("archetype: a funding harvester (funding is the PnL, the position stays open)", async () => {
  const fills = [fill({ coin: "kPEPE", px: "0.01", sz: "1000000", side: "A", dir: "Open Short", time: NOW - 25 * D })];
  const funding = Array.from({ length: 480 }, (_, i) => ({
    time: NOW - 24 * D + i * H,
    delta: { type: "funding", coin: "kPEPE", usdc: "2.5", szi: "-1000000.0", fundingRate: "0.00025" },
  }));
  const o = await styleOf(fills, 30, { funding });
  assert.equal(o.style, "funding-harvester");
  assert.equal(o.funding.netUsd, 1200);
  assert.equal(o.funding.complete, true);
  assert.match(o.narrative, /Net funding of \$1,200/);
  assertNarrative(o);
});

test("momentum: entries in the direction of the prior 24 h move are trend-following", async () => {
  const start = NOW - 20 * D;
  const candles = Array.from({ length: 22 * 24 }, (_, i) => ({ t: start - 2 * D + i * H, c: String(100 * 1.002 ** i) }));
  const fills = Array.from({ length: 12 }, (_, i) => trip({ t: start + i * D, holdMs: 3 * H, entry: 100, exit: 101, sz: 1 })).flat();
  const o = await styleOf(fills, 30, { candles: { BTC: candles } });
  assert.equal(o.momentum.entriesChecked, 12);
  assert.equal(o.momentum.withTrendPct, 100);
  assert.ok(o.traits.some((t: any) => t.code === "trend-following"));
});

// ---------------------------------------------------------------------------------------------------------------
// Determinism and the absence of a model

test("the same fills always give the same answer, whatever order they arrive in", async () => {
  const fills = scalperFills();
  const a = await styleOf(fills, 14);
  const b = await styleOf([...fills].reverse(), 14);
  const c = await styleOf(fills, 14);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  const p1 = profile(fills, NOW - 14 * D, NOW, { user: USER });
  const p2 = profile([...fills].reverse(), NOW - 14 * D, NOW, { user: USER });
  assert.equal(narrative(p1, USER, 14, false), narrative(p2, USER, 14, false));
});

test("traits carry the numbers behind them, at most three", async () => {
  for (const fills of [marketMakerFills(), scalperFills()]) {
    const o = await styleOf(fills, 14);
    assert.ok(o.traits.length <= 3);
    for (const t of o.traits) {
      assert.ok(t.code && t.text);
      assert.ok(Object.values(t.evidence).some((v) => typeof v === "number"), `${t.code} needs numeric evidence`);
    }
  }
});

test("side reads that fail do not fail the profile", async () => {
  const fills = scalperFills();
  const sorted = [...fills].sort((a, b) => a.time - b.time);
  const handler: Handler = (body) => {
    if (body.type === "userFillsByTime") return sorted.filter((f) => f.time >= (body.startTime as number)).slice(0, 2000);
    throw new Error("down");
  };
  const o = out(await runSkill(traderStyle, { address: USER, days: 14 }, deps(handler).deps));
  assert.equal(o.style, "scalper");
  assert.equal(o.funding, null);
  assert.equal(o.leverage.peakGrossLeverage, null);
  assert.ok(o.notes.some((n: string) => /Funding payments could not be read/.test(n)));
  assertNarrative(o);
});

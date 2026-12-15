import assert from "node:assert/strict";
import { test } from "node:test";
import { metron, fundingBoard, accountBook, liqDistance, traderStyle } from "../src/agents/metron/index.ts";
import { dailyVolatilityPct, levelFor, LIQ_RULES, reachOf } from "../src/agents/metron/liq-distance.ts";
import { breakEvenHours, FUNDING_RULES, fundingRegime, rowFlags } from "../src/agents/metron/funding-board.ts";
import { ACCOUNT_RULES, exposureOf } from "../src/agents/metron/account-book.ts";
import { annualizedFundingPct, editDistance, loadSpot, resolveMarket, type FillRaw } from "../src/agents/metron/shared.ts";
import { fetchFills, MAX_PAGES, profile } from "../src/agents/metron/trader-style.ts";
import { NetError } from "../src/net.ts";
import { inputJsonSchema, runSkill } from "../src/runtime.ts";
import { SkillError, type SkillContext } from "../src/types.ts";
import { ADVICE, assertNumbersTrace, ctxOf, deps, marketHandler, NOW, out, sentences, type Handler } from "./metron-fakes.ts";

// ---------------------------------------------------------------------------------------------------------------
// Catalog conventions

test("metron exposes exactly six skills with documented, strict inputs and valid examples", () => {
  assert.equal(metron.id, "metron");
  assert.equal(metron.name, "Metron");
  assert.ok(metron.tagline.length > 10 && metron.description.length > 200);
  assert.doesNotMatch(`${metron.tagline} ${metron.description}`, /AI-powered|—|revolution|seamless|cutting-edge/i);
  const ids = new Set<string>();
  for (const s of metron.skills) {
    assert.ok(s.id.startsWith("metron/") && s.agent === "metron", s.id);
    assert.ok(!ids.has(s.id));
    ids.add(s.id);
    assert.match(s.priceUsd, /^\d+\.\d+$/);
    assert.ok(s.description.length > 80 && s.summary.length > 10);
    assert.ok((s.timeoutMs ?? 0) > 0, `${s.id} needs a timeout`);
    assert.doesNotMatch(`${s.summary} ${s.description}`, /—/, `${s.id} wording`);
    const schema = inputJsonSchema(s) as { properties: Record<string, { description?: string }>; additionalProperties?: boolean };
    assert.equal(schema.additionalProperties, false, `${s.id} must be strict`);
    for (const [k, p] of Object.entries(schema.properties)) assert.ok(p.description && p.description.length > 10, `${s.id}.${k} needs a description`);
    assert.ok(s.input.safeParse(s.example).success, `${s.id} example must parse`);
    assert.ok(!s.input.safeParse({ ...(s.example as object), extra: 1 }).success, `${s.id} must refuse unknown keys`);
  }
  assert.deepEqual(
    Object.fromEntries(metron.skills.map((s) => [s.id, s.priceUsd])),
    {
      "metron/book-depth": "0.005",
      "metron/funding-board": "0.005",
      "metron/account-book": "0.01",
      "metron/liq-distance": "0.01",
      "metron/trader-style": "0.03",
      "metron/validator-board": "0.005",
    },
  );
});

test("helpers: annualized funding and edit distance", () => {
  assert.equal(annualizedFundingPct(0.0000125), 10.95);
  assert.equal(annualizedFundingPct(-0.00014), -122.64);
  assert.equal(editDistance("BTCC", "BTC"), 1);
  assert.equal(editDistance("ETH", "ETH"), 0);
});

test("spot prices come from traded pairs only, USDC first then through priced quotes", async () => {
  const spot = await loadSpot(ctxOf(deps(marketHandler()).deps));
  assert.equal(spot.usdPrice.get(0), 1);
  assert.equal(spot.usdPrice.get(150), 61.6); // the USDC pair has more USD volume than the USDH pair
  assert.equal(spot.usdPrice.get(360), 0.999);
  assert.equal(spot.usdPrice.has(277), false, "an idle pair must not set a price");
});

// ---------------------------------------------------------------------------------------------------------------
// Market names (shared by book-depth)

test("resolveMarket: perps, spot by name, index and base token, non-USDC quotes, builder dexes", async () => {
  const { deps: d, calls } = deps(marketHandler());
  const ctx = ctxOf(d);
  const btc = await resolveMarket(ctx, "btc");
  assert.deepEqual(
    { kind: btc.kind, coin: btc.coin, dex: btc.dex, quote: btc.quote, quoteUsd: btc.quoteUsd, markPx: btc.markPx, szDecimals: btc.szDecimals },
    { kind: "perp", coin: "BTC", dex: "main", quote: "USDC", quoteUsd: 1, markPx: 46750, szDecimals: 5 },
  );
  assert.equal((await resolveMarket(ctx, "MATIC")).delisted, true);

  const hype = await resolveMarket(ctx, "HYPE/USDC");
  assert.deepEqual({ kind: hype.kind, coin: hype.coin, label: hype.label, quoteUsd: hype.quoteUsd }, { kind: "spot", coin: "@107", label: "HYPE/USDC", quoteUsd: 1 });
  assert.equal((await resolveMarket(ctx, "@107")).label, "HYPE/USDC");
  assert.equal((await resolveMarket(ctx, "PURR")).coin, "PURR/USDC", "a bare name with no perp falls back to the USDC spot pair");
  const usdh = await resolveMarket(ctx, "HYPE/USDH");
  assert.deepEqual({ coin: usdh.coin, quote: usdh.quote, quoteUsd: usdh.quoteUsd }, { coin: "@232", quote: "USDH", quoteUsd: 0.999 });

  const tsla = await resolveMarket(ctx, "xyz:TSLA");
  assert.deepEqual({ coin: tsla.coin, dex: tsla.dex, quoteUsd: tsla.quoteUsd }, { coin: "xyz:TSLA", dex: "xyz", quoteUsd: 1 });
  assert.ok(calls.some((c) => c.type === "metaAndAssetCtxs" && c.dex === "xyz"));
  const gold = await resolveMarket(ctx, "flx:GOLD");
  assert.deepEqual({ quote: gold.quote, quoteUsd: gold.quoteUsd }, { quote: "USDH", quoteUsd: 0.999 }, "builder dex collateral is priced from spot");
});

test("resolveMarket: unknown names are not_found with close matches", async () => {
  const ctx = ctxOf(deps(marketHandler()).deps);
  await assert.rejects(resolveMarket(ctx, "BTCC"), (e: unknown) => e instanceof SkillError && e.code === "not_found" && /Did you mean: BTC/.test(e.message));
  await assert.rejects(resolveMarket(ctx, "nope:TSLA"), (e: unknown) => e instanceof SkillError && e.code === "not_found" && /xyz, flx/.test(e.message));
  await assert.rejects(resolveMarket(ctx, "xyz:TSLAA"), (e: unknown) => e instanceof SkillError && /Did you mean: xyz:TSLA/.test(e.message));
  await assert.rejects(resolveMarket(ctx, "@9999"), (e: unknown) => e instanceof SkillError && e.code === "not_found");
});

test("an upstream failure is upstream-coded, not a crash", async () => {
  const { deps: d } = deps(() => {
    throw new NetError("bad_status", "api.hyperliquid.xyz answered HTTP 502");
  });
  const r = await runSkill(fundingBoard, {}, d);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, "upstream_unavailable");
});

// ---------------------------------------------------------------------------------------------------------------
// funding-board

test("funding-board: ranks by side, applies the OI floor, skips delisted markets", async () => {
  const { deps: d } = deps(marketHandler());
  const both = out(await runSkill(fundingBoard, {}, d));
  assert.deepEqual(
    both.markets.map((m: any) => m.coin),
    ["APE", "HYPE", "BTC"],
  ); // kPEPE is below the $1M OI floor, MATIC is delisted
  assert.equal(both.markets[0].annualizedPct, -122.64);
  assert.equal(both.markets[0].payer, "shorts pay longs");
  assert.equal(both.markets[0].openInterestUsd, 1_452_000);
  assert.equal(both.marketsConsidered, 3);

  const pos = out(await runSkill(fundingBoard, { side: "positive", limit: 1 }, d));
  assert.deepEqual(pos.markets.map((m: any) => m.coin), ["HYPE"]);
  const neg = out(await runSkill(fundingBoard, { side: "negative", minOpenInterestUsd: 0 }, d));
  assert.deepEqual(neg.markets.map((m: any) => m.coin), ["APE", "kPEPE"]);
  assert.ok(neg.notes.some((n: string) => n.includes("Only 2")));

  const bad = await runSkill(fundingBoard, { limit: 51 }, d);
  assert.equal(bad.ok, false);
});

test("funding-board: summary, hourly cost, next payment, and builder dexes priced in their collateral", async () => {
  const { deps: d, calls } = deps(marketHandler());
  const main = out(await runSkill(fundingBoard, {}, d));
  assert.match(main.summary, /^3 perps with at least \$1,000,000 open interest; largest funding: APE at -0\.014% per hour/);
  assert.equal(main.markets[0].longPaysPer10kUsdPerHour, -1.4);
  assert.equal(main.markets[0].dex, "main");
  assert.equal(main.nextFundingAt, new Date(NOW + 3_600_000).toISOString());
  assert.ok(!calls.some((c) => c.dex), "builder dexes are not read unless asked");

  const all = out(await runSkill(fundingBoard, { includeBuilderDexes: true, side: "negative", minOpenInterestUsd: 1_000_000 }, d));
  // flx:GOLD: OI 1000 x mark 2648 x USDH 0.999 = 2,645,352.
  const gold = all.markets.find((m: any) => m.coin === "flx:GOLD");
  assert.equal(gold.dex, "flx");
  assert.equal(gold.openInterestUsd, 2_645_352);
  assert.equal(gold.volume24hUsd, 3_996_000);
  assert.deepEqual(all.markets.map((m: any) => m.coin), ["flx:GOLD", "APE"]);
  assert.ok(all.notes.some((n: string) => n.includes("2 builder dex")));
});

// ---------------------------------------------------------------------------------------------------------------
// account-book and liq-distance

const USER = "0x45d26f28196d226497130c4bac709d808fed4029";
const USER_CHECKSUM = "0x45d26f28196d226497130c4bAc709d808fEd4029";

const pos = (coin: string, szi: string, value: string, liq: string | null, lev: { type: "cross" | "isolated"; value: number }, upnl = "0.0") => ({
  type: "oneWay",
  position: {
    coin,
    szi,
    leverage: lev,
    entryPx: "1.0",
    positionValue: value,
    unrealizedPnl: upnl,
    returnOnEquity: "0.25",
    liquidationPx: liq,
    marginUsed: "100.0",
    maxLeverage: 40,
    cumFunding: { allTime: "-12.5", sinceOpen: "-10.0", sinceChange: "-1.0" },
  },
});

const ms = (v: string, ntl = "0.0", used = "0.0") => ({ accountValue: v, totalNtlPos: ntl, totalRawUsd: v, totalMarginUsed: used });

function accountHandler(opts: { unified?: boolean; empty?: boolean; failFlx?: boolean } = {}): Handler {
  const base = marketHandler();
  return (body) => {
    switch (body.type) {
      case "clearinghouseState":
        if (opts.empty) return { marginSummary: ms("0.0"), crossMarginSummary: ms("0.0"), crossMaintenanceMarginUsed: "0.0", withdrawable: "0.0", assetPositions: [], time: NOW };
        if (body.dex === "xyz")
          return {
            marginSummary: ms("1000.0", "7000.0"),
            crossMarginSummary: ms("1000.0", "0.0"),
            crossMaintenanceMarginUsed: "0.0",
            withdrawable: "0.0",
            assetPositions: [pos("xyz:TSLA", "20.0", "7000.0", "200.0", { type: "isolated", value: 5 })],
            time: NOW,
          };
        if (body.dex === "flx") {
          if (opts.failFlx) throw new Error("boom");
          return { marginSummary: ms("0.0"), crossMarginSummary: ms("0.0"), crossMaintenanceMarginUsed: "0.0", withdrawable: "0.0", assetPositions: [], time: NOW };
        }
        return {
          marginSummary: ms("10000.0", "150000.0", "9000.0"),
          crossMarginSummary: ms("10000.0", "150000.0", "9000.0"),
          crossMaintenanceMarginUsed: "6000.0",
          withdrawable: "1000.0",
          assetPositions: [
            // Long BTC: mark 50,000, liquidation 47,000 → 6% away. 20x cross.
            pos("BTC", "2.0", "100000.0", "47000.0", { type: "cross", value: 20 }, "1500.0"),
            // Short HYPE: mark 50, liquidation 80 → 60% away.
            pos("HYPE", "-1000.0", "50000.0", "80.0", { type: "cross", value: 5 }, "-200.0"),
            // No liquidation price.
            pos("APE", "10.0", "0.5", null, { type: "cross", value: 3 }),
          ],
          time: NOW,
        };
      case "spotClearinghouseState":
        if (opts.empty) return { balances: [] };
        return {
          balances: [
            { coin: "USDC", token: 0, total: "5000.0", hold: opts.unified ? "4000.0" : "0.0", entryNtl: "0.0" },
            { coin: "HYPE", token: 150, total: "10.0", hold: "0.0", entryNtl: "500.0" },
            { coin: "RUB", token: 277, total: "1000.0", hold: "0.0", entryNtl: "0.0" },
            { coin: "PURR", token: 1, total: "0.0", hold: "0.0", entryNtl: "0.0" },
          ],
        };
      case "frontendOpenOrders":
        if (opts.empty) return [];
        return body.dex === "xyz"
          ? [{ coin: "xyz:TSLA", side: "A", limitPx: "400", sz: "1", oid: 3, timestamp: NOW, isTrigger: true, reduceOnly: true }]
          : [{ coin: "BTC", side: "B", limitPx: "40000", sz: "0.1", oid: 1, timestamp: NOW, isTrigger: false, reduceOnly: false }];
      case "userAbstraction":
        return opts.unified ? "unifiedAccount" : "disabled";
      case "portfolio":
        return [["day", { accountValueHistory: [[NOW - 1000, "1.0"], [NOW, opts.empty ? "0.0" : "17000.0"]], pnlHistory: [], vlm: "0" }]];
      case "delegatorSummary":
        return { delegated: opts.empty ? "0.0" : "10.0", undelegated: "0.0", totalPendingWithdrawal: "0.0", nPendingWithdrawals: 0 };
      case "userVaultEquities":
        return opts.empty ? [] : [{ vaultAddress: "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303", equity: "100.0" }];
      default:
        return base(body);
    }
  };
}

test("account-book: positions, margin, spot, orders, totals and risk flags", async () => {
  const { deps: d, calls } = deps(accountHandler({ failFlx: true }));
  const o = out(await runSkill(accountBook, { address: USER }, d));
  assert.equal(o.address, USER_CHECKSUM);
  assert.equal(o.status, "active");
  assert.equal(o.positionCount, 4);
  const btc = o.positions.find((p: any) => p.coin === "BTC");
  assert.deepEqual(
    { side: btc.side, size: btc.size, markPx: btc.markPx, notional: btc.notionalUsd, liq: btc.liquidationPx, dist: btc.distanceToLiquidationPct, roe: btc.roePct, lev: btc.leverage, funding: btc.fundingSinceOpenUsd },
    { side: "long", size: 2, markPx: 50000, notional: 100000, liq: 47000, dist: 6, roe: 25, lev: { type: "cross", value: 20 }, funding: -10 },
  );
  const hype = o.positions.find((p: any) => p.coin === "HYPE");
  assert.equal(hype.side, "short");
  assert.equal(hype.distanceToLiquidationPct, 60);
  assert.equal(o.positions.find((p: any) => p.coin === "APE").distanceToLiquidationPct, null);
  assert.equal(o.positions.find((p: any) => p.coin === "xyz:TSLA").dex, "xyz");

  assert.equal(o.margin.accountValueUsd, 11000);
  assert.equal(o.margin.perDex.length, 2, "empty builder dexes are dropped");
  assert.equal(o.margin.perDex[0].crossLeverage, 15);

  // Spot: 5000 USDC + 10 HYPE at 61.6; RUB has no traded price; PURR has a zero balance.
  assert.equal(o.spot.totalUsd, 5616);
  assert.equal(o.spot.balances.length, 3);
  assert.equal(o.spot.balances.find((b: any) => b.coin === "RUB").valueUsd, null);
  assert.ok(o.notes.some((n: string) => n.includes("RUB")));
  assert.ok(o.notes.some((n: string) => n.includes("flx")), "a failing builder dex is reported");

  assert.deepEqual(o.openOrders, { count: 2, triggerCount: 1, reduceOnlyCount: 1 });
  assert.equal(o.staking.stakedHype, "10");
  assert.equal(o.totals.stakedValueUsd, 616);
  assert.equal(o.totals.vaultValueUsd, 100);
  assert.equal(o.totals.estimatedTotalUsd, 5616 + 11000 + 616 + 100);
  assert.equal(o.totals.reportedTotalUsd, 17000);

  const codes = o.riskFlags.map((f: any) => `${f.code}:${f.level}`);
  assert.ok(codes.includes("near_liquidation:warning"), codes.join());
  assert.ok(codes.includes("high_cross_leverage:warning"));
  assert.ok(codes.includes("maintenance_margin_high:warning"));
  assert.ok(codes.includes("high_account_leverage:warning"));
  assert.equal(o.riskFlags.filter((f: any) => f.code === "near_liquidation").length, 1);

  assert.ok(calls.every((c) => !("user" in c) || c.user === USER_CHECKSUM), "the normalized address is what is queried");
});

test("account-book: unified accounts do not count USDC on hold twice", async () => {
  const { deps: d } = deps(accountHandler({ unified: true }));
  const o = out(await runSkill(accountBook, { address: USER }, d));
  assert.equal(o.accountMode, "unifiedAccount");
  assert.equal(o.totals.estimatedTotalUsd, 5616 + 11000 + 616 + 100 - 4000);
  assert.ok(o.notes.some((n: string) => n.includes("unifiedAccount")));
});

test("account-book: an empty account is a plain no_activity answer", async () => {
  const { deps: d } = deps(accountHandler({ empty: true }));
  const o = out(await runSkill(accountBook, { address: USER }, d));
  assert.equal(o.status, "no_activity");
  assert.match(o.message, /no perp positions/);
});

test("account-book: malformed addresses are refused before any call", async () => {
  const { deps: d, calls } = deps(accountHandler());
  for (const address of ["0x123", "45d26f28196d226497130c4bac709d808fed4029", "0xZZd26f28196d226497130c4bac709d808fed4029", ""]) {
    const r = await runSkill(accountBook, { address }, d);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.code, "invalid_input");
  }
  assert.equal(calls.length, 0);
});

test("liq-distance: levels, ordering, adverse moves and cross ratio", async () => {
  assert.equal(levelFor(null, 10), "none");
  assert.equal(levelFor(5, 10), "danger");
  assert.equal(levelFor(10, 10), "danger");
  assert.equal(levelFor(15, 10), "watch");
  assert.equal(levelFor(25, 10), "none");

  const { deps: d } = deps(accountHandler());
  const o = out(await runSkill(liqDistance, { address: USER }, d));
  assert.equal(o.level, "danger");
  assert.deepEqual(o.positions.map((p: any) => p.coin), ["BTC", "xyz:TSLA", "HYPE", "APE"]);
  const btc = o.positions[0];
  assert.equal(btc.level, "danger");
  assert.deepEqual(btc.adverseMove, { direction: "price falls", pct: 6, pricePerUnit: 3000, lossAtLiquidationUsd: 6000 });
  assert.equal(o.positions[2].adverseMove.direction, "price rises");
  assert.equal(o.positions[3].adverseMove, null);
  assert.deepEqual(o.counts, { danger: 1, watch: 0, total: 4 });
  assert.equal(o.crossAccounts[0].maintenanceRatioPct, 60);
  assert.equal(o.crossAccounts[0].level, "watch");
  assert.match(o.summary, /Closest to liquidation: BTC long, 6% away/);

  const wide = out(await runSkill(liqDistance, { address: USER, thresholdPct: 3 }, d));
  assert.equal(wide.positions[0].level, "watch");
  assert.equal(wide.level, "watch");

  const empty = out(await runSkill(liqDistance, { address: USER }, deps(accountHandler({ empty: true })).deps));
  assert.equal(empty.level, "none");
  assert.match(empty.summary, /No open perp positions/);

  assert.equal((await runSkill(liqDistance, { address: USER, thresholdPct: 0 }, d)).ok, false);
});

// ---------------------------------------------------------------------------------------------------------------
// trader-style

const H = 3_600_000;
const fill = (over: Partial<FillRaw>): FillRaw => ({
  coin: "BTC",
  px: "50000.0",
  sz: "1.0",
  side: "B",
  time: NOW - 5 * H,
  startPosition: "0.0",
  dir: "Open Long",
  closedPnl: "0.0",
  hash: `0x${"0".repeat(64)}`,
  oid: 1,
  crossed: true,
  fee: "10.0",
  tid: 1,
  feeToken: "USDC",
  ...over,
});

const sampleFills: FillRaw[] = [
  // BTC round trip: open long at 07:00 UTC, close one hour later with +500.
  fill({ time: NOW - 5 * H, tid: 1, oid: 1 }),
  fill({ time: NOW - 4 * H, tid: 2, oid: 2, side: "A", startPosition: "1.0", dir: "Close Long", px: "50500.0", closedPnl: "500.0" }),
  // ETH round trip: short, closed at a loss after 30 minutes.
  fill({ coin: "ETH", px: "2000.0", sz: "10.0", side: "A", time: NOW - 3 * H, tid: 3, oid: 3, dir: "Open Short" }),
  fill({ coin: "ETH", px: "2010.0", sz: "10.0", side: "B", time: NOW - 2.5 * H, tid: 4, oid: 4, startPosition: "-10.0", dir: "Close Short", closedPnl: "-100.0", fee: "-1.0" }),
  // BTC again: open and close in 15 minutes, winning.
  fill({ time: NOW - 2 * H, tid: 5, oid: 5 }),
  fill({ time: NOW - 1.75 * H, tid: 6, oid: 6, side: "A", startPosition: "1.0", dir: "Close Long", px: "50100.0", closedPnl: "100.0" }),
  // A spot buy, with the fee paid in the base token.
  fill({ coin: "@107", px: "60.0", sz: "10.0", time: NOW - 1 * H, tid: 7, oid: 7, dir: "Buy", fee: "0.01", feeToken: "HYPE" }),
];

test("trader-style: metrics come straight from the fills", () => {
  const p = profile(sampleFills, NOW - 30 * 24 * H, NOW);
  assert.equal(p.trades.fills, 7);
  assert.equal(p.trades.orders, 7);
  assert.equal(p.trades.closingFills, 3);
  assert.equal(p.pnl.realizedPnlUsd, 500);
  assert.equal(p.pnl.feesUsd, 10 * 5 - 1);
  assert.equal(p.pnl.netAfterFeesUsd, 500 - 49);
  assert.deepEqual(p.pnl.otherFees, [{ token: "HYPE", amount: "0.01" }]);
  assert.equal(p.pnl.winRatePct, 66.7);
  assert.equal(p.pnl.bestFillPnlUsd, 500);
  assert.equal(p.pnl.worstFillPnlUsd, -100);
  assert.equal(p.topCoins[0]!.coin, "BTC");
  assert.equal(p.direction.openedLongNotionalUsd, 100000 + 600);
  assert.equal(p.direction.openedShortNotionalUsd, 20000);
  assert.equal(p.direction.bias, "long-biased");
  assert.equal(p.holding.roundTrips, 3);
  assert.equal(p.holding.medianHoldHours, 0.5);
  assert.equal(p.style, "day-trader", "a 30-minute median hold is day trading, not scalping (minutes)");
  assert.equal(p.roundTrips.closed, 3);
  assert.equal(p.roundTrips.wins, 2);
  assert.equal(p.roundTrips.winRatePct, 66.7);
  assert.equal(p.roundTrips.profitFactor, 5.14); // (480 + 80) / 109, each round trip net of its fees
  assert.equal(p.execution.makerVolumeSharePct, 0);
  assert.deepEqual(p.busiestHoursUtc, [{ hour: 9, fills: 2 }, { hour: 10, fills: 2 }, { hour: 7, fills: 1 }]);
  assert.equal(p.window.firstFill, new Date(NOW - 5 * H).toISOString());
});

test("trader-style: holding-time bands set the horizon label", () => {
  const trips = (holdH: number) =>
    [0, 1, 2].flatMap((i) => [
      fill({ time: NOW - (2100 - i * 700) * H, tid: i * 2 + 1, oid: i * 2 + 1 }),
      fill({ time: NOW - (2100 - i * 700) * H + holdH * H, tid: i * 2 + 2, oid: i * 2 + 2, side: "A", startPosition: "1.0", dir: "Close Long", closedPnl: "1.0" }),
    ]);
  const style = (holdH: number) => profile(trips(holdH), NOW - 90 * 24 * H, NOW).style;
  assert.equal(style(0.1), "scalper");
  assert.equal(style(20), "day-trader");
  assert.equal(style(24 * 10), "swing");
  assert.equal(style(24 * 25), "position");
});

test("trader-style: pages through fills without losing or repeating any", async () => {
  const total = 4100;
  const all: FillRaw[] = Array.from({ length: total }, (_, i) => fill({ tid: i + 1, oid: i + 1, time: NOW - 10 * H + Math.floor(i / 3) * 1000 }));
  const bodies: Record<string, unknown>[] = [];
  const { deps: d } = deps((body) => {
    bodies.push(body);
    const start = body.startTime as number;
    return all.filter((f) => f.time >= start).slice(0, 2000);
  });
  const ctx = { ...d, signal: new AbortController().signal, keys: {} } as unknown as SkillContext;
  const r = await fetchFills(ctx, USER, NOW - 30 * 24 * H, NOW);
  assert.equal(r.fills.length, total);
  assert.equal(new Set(r.fills.map((f) => f.tid)).size, total);
  assert.equal(r.capped, false);
  assert.ok(bodies.every((b) => b.type === "userFillsByTime" && b.aggregateByTime === true && b.endTime === NOW));

  // An endless source stops at the page cap.
  let t = 0;
  const { deps: d2 } = deps(() => Array.from({ length: 2000 }, () => fill({ tid: ++t, oid: t, time: NOW - 10 * H + t })));
  const ctx2 = { ...d2, signal: new AbortController().signal, keys: {} } as unknown as SkillContext;
  const capped = await fetchFills(ctx2, USER, NOW - H, NOW);
  assert.equal(capped.capped, true);
  assert.equal(capped.pages, MAX_PAGES);
});

test("trader-style: no fills is an answer, and days are bounded", async () => {
  const { deps: d } = deps(() => []);
  const o = out(await runSkill(traderStyle, { address: USER, days: 1 }, d));
  assert.equal(o.status, "no_trades");
  for (const days of [0, 91, 1.5]) assert.equal((await runSkill(traderStyle, { address: USER, days }, d)).ok, false);
});


test("one-line summaries: account-book and trader-style", async () => {
  const acct = out(await runSkill(accountBook, { address: USER }, deps(accountHandler()).deps));
  assert.match(acct.summary, /^4 perp position\(s\) with \$157001 notional on \$11000 perp account value; spot \$5616, staked 10 HYPE; Hyperliquid's total \$17000; \d+ risk flag\(s\), worst: /);
  assert.equal(out(await runSkill(accountBook, { address: USER }, deps(accountHandler({ empty: true })).deps)).summary.startsWith("Nothing on Hyperliquid"), true);

  const handler: Handler = (body) => (body.type === "userFillsByTime" ? sampleFills : marketHandler()(body));
  const t = out(await runSkill(traderStyle, { address: USER, days: 7 }, deps(handler).deps));
  assert.equal(t.summary, "7 fills in 7 day(s): day trader (low confidence), long-biased; realized $500 minus $49 fees = $451, 66.7% of 3 round trips won; mostly BTC, ETH, @107.");
  assert.match(out(await runSkill(traderStyle, { address: USER, days: 3 }, deps(() => []).deps)).summary, /No fills in the last 3 day/);
});

// ---------------------------------------------------------------------------------------------------------------
// Rules and readings: funding-board, account-book, liq-distance

const checkReading = (o: any) => {
  assert.equal(typeof o.reading, "string");
  const s = sentences(o.reading);
  assert.ok(s.length >= 1 && s.length <= 3, `1 to 3 sentences: ${o.reading}`);
  assert.doesNotMatch(o.reading, ADVICE);
  assertNumbersTrace(o.reading, o);
};

test("funding rules: regimes, fee break-even and row flags", () => {
  const h = (apr: number) => apr / 100 / 8760;
  assert.equal(fundingRegime(0.0000125), "baseline");
  assert.deepEqual([h(-150), h(-100), h(-20), h(-1), h(5), h(20), h(50), h(100)].map(fundingRegime), [
    "extreme-negative",
    "extreme-negative",
    "deep-negative",
    "negative",
    "near-baseline",
    "elevated",
    "high",
    "extreme",
  ]);
  // 0.23% of notional over 0.01% an hour: 23 hours.
  assert.equal(breakEvenHours(0.0001), 23);
  assert.equal(breakEvenHours(-0.0001), 23);
  assert.equal(breakEvenHours(0), null);
  assert.deepEqual(rowFlags(0.005, 0.01, 50e6), ["extreme_rate", "at_cap"]);
  assert.deepEqual(rowFlags(0.0001, -0.001, 1e6), ["premium_against_rate", "small_open_interest"]);
  assert.deepEqual(rowFlags(0.0001, -0.0004, 10e6), [], "a premium under 0.05% is not against the rate");
  assert.deepEqual(rowFlags(0.0000125, -0.001, 10e6), [], "at the baseline there is no departure to oppose");
});

test("funding-board: rows carry regime, daily cost and break-even; the reading traces to the answer", async () => {
  const o = out(await runSkill(fundingBoard, {}, deps(marketHandler()).deps));
  const ape = o.markets[0];
  assert.deepEqual([ape.coin, ape.regime, ape.vsBaselineAprPct, ape.longPaysPer10kUsdPerDay, ape.carryBreakEvenHours], ["APE", "extreme-negative", -133.59, -33.6, 16.4]);
  assert.ok(ape.flags.includes("extreme_rate"));
  const btc = o.markets.find((m: any) => m.coin === "BTC");
  assert.deepEqual([btc.regime, btc.vsBaselineAprPct], ["baseline", 0]);
  assert.deepEqual(o.market, { positiveCount: 2, negativeCount: 1, medianAnnualizedPct: 10.95, baselineAprPct: 10.95, atBaselineCount: 1, extremeCount: 1, extremeAprPct: 100 });
  assert.equal(
    o.reading,
    "Across 3 perps with at least $1,000,000 of open interest, the median rate is +10.95% a year against the 10.95% interest baseline; longs pay in 2 and shorts pay in 1. APE leads at -122.64% a year, an extreme negative rate (shorts pay longs); held for a day at this rate, a $10,000 long would receive $33.60. The yearly figure assumes the rate holds, which rates this far from the baseline rarely do; base taker fees on a hedged round trip equal 16.4 hours of it.",
  );
  checkReading(o);
  assert.deepEqual(o.thresholds, FUNDING_RULES);

  const none = out(await runSkill(fundingBoard, { minOpenInterestUsd: 1e12 }, deps(marketHandler()).deps));
  assert.equal(none.reading, "No perp passes the $1,000,000,000,000 open-interest floor, so there is no funding to compare.");
  checkReading(none);
});

test("account-book: exposure, book-shape flags, risk level and a traced reading", async () => {
  const o = out(await runSkill(accountBook, { address: USER }, deps(accountHandler()).deps));
  // Longs: BTC 100,000 + APE 0.5 + TSLA 7,000; short: HYPE 50,000.
  assert.deepEqual(
    { gross: o.exposure.grossNotionalUsd, long: o.exposure.longNotionalUsd, short: o.exposure.shortNotionalUsd, net: o.exposure.netNotionalUsd },
    { gross: 157000.5, long: 107000.5, short: 50000, net: 57000.5 },
  );
  assert.equal(o.exposure.netToGrossPct, 36.3);
  assert.equal(o.exposure.accountLeverage, 14.27);
  assert.deepEqual(o.exposure.top, { coin: "BTC", side: "long", notionalUsd: 100000, sharePct: 63.7 });
  assert.ok(o.riskFlags.some((f: any) => f.code === "concentrated_book" && f.level === "info"));
  assert.ok(!o.riskFlags.some((f: any) => f.code === "one_way_book"));
  assert.equal(o.riskLevel, "elevated");
  assert.equal(o.margin.perDex[0].maintenanceRatioPct, 60);
  assert.equal(o.margin.perDex[0].liquidationBufferUsd, 4000);
  assert.deepEqual(o.thresholds, ACCOUNT_RULES);
  assert.equal(
    o.reading,
    "0x45d2…4029 holds 4 perp position(s) with $157k of gross notional on $11k of perp account value (14.27x). On the main dex maintenance margin already takes 60% of cross account value; liquidation starts at 100% and the backstop liquidator takes over at 150%. BTC is 63.7% of gross notional, so the account's result rests mostly on one market.",
  );
  checkReading(o);

  const empty = out(await runSkill(accountBook, { address: USER }, deps(accountHandler({ empty: true })).deps));
  assert.equal(empty.riskLevel, "normal");
  assert.match(empty.reading, /^0x45d2…4029 holds nothing on Hyperliquid/);
});

test("account-book: exposureOf measures a one-way book", () => {
  const p = (coin: string, side: "long" | "short", n: number) => ({ coin, side, notionalUsd: n }) as any;
  const e = exposureOf([p("BTC", "long", 600), p("ETH", "long", 300), p("SOL", "long", 100)], 500);
  assert.deepEqual([e.grossNotionalUsd, e.netToGrossPct, e.accountLeverage, e.hhi, e.top?.sharePct], [1000, 100, 2, 4600, 60]);
  const none = exposureOf([], 0);
  assert.deepEqual([none.netToGrossPct, none.accountLeverage, none.top, none.hhi], [null, null, null, null]);
});

test("liq-distance: volatility helpers", () => {
  assert.equal(dailyVolatilityPct([1, 2, 3]), null, "too few returns");
  const flat = dailyVolatilityPct(Array.from({ length: 31 }, () => 100));
  assert.equal(flat, 0);
  const alt = dailyVolatilityPct(Array.from({ length: 31 }, (_, i) => (i % 2 ? 102 : 100)))!;
  assert.ok(Math.abs(alt - Math.log(1.02) * 100 * Math.sqrt(30 / 29)) < 1e-9);
  assert.deepEqual([0.5, 1, 2.6, 2.7, 5.4, 5.5].map(reachOf), ["a day", "a day", "a week", "a month", "a month", "beyond a month"]);
});

test("liq-distance: partial liquidation, distance against daily volatility, and a traced reading", async () => {
  const today = Math.floor(NOW / 86_400_000) * 86_400_000;
  const candles = Array.from({ length: 32 }, (_, i) => ({ t: today - (31 - i) * 86_400_000, c: String(i % 2 ? 51000 : 50000) }));
  const base = accountHandler();
  const handler: Handler = (body) => {
    if (body.type !== "candleSnapshot") return base(body);
    return (body.req as { coin: string }).coin === "BTC" ? candles : [];
  };
  const { deps: d, calls } = deps(handler);
  const o = out(await runSkill(liqDistance, { address: USER }, d));
  const candleCalls = calls.filter((c) => c.type === "candleSnapshot");
  assert.deepEqual(candleCalls.map((c) => (c.req as { coin: string }).coin), ["BTC", "xyz:TSLA", "HYPE"], "only positions with a liquidation price, nearest first");
  const btc = o.positions[0];
  assert.equal(btc.partialLiquidation, false); // exactly $100,000 is not above it
  assert.equal(btc.volatility.sampleDays, 30, "today's open candle is left out");
  assert.equal(btc.volatility.typicalDailyMovePct, Number((Math.log(51 / 50) * 100 * Math.sqrt(30 / 29)).toFixed(2)));
  assert.equal(btc.volatility.distanceInDailyMoves, Number((6 / btc.volatility.typicalDailyMovePct).toFixed(1)));
  assert.equal(btc.volatility.reachableWithin, "a month");
  assert.equal(o.positions[1].volatility, null, "no candles, no figure");
  assert.equal(o.crossAccounts[0].liquidationBufferUsd, 4000);
  assert.deepEqual(o.thresholds, LIQ_RULES);
  assert.equal(
    o.reading,
    `0x45d2…4029 has 4 open position(s); the closest to liquidation is BTC long, 6% from its liquidation price of 47000 at a mark of 50000. That distance is ${btc.volatility.distanceInDailyMoves} times its typical daily move of ${btc.volatility.typicalDailyMovePct}% over the last 30 days, so a move that large falls within a typical month's range. On the main dex maintenance margin takes 60% of cross account value; liquidation starts at 100% and the backstop liquidator takes over at 150%.`,
  );
  checkReading(o);
  assert.ok(o.notes.some((n: string) => n.includes("could not be read for every position")));

  const empty = out(await runSkill(liqDistance, { address: USER }, deps(accountHandler({ empty: true })).deps));
  assert.equal(empty.reading, "0x45d2…4029 has no open perp positions, so nothing can be liquidated.");
});

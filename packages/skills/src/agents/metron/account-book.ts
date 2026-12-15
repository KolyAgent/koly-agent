import { z } from "zod";
import type { SkillContext, SkillDef } from "../../types.ts";
import {
  addressInput,
  fixed,
  isUnifiedMode,
  iso,
  loadAbstraction,
  loadPerpAccounts,
  loadReportedTotal,
  loadStakingAndVaults,
  hypeUsd,
  loadSpot,
  num,
  perpAccountValue,
  positionsOf,
  USDC_TOKEN,
  shortAddr,
  valueSpotBalances,
  type OpenOrderRaw,
  type PerpAccounts,
  type Position,
  type SpotBalanceRaw,
} from "./shared.ts";
import { compactUsd } from "./book-depth.ts";

const input = z
  .object({
    address: addressInput.describe("Hyperliquid account (the 0x address that trades or holds funds on HyperCore)."),
  })
  .strict();

type Input = z.output<typeof input>;

export const NEAR_LIQUIDATION_PCT = 10;
export const HIGH_CROSS_LEVERAGE = 10;
const MAX_SPOT_ROWS = 50;

// Account risk rules. Sources and reasoning in docs/research/metron-rules.md (section 3). Hyperliquid liquidates a
// cross account when its value falls to the maintenance margin (ratio 100%), and the backstop liquidator (part of HLP)
// takes over below two thirds of it (ratio 150%), keeping the remaining margin. Positions above $100k are first
// liquidated 20% at a time.
export const ACCOUNT_RULES = {
  nearLiquidationPct: NEAR_LIQUIDATION_PCT,
  highLeverage: HIGH_CROSS_LEVERAGE,
  /** Maintenance margin as a share of cross account value: warning, danger, liquidation, backstop. */
  maintenanceWarnPct: 50,
  maintenanceDangerPct: 80,
  liquidationRatioPct: 100,
  backstopRatioPct: 150,
  partialLiquidationUsd: 100_000,
  partialLiquidationSharePct: 20,
  /** Book shape, with at least two positions: one coin's share of gross notional, and net over gross. */
  concentrationPct: 60,
  oneWayPct: 90,
} as const;

export interface Exposure {
  grossNotionalUsd: number;
  longNotionalUsd: number;
  shortNotionalUsd: number;
  /** Long minus short. */
  netNotionalUsd: number;
  /** |net| over gross, percent: 100 is all one way, 0 fully offset. Null without positions. */
  netToGrossPct: number | null;
  /** Gross notional over total perp account value; null when that value is not positive. */
  accountLeverage: number | null;
  top: { coin: string; side: "long" | "short"; notionalUsd: number; sharePct: number } | null;
  /** Herfindahl index of notional by position, 0 to 10,000. */
  hhi: number | null;
}

export function exposureOf(positions: Position[], perpValue: number): Exposure {
  let long = 0;
  let short = 0;
  for (const p of positions) {
    const n = Math.abs(p.notionalUsd ?? 0);
    if (p.side === "long") long += n;
    else short += n;
  }
  const gross = long + short;
  const sorted = [...positions].sort((a, b) => Math.abs(b.notionalUsd ?? 0) - Math.abs(a.notionalUsd ?? 0));
  const t = sorted[0];
  const hhi = gross > 0 ? positions.reduce((s, p) => s + ((Math.abs(p.notionalUsd ?? 0) / gross) * 100) ** 2, 0) : null;
  return {
    grossNotionalUsd: fixed(gross)!,
    longNotionalUsd: fixed(long)!,
    shortNotionalUsd: fixed(short)!,
    netNotionalUsd: fixed(long - short)!,
    netToGrossPct: gross > 0 ? fixed((Math.abs(long - short) / gross) * 100, 1) : null,
    accountLeverage: perpValue > 0 ? fixed(gross / perpValue, 2) : null,
    top: t && gross > 0 ? { coin: t.coin, side: t.side, notionalUsd: fixed(Math.abs(t.notionalUsd ?? 0))!, sharePct: fixed((Math.abs(t.notionalUsd ?? 0) / gross) * 100, 1)! } : null,
    hhi: hhi === null ? null : fixed(hhi, 0),
  };
}

export function bookShapeFlags(positions: Position[], ex: Exposure): RiskFlag[] {
  const flags: RiskFlag[] = [];
  if (positions.length < 2) return flags;
  if (ex.top && ex.top.sharePct >= ACCOUNT_RULES.concentrationPct)
    flags.push({ level: "info", code: "concentrated_book", message: `${ex.top.coin} ${ex.top.side} is ${ex.top.sharePct}% of gross perp notional.` });
  if (ex.netToGrossPct !== null && ex.netToGrossPct >= ACCOUNT_RULES.oneWayPct)
    flags.push({
      level: "info",
      code: "one_way_book",
      message: `Net exposure is ${ex.netToGrossPct}% of gross: the positions are almost all ${ex.netNotionalUsd >= 0 ? "long" : "short"}, so a broad move hits them together.`,
    });
  return flags;
}

export type AccountRisk = "normal" | "elevated" | "high";
export const riskLevelOf = (flags: RiskFlag[]): AccountRisk => (flags.some((f) => f.level === "danger") ? "high" : flags.some((f) => f.level === "warning") ? "elevated" : "normal");

export interface RiskFlag {
  level: "info" | "warning" | "danger";
  code: string;
  message: string;
}

export function riskFlags(positions: Position[], perp: PerpAccounts): RiskFlag[] {
  const flags: RiskFlag[] = [];
  for (const p of positions) {
    if (p.distanceToLiquidationPct !== null && p.distanceToLiquidationPct < NEAR_LIQUIDATION_PCT) {
      const partial = (p.notionalUsd ?? 0) > ACCOUNT_RULES.partialLiquidationUsd;
      flags.push({
        level: p.distanceToLiquidationPct < NEAR_LIQUIDATION_PCT / 2 ? "danger" : "warning",
        code: "near_liquidation",
        message: `${p.coin} ${p.side} is ${p.distanceToLiquidationPct}% from its liquidation price (${p.liquidationPx}).${partial ? ` At over $100,000 of notional it would first be liquidated ${ACCOUNT_RULES.partialLiquidationSharePct}% at a time.` : ""}`,
      });
    }
  }
  // One flag for all highly leveraged cross positions, largest first, rather than one per position.
  const levered = positions.filter((p) => p.leverage.type === "cross" && p.leverage.value > HIGH_CROSS_LEVERAGE);
  if (levered.length) {
    const list = levered.slice(0, 8).map((p) => `${p.coin} ${p.side} ${p.leverage.value}x`);
    flags.push({
      level: "warning",
      code: "high_cross_leverage",
      message: `${levered.length} position(s) use cross leverage above ${HIGH_CROSS_LEVERAGE}x: ${list.join(", ")}${levered.length > 8 ? ", …" : ""}.`,
    });
  }
  for (const a of perp.accounts) {
    const value = num(a.state.crossMarginSummary.accountValue) ?? 0;
    const maint = num(a.state.crossMaintenanceMarginUsed) ?? 0;
    const ntl = num(a.state.crossMarginSummary.totalNtlPos) ?? 0;
    const dex = a.dex || "main";
    if (value > 0 && maint / value > ACCOUNT_RULES.maintenanceWarnPct / 100) {
      flags.push({
        level: maint / value > ACCOUNT_RULES.maintenanceDangerPct / 100 ? "danger" : "warning",
        code: "maintenance_margin_high",
        message: `On the ${dex} dex, maintenance margin is ${fixed((maint / value) * 100, 1)}% of cross account value; liquidation starts at 100% and the backstop liquidator takes over at 150%, keeping the remaining margin.`,
      });
    }
    if (value > 0 && ntl / value > HIGH_CROSS_LEVERAGE) {
      flags.push({ level: "warning", code: "high_account_leverage", message: `On the ${dex} dex, cross positions are ${fixed(ntl / value, 1)}x the cross account value.` });
    }
    if (value < 0) flags.push({ level: "danger", code: "negative_equity", message: `The ${dex} dex cross account value is negative.` });
  }
  return flags;
}

function marginSummary(perp: PerpAccounts) {
  const perDex = perp.accounts.map((a) => {
    const s = a.state;
    const crossValue = num(s.crossMarginSummary.accountValue);
    const crossNtl = num(s.crossMarginSummary.totalNtlPos);
    return {
      dex: a.dex || "main",
      accountValueUsd: fixed(num(s.marginSummary.accountValue)),
      totalNotionalUsd: fixed(num(s.marginSummary.totalNtlPos)),
      marginUsedUsd: fixed(num(s.marginSummary.totalMarginUsed)),
      withdrawableUsd: fixed(num(s.withdrawable)),
      crossAccountValueUsd: fixed(crossValue),
      crossMaintenanceMarginUsd: fixed(num(s.crossMaintenanceMarginUsed)),
      crossLeverage: crossValue && crossValue > 0 && crossNtl !== null ? fixed(crossNtl / crossValue, 2) : null,
      /** Maintenance margin over cross account value: liquidation at 100%, backstop at 150%. */
      maintenanceRatioPct: crossValue && crossValue > 0 ? fixed(((num(s.crossMaintenanceMarginUsed) ?? 0) / crossValue) * 100, 2) : null,
      /** Cross account value above the maintenance margin: the loss the cross positions can take before liquidation. */
      liquidationBufferUsd: crossValue === null ? null : fixed(crossValue - (num(s.crossMaintenanceMarginUsed) ?? 0)),
    };
  });
  const sum = (k: "accountValueUsd" | "totalNotionalUsd" | "marginUsedUsd" | "withdrawableUsd") => fixed(perDex.reduce((s, d) => s + (d[k] ?? 0), 0));
  return {
    accountValueUsd: sum("accountValueUsd"),
    totalNotionalUsd: sum("totalNotionalUsd"),
    marginUsedUsd: sum("marginUsedUsd"),
    withdrawableUsd: sum("withdrawableUsd"),
    perDex,
  };
}

type MarginView = ReturnType<typeof marginSummary>;

export interface AccountReadingInput {
  address: string;
  positions: Position[];
  exposure: Exposure;
  perpAccountValueUsd: number;
  margin: MarginView;
  totals: { estimatedTotalUsd: number | null; reportedTotalUsd: number | null };
  flags: RiskFlag[];
}

/** One to three sentences from fixed templates; every number is a field of the same answer. */
export function accountReading(x: AccountReadingInput): string {
  const r = ACCOUNT_RULES;
  const who = shortAddr(x.address);
  const ex = x.exposure;
  if (x.positions.length === 0) {
    const tot = x.totals.estimatedTotalUsd;
    return `${who} has no open perp positions${tot === null ? "" : `; its parts add up to ${compactUsd(tot)} at current prices`}${x.totals.reportedTotalUsd === null ? "" : `, against Hyperliquid's own total of ${compactUsd(x.totals.reportedTotalUsd)}`}.`;
  }
  const parts: string[] = [];
  const lev = ex.accountLeverage === null ? "" : ` (${ex.accountLeverage}x)`;
  parts.push(`${who} holds ${x.positions.length} perp position(s) with ${compactUsd(ex.grossNotionalUsd)} of gross notional on ${compactUsd(x.perpAccountValueUsd)} of perp account value${lev}.`);

  const negative = x.margin.perDex.find((d) => (d.crossAccountValueUsd ?? 0) < 0);
  const stressed = [...x.margin.perDex].filter((d) => (d.maintenanceRatioPct ?? 0) >= r.maintenanceWarnPct).sort((a, b) => (b.maintenanceRatioPct ?? 0) - (a.maintenanceRatioPct ?? 0))[0];
  const nearest = [...x.positions].filter((p) => p.distanceToLiquidationPct !== null).sort((a, b) => a.distanceToLiquidationPct! - b.distanceToLiquidationPct!)[0];
  if (negative) parts.push(`The ${negative.dex} dex cross account value is negative, which means its losses exceed its margin.`);
  else if (stressed)
    parts.push(
      `On the ${stressed.dex} dex maintenance margin already takes ${stressed.maintenanceRatioPct}% of cross account value; liquidation starts at ${r.liquidationRatioPct}% and the backstop liquidator takes over at ${r.backstopRatioPct}%.`,
    );
  else if (nearest && nearest.distanceToLiquidationPct! < r.nearLiquidationPct)
    parts.push(
      `${nearest.coin} ${nearest.side} is ${nearest.distanceToLiquidationPct}% from its liquidation price${(nearest.notionalUsd ?? 0) > r.partialLiquidationUsd ? `, and at ${compactUsd(nearest.notionalUsd!)} it would first be liquidated ${r.partialLiquidationSharePct}% at a time` : ""}.`,
    );
  else if (nearest) parts.push(`The position closest to liquidation, ${nearest.coin} ${nearest.side}, is ${nearest.distanceToLiquidationPct}% away from it.`);
  else parts.push("No position has a liquidation price at current equity, so price alone cannot liquidate the account now.");

  if (x.positions.length >= 2 && ex.top && ex.netToGrossPct !== null) {
    const conc = ex.top.sharePct >= r.concentrationPct;
    const oneWay = ex.netToGrossPct >= r.oneWayPct;
    if (conc && oneWay)
      parts.push(`${ex.top.coin} is ${ex.top.sharePct}% of gross notional and net exposure is ${ex.netToGrossPct}% of gross, which is consistent with one directional bet rather than a hedged book.`);
    else if (conc) parts.push(`${ex.top.coin} is ${ex.top.sharePct}% of gross notional, so the account's result rests mostly on one market.`);
    else if (oneWay) parts.push(`Net exposure is ${ex.netToGrossPct}% of gross, so the positions are likely to gain or lose together in a broad move.`);
    else parts.push(`Longs of ${compactUsd(ex.longNotionalUsd)} and shorts of ${compactUsd(ex.shortNotionalUsd)} partly offset: net exposure is ${ex.netToGrossPct}% of gross.`);
  }
  return parts.join(" ");
}

async function run(inp: Input, ctx: SkillContext) {
  const user = inp.address;
  const [perp, spotState, spot, mode, reportedTotal, staking] = await Promise.all([
    loadPerpAccounts(ctx, user),
    ctx.chains.hlInfo<{ balances: SpotBalanceRaw[] }>({ type: "spotClearinghouseState", user }),
    loadSpot(ctx),
    loadAbstraction(ctx, user),
    loadReportedTotal(ctx, user),
    loadStakingAndVaults(ctx, user),
  ]);
  const notes: string[] = [];

  // Open orders on every dex the account uses.
  const orderResults = await Promise.allSettled(
    perp.accounts.map((a) => ctx.chains.hlInfo<OpenOrderRaw[]>(a.dex ? { type: "frontendOpenOrders", user, dex: a.dex } : { type: "frontendOpenOrders", user })),
  );
  const orders: OpenOrderRaw[] = [];
  orderResults.forEach((r, i) => {
    if (r.status === "fulfilled" && Array.isArray(r.value)) orders.push(...r.value);
    else notes.push(`Open orders on the ${perp.accounts[i]!.dex || "main"} dex could not be read.`);
  });

  const positions = positionsOf(perp).sort((a, b) => (b.notionalUsd ?? 0) - (a.notionalUsd ?? 0));
  const spotValued = valueSpotBalances(Array.isArray(spotState?.balances) ? spotState.balances : [], spot);
  const perpValue = perpAccountValue(perp);
  const unified = isUnifiedMode(mode);
  const hype = hypeUsd(spot);
  const stakedHype = num(staking.stakedHype) ?? 0;
  const stakedUsd = hype === null ? 0 : stakedHype * hype;
  const vaultUsd = (staking.vaults ?? []).reduce((s, v) => s + (v.equityUsd ?? 0), 0);
  if (staking.stakedHype === null) notes.push("Staked HYPE could not be read and is left out of the estimate.");
  if (staking.vaults === null) notes.push("Vault deposits could not be read and are left out of the estimate.");

  if (perp.failedDexes.length) notes.push(`Builder dexes that did not answer: ${perp.failedDexes.join(", ")}.`);
  if (spotValued.unpriced.length) notes.push(`No USD price for: ${spotValued.unpriced.slice(0, 10).join(", ")}; they have no pair that traded at least $100 in the last 24 hours, so they are left out of totals.`);

  const noActivity = positions.length === 0 && spotValued.balances.length === 0 && orders.length === 0 && perpValue === 0 && stakedHype === 0 && vaultUsd === 0;
  if (noActivity) {
    return {
      address: user,
      status: "no_activity" as const,
      summary: "Nothing on Hyperliquid: no perp positions or margin, no spot balances, no staked HYPE, no vault deposits and no open orders.",
      message: "This address has no perp positions, no perp margin, no spot balances and no open orders on Hyperliquid.",
      reading: `${shortAddr(user)} holds nothing on Hyperliquid that the public API shows: no positions, margin, spot balances, staked HYPE, vault deposits or open orders.`,
      riskLevel: "normal" as AccountRisk,
      reportedTotalUsd: reportedTotal,
      asOf: iso(ctx.now()),
      basis: "rules" as const,
      notes,
    };
  }

  // Unified and portfolio-margin accounts keep perp collateral in spot USDC, held as "hold"; adding both sides
  // would count that USDC twice.
  let estimatedTotal = spotValued.totalUsd + perpValue + stakedUsd + vaultUsd;
  if (unified) {
    const usdcHold = num(spotValued.balances.find((b) => b.token === USDC_TOKEN)?.hold) ?? 0;
    estimatedTotal -= usdcHold;
    notes.push(`This is a ${mode} account: perp collateral sits in spot USDC, so the estimate subtracts the USDC on hold. Hyperliquid's own total is the safer figure.`);
  }
  notes.push("Liquidation prices of cross positions assume the other positions' prices stay where they are.");

  const spotRows = spotValued.balances.slice(0, MAX_SPOT_ROWS);
  if (spotValued.balances.length > MAX_SPOT_ROWS) notes.push(`Showing the ${MAX_SPOT_ROWS} largest of ${spotValued.balances.length} spot balances.`);

  const exposure = exposureOf(positions, perpValue);
  const flags = [...riskFlags(positions, perp), ...bookShapeFlags(positions, exposure)];
  const margin = marginSummary(perp);
  const totals = {
    perpAccountValueUsd: fixed(perpValue),
    spotValueUsd: fixed(spotValued.totalUsd),
    stakedValueUsd: fixed(stakedUsd),
    vaultValueUsd: fixed(vaultUsd),
    estimatedTotalUsd: fixed(estimatedTotal),
    reportedTotalUsd: fixed(reportedTotal),
  };
  const reading = accountReading({ address: user, positions, exposure, perpAccountValueUsd: totals.perpAccountValueUsd ?? 0, margin, totals, flags });
  if (positions.length >= 2) notes.push("exposure.netToGrossPct near 100 means the positions point one way; near 0, that longs and shorts offset. Offsetting positions in different coins are not a hedge if the coins move differently.");
  const notional = positions.reduce((s, p) => s + (p.notionalUsd ?? 0), 0);
  const worst = flags.find((f) => f.level === "danger") ?? flags.find((f) => f.level === "warning");
  const summary =
    `${positions.length} perp position(s) with $${fixed(notional, 0)} notional on $${fixed(perpValue, 0)} perp account value` +
    `; spot $${fixed(spotValued.totalUsd, 0)}, staked ${staking.stakedHype ?? "unknown"} HYPE` +
    `; Hyperliquid's total $${reportedTotal === null ? "n/a" : fixed(reportedTotal, 0)}` +
    `; ${flags.length ? `${flags.length} risk flag(s), worst: ${worst?.message ?? flags[0]!.message}` : "no risk flags."}`;

  return {
    address: user,
    status: "active" as const,
    summary,
    reading,
    riskLevel: riskLevelOf(flags),
    accountMode: mode,
    positions,
    positionCount: positions.length,
    exposure,
    margin,
    spot: { balances: spotRows, balanceCount: spotValued.balances.length, totalUsd: fixed(spotValued.totalUsd) },
    staking: { stakedHype: staking.stakedHype, valueUsd: fixed(stakedUsd) },
    vaults: staking.vaults ?? [],
    openOrders: {
      count: orders.length,
      triggerCount: orders.filter((o) => o.isTrigger).length,
      reduceOnlyCount: orders.filter((o) => o.reduceOnly).length,
    },
    totals,
    riskFlags: flags,
    thresholds: ACCOUNT_RULES,
    asOf: iso(ctx.now()),
    basis: "rules" as const,
    notes: [...notes, "reportedTotalUsd is Hyperliquid's own portfolio figure; estimatedTotalUsd is the sum of the parts above at current prices."],
  };
}

export const accountBook: SkillDef<typeof input> = {
  id: "metron/account-book",
  agent: "metron",
  name: "Account book",
  summary: "Everything one HyperCore address holds: perp positions and margin on every dex, spot, staked HYPE, vaults, orders, exposure, risk flags and a plain-English reading.",
  description:
    "Puts one HyperCore address on a single page. Perp positions on the main dex and on every builder dex, each with side, size, entry and mark price, notional, unrealized PnL, return on equity, leverage, liquidation price and how far away it is. Margin per dex: account value, notional, margin used, withdrawable, cross leverage, maintenance margin as a share of cross account value and the buffer above it. Exposure: gross, long, short and net notional, net over gross, account leverage, the largest position's share and a Herfindahl index. Spot balances priced from traded pairs, staked HYPE, vault deposits and a count of open orders. Totals are given two ways: the sum of these parts, and Hyperliquid's own portfolio figure. Risk flags, from Hyperliquid's own liquidation rules, mark positions within 10% of liquidation (and note when one is large enough to be liquidated 20% at a time), cross leverage above 10x, maintenance margin above half of cross account value (liquidation at 100%, backstop at 150%), negative equity, one coin above 60% of gross notional and a book that is at least 90% one way. An overall risk level and a reading of one to three sentences sum these up with the answer's own numbers. An address with nothing on Hyperliquid gets a plain no_activity answer. Public data, read live; no language model is used.",
  priceUsd: "0.01",
  input,
  example: { address: "0xecb63caa47c7c4e77f60f1ce858cf28dc2b82b00" },
  timeoutMs: 20_000,
  run,
};

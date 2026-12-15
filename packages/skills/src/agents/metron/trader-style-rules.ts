import { fixed, num, shortAddr, type FillRaw } from "./shared.ts";

// Rule-based trader profile for metron/trader-style. Every threshold below is explained, with its source, in
// docs/research/trader-style-rules.md. Nothing here calls a model: the same fills always give the same profile,
// style, traits and narrative.

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const STABLES = new Set(["USDC", "USDT0", "USDH", "USDE", "USDT"]);

export const RULES = {
  // Holding-time bands (IG, CMC Markets): scalping is seconds to minutes, day trading closes within the day,
  // swing trading holds days to weeks, position trading weeks to months.
  scalpMaxMs: 15 * MIN,
  dayMaxMs: DAY,
  swingMaxMs: 21 * DAY,
  // Market making (Kirilenko et al.; Baron, Brogaard and Kirilenko): high volume, resting orders, both sides, small inventory.
  mmMakerPct: 70,
  mmFillsPerDay: 100,
  mmTwoSidedPct: 40,
  mmMaxHoldMs: 6 * HOUR,
  // Execution algorithms: Hyperliquid tags TWAP slices with a twapId.
  twapPct: 50,
  // Grid bots: resting orders of one repeated size at fixed levels, running around the clock.
  gridMakerPct: 60,
  gridRepeatPct: 60,
  gridEntropy: 0.85,
  gridMinTrips: 10,
  // Accumulation (DCA): one direction, rarely closed, fixed sizes or a fixed schedule.
  dcaOneSidePct: 90,
  dcaMaxClosePct: 10,
  dcaRepeatPct: 50,
  dcaGapCv: 0.6,
  dcaMinOrders: 8,
  // Averaging down: an add counts as "under water" when filled at least this far beyond the average entry.
  adverseAddPct: 0.5,
  martingaleTripPct: 30,
  martingaleAddRatio: 1.5,
  martingaleMinTrips: 10,
  avgDownTraitPct: 25,
  // Behaviour after outcomes (Coval and Shumway; Locke and Mann; Odean).
  minTripsBehaviour: 8,
  revengeRatio: 1.5,
  revengeMinEach: 5,
  revengeWindowMs: DAY,
  dispositionRatio: 1.5,
  dispositionMinEach: 5,
  // Costs and risk.
  feeDragPct: 50,
  highLeverage: 10,
  lossStreak: 6,
  concentrationPct: 60,
  // Momentum vs contrarian entries (Grinblatt, Titman and Wermers): direction of the coin's prior 24 h move.
  momentumHighPct: 65,
  momentumLowPct: 35,
  momentumMinEntries: 10,
  momentumFlatPct: 0.5,
  // Automation fingerprints (Niedermayer et al., arXiv 2403.19530): hour-of-day entropy and the sleep gap.
  autoEntropy: 0.9,
  autoSleepGapHours: 3,
  humanEntropy: 0.75,
  humanSleepGapHours: 6,
  cloidPct: 80,
  autoMinOrders: 50,
  // Funding harvesting: funding is the main source of PnL and positions are held for days.
  fundingMinPayments: 24,
  // Sample size: under 30 closed trades a win rate is within about +/-18 points at 95%; 100 brings it near +/-10.
  sampleHigh: 100,
  sampleMedium: 30,
  ordersHigh: 300,
  ordersMedium: 50,
  narrativeMaxWords: 120,
} as const;

export type StyleId =
  | "execution-algo"
  | "market-maker"
  | "grid-bot"
  | "accumulator"
  | "funding-harvester"
  | "martingale"
  | "scalper"
  | "day-trader"
  | "swing"
  | "position"
  | "undetermined";

export const STYLE_LABELS: Record<StyleId, string> = {
  "execution-algo": "execution algorithm (TWAP)",
  "market-maker": "market maker",
  "grid-bot": "grid bot",
  accumulator: "accumulator (DCA-like)",
  "funding-harvester": "funding harvester",
  martingale: "martingale-style averaging down",
  scalper: "scalper",
  "day-trader": "day trader",
  swing: "swing trader",
  position: "position trader",
  undetermined: "undetermined",
};

export type Confidence = "high" | "medium" | "low";

export interface Trait {
  code: string;
  text: string;
  evidence: Record<string, number | string>;
}

/** Data from calls other than the fills. Each is optional: the profile still works without it. */
export interface Extras {
  /** The profiled address; tells this account's liquidations apart from liquidations it took the other side of. */
  user?: string;
  /** Total account value over time, [ms, usd] ascending, from the portfolio endpoint. */
  accountValue?: [number, number][] | null;
  funding?: { netUsd: number; payments: number; capped: boolean } | null;
  /** Hourly closes per coin, ascending by candle open time. */
  candles?: Map<string, { t: number; c: number }[]> | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers

export const isPerpFill = (f: FillRaw) => !f.coin.startsWith("@") && !f.coin.includes("/") && !/dust/i.test(f.dir);
const signedSize = (f: FillRaw) => (f.side === "B" ? 1 : -1) * (num(f.sz) ?? 0);
const isClosing = (f: FillRaw) => f.dir.startsWith("Close") || f.dir.includes(">") || (!isPerpFill(f) && (num(f.closedPnl) ?? 0) !== 0);
const stableFee = (f: FillRaw) => (STABLES.has(f.feeToken) ? (num(f.fee) ?? 0) : 0);
const EPS = 1e-9;

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const share = (part: number, whole: number) => (whole > 0 ? fixed((part / whole) * 100, 1) : null);
const ratio = (a: number | null, b: number | null, d = 2) => (a !== null && b !== null && b > 0 ? fixed(a / b, d) : null);

function liquidationOf(f: FillRaw): { liquidatedUser?: string } | null {
  const l = f.liquidation;
  return l && typeof l === "object" ? (l as { liquidatedUser?: string }) : null;
}

/** True when this fill closed the profiled account's own position in a liquidation. */
function selfLiquidated(f: FillRaw, user: string | undefined): boolean {
  const l = liquidationOf(f);
  if (l) {
    if (!user || typeof l.liquidatedUser !== "string") return true;
    return l.liquidatedUser.toLowerCase() === user.toLowerCase();
  }
  return /liquidat/i.test(f.dir);
}

// ---------------------------------------------------------------------------------------------------------------
// Round trips: a perp position from flat to flat (or to a flip), rebuilt from each fill's starting position.

export interface Trip {
  coin: string;
  side: "long" | "short";
  openTime: number;
  closeTime: number;
  holdMs: number;
  pnl: number;
  fees: number;
  net: number;
  entryNotional: number;
  peakNotional: number;
  adds: number;
  underwaterAdds: number;
  maxUnderwaterAddRatio: number | null;
  liquidated: boolean;
}

interface OpenTrip {
  side: 1 | -1;
  openTime: number;
  avgPx: number;
  initSize: number;
  entryNotional: number;
  peakNotional: number;
  pnl: number;
  fees: number;
  entryOid: number;
  addOids: Map<number, { sz: number; underwater: boolean }>;
  liquidated: boolean;
}

export interface Entry {
  coin: string;
  side: 1 | -1;
  time: number;
}

export function buildTrips(fills: FillRaw[], user?: string): { trips: Trip[]; entries: Entry[]; openAtEnd: number } {
  const open = new Map<string, OpenTrip>();
  const trips: Trip[] = [];
  const entries: Entry[] = [];
  const start = (f: FillRaw, end: number, px: number, fee: number): OpenTrip => {
    const side = end > 0 ? 1 : -1;
    entries.push({ coin: f.coin, side, time: f.time });
    return { side, openTime: f.time, avgPx: px, initSize: Math.abs(end), entryNotional: Math.abs(end) * px, peakNotional: Math.abs(end) * px, pnl: 0, fees: fee, entryOid: f.oid, addOids: new Map(), liquidated: false };
  };
  const finish = (coin: string, t: OpenTrip, at: number): Trip => {
    const under = [...t.addOids.values()].filter((a) => a.underwater);
    return {
      coin,
      side: t.side === 1 ? "long" : "short",
      openTime: t.openTime,
      closeTime: at,
      holdMs: at - t.openTime,
      pnl: t.pnl,
      fees: t.fees,
      net: t.pnl - t.fees,
      entryNotional: t.entryNotional,
      peakNotional: t.peakNotional,
      adds: t.addOids.size,
      underwaterAdds: under.length,
      maxUnderwaterAddRatio: under.length && t.initSize > 0 ? Math.max(...under.map((a) => a.sz / t.initSize)) : null,
      liquidated: t.liquidated,
    };
  };

  for (const f of fills) {
    if (!isPerpFill(f)) continue;
    const s0 = num(f.startPosition);
    const sz = num(f.sz) ?? 0;
    const px = num(f.px) ?? 0;
    if (s0 === null || sz <= 0) continue;
    const end = s0 + signedSize(f);
    const wasFlat = Math.abs(s0) < EPS;
    const isFlat = Math.abs(end) < EPS;
    const flipped = !wasFlat && !isFlat && Math.sign(s0) !== Math.sign(end);
    const fee = stableFee(f);
    const t = open.get(f.coin);

    if (wasFlat) {
      if (!isFlat) open.set(f.coin, start(f, end, px, fee));
      continue;
    }
    if (!flipped && !isFlat && Math.abs(end) > Math.abs(s0)) {
      // Adding to an open position.
      if (!t) continue;
      if (f.oid === t.entryOid) {
        t.initSize += sz;
        t.entryNotional += sz * px;
      } else {
        const adverse = t.side === 1 ? px < t.avgPx * (1 - RULES.adverseAddPct / 100) : px > t.avgPx * (1 + RULES.adverseAddPct / 100);
        const a = t.addOids.get(f.oid) ?? { sz: 0, underwater: false };
        a.sz += sz;
        a.underwater ||= adverse;
        t.addOids.set(f.oid, a);
      }
      t.avgPx = (t.avgPx * Math.abs(s0) + px * sz) / Math.abs(end);
      t.peakNotional = Math.max(t.peakNotional, Math.abs(end) * px);
      t.fees += fee;
      continue;
    }
    // Reducing, closing or flipping.
    const closeFrac = flipped ? Math.min(1, Math.abs(s0) / sz) : 1;
    if (t) {
      t.pnl += num(f.closedPnl) ?? 0;
      t.fees += fee * closeFrac;
      if (selfLiquidated(f, user)) t.liquidated = true;
      if (isFlat || flipped) {
        trips.push(finish(f.coin, t, f.time));
        open.delete(f.coin);
      }
    }
    if (flipped) open.set(f.coin, start(f, end, px, fee * (1 - closeFrac)));
  }
  return { trips, entries, openAtEnd: open.size };
}

/** Perp coins with the most position openings, for the momentum check (one candle request each). */
export function momentumCoins(fills: FillRaw[], limit = 3): string[] {
  const { entries } = buildTrips(fills);
  const counts = new Map<string, number>();
  for (const e of entries) counts.set(e.coin, (counts.get(e.coin) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([c]) => c);
}

// ---------------------------------------------------------------------------------------------------------------
// The profile

export function profile(fills: FillRaw[], startTime: number, endTime: number, extras: Extras = {}) {
  const sorted = [...fills].sort((a, b) => a.time - b.time); // stable: ties keep the API's order
  const user = extras.user;

  let realized = 0;
  let feesUsd = 0;
  const otherFees = new Map<string, number>();
  let volume = 0;
  let makerVolume = 0;
  let makerFills = 0;
  let twapFills = 0;
  let openLong = 0;
  let openShort = 0;
  let closing = 0;
  let wins = 0;
  let bestFill = 0;
  let worstFill = 0;
  let grossWinsFills = 0;
  const coins = new Map<string, { fills: number; notionalUsd: number; realizedPnlUsd: number }>();
  const hours = new Array<number>(24).fill(0);
  const daysActive = new Set<string>();
  const orders = new Map<number, { time: number; coin: string; sz: number; cloid: boolean }>();
  const makerBuckets = new Map<string, number>(); // coin|hour -> side bits
  const liqSelf: FillRaw[] = [];
  let liqCounterparty = 0;
  // Running realized PnL for the drawdown, and gross perp exposure for leverage.
  let cum = 0;
  let peak = 0;
  let maxDd = 0;
  const pos = new Map<string, { size: number; px: number }>();
  const levs: number[] = [];
  const av = extras.accountValue ?? null;
  let avIdx = 0;

  for (const f of sorted) {
    const px = num(f.px) ?? 0;
    const sz = num(f.sz) ?? 0;
    const ntl = px * sz;
    const pnl = num(f.closedPnl) ?? 0;
    const fee = num(f.fee) ?? 0;
    volume += ntl;
    realized += pnl;
    if (STABLES.has(f.feeToken)) feesUsd += fee;
    else otherFees.set(f.feeToken, (otherFees.get(f.feeToken) ?? 0) + fee);
    if (!f.crossed) {
      makerVolume += ntl;
      makerFills++;
      const key = `${f.coin}|${Math.floor(f.time / HOUR)}`;
      makerBuckets.set(key, (makerBuckets.get(key) ?? 0) | (f.side === "B" ? 1 : 2));
    }
    if (f.twapId !== undefined && f.twapId !== null) twapFills++;
    if (f.dir === "Open Long" || f.dir === "Short > Long" || f.dir === "Buy") openLong += ntl;
    if (f.dir === "Open Short" || f.dir === "Long > Short") openShort += ntl;
    if (isClosing(f)) {
      closing++;
      if (pnl > 0) wins++;
    }
    if (pnl > 0) grossWinsFills += pnl;
    if (selfLiquidated(f, user)) liqSelf.push(f);
    else if (liquidationOf(f)) liqCounterparty++;
    if (pnl > bestFill) bestFill = pnl;
    if (pnl < worstFill) worstFill = pnl;
    const c = coins.get(f.coin) ?? { fills: 0, notionalUsd: 0, realizedPnlUsd: 0 };
    c.fills++;
    c.notionalUsd += ntl;
    c.realizedPnlUsd += pnl;
    coins.set(f.coin, c);
    const d = new Date(f.time);
    hours[d.getUTCHours()]!++;
    daysActive.add(d.toISOString().slice(0, 10));
    const o = orders.get(f.oid);
    if (o) o.sz += sz;
    else orders.set(f.oid, { time: f.time, coin: f.coin, sz, cloid: typeof f.cloid === "string" && f.cloid.length > 0 });

    cum += pnl - stableFee(f);
    if (cum > peak) peak = cum;
    if (peak - cum > maxDd) maxDd = peak - cum;

    if (isPerpFill(f)) {
      const s0 = num(f.startPosition);
      if (s0 !== null) pos.set(f.coin, { size: s0 + signedSize(f), px });
      if (av && av.length) {
        while (avIdx + 1 < av.length && av[avIdx + 1]![0] <= f.time) avIdx++;
        // Portfolio points are hours apart and deposits or liquidations move them; the larger of the two points
        // around the fill keeps the ratio a lower bound.
        const value = Math.max(av[avIdx]![1], av[Math.min(avIdx + 1, av.length - 1)]![1]);
        if (value > 0) {
          let gross = 0;
          for (const p of pos.values()) gross += Math.abs(p.size) * p.px;
          levs.push(gross / value);
        }
      }
    }
  }

  const n = sorted.length;
  const opened = openLong + openShort;
  const longPct = opened > 0 ? (openLong / opened) * 100 : null;
  const bias = longPct === null ? "unknown" : longPct >= 65 ? "long-biased" : longPct <= 35 ? "short-biased" : "balanced";
  const perActiveDay = daysActive.size ? n / daysActive.size : 0;

  // Round trips and their outcomes.
  const { trips, entries, openAtEnd } = buildTrips(sorted, user);
  const holds = trips.map((t) => t.holdMs);
  const medHold = median(holds);
  const winTrips = trips.filter((t) => t.net > 0);
  const lossTrips = trips.filter((t) => t.net < 0);
  const sumWin = winTrips.reduce((s, t) => s + t.net, 0);
  const sumLoss = -lossTrips.reduce((s, t) => s + t.net, 0);
  const avgWin = winTrips.length ? sumWin / winTrips.length : null;
  const avgLoss = lossTrips.length ? sumLoss / lossTrips.length : null;
  let streak = 0;
  let maxStreak = 0;
  for (const t of [...trips].sort((a, b) => a.closeTime - b.closeTime)) {
    streak = t.net < 0 ? streak + 1 : 0;
    if (streak > maxStreak) maxStreak = streak;
  }
  const medWinHold = median(winTrips.map((t) => t.holdMs));
  const medLossHold = median(lossTrips.map((t) => t.holdMs));
  const band = horizonBand(medHold);
  const inBand = band ? trips.filter((t) => t.holdMs >= band.lo && t.holdMs < band.hi).length : 0;

  // Averaging down.
  const underwaterTrips = trips.filter((t) => t.underwaterAdds > 0);
  const addRatios = underwaterTrips.map((t) => t.maxUnderwaterAddRatio).filter((x): x is number => x !== null);

  // Size and speed of the next position after a losing vs a winning one.
  const byClose = [...trips].sort((a, b) => a.closeTime - b.closeTime);
  const afterLoss: { size: number; gap: number }[] = [];
  const afterWin: { size: number; gap: number }[] = [];
  let ci = -1;
  for (const t of [...trips].sort((a, b) => a.openTime - b.openTime)) {
    while (ci + 1 < byClose.length && byClose[ci + 1]!.closeTime <= t.openTime) ci++;
    const prev = ci >= 0 ? byClose[ci]! : null;
    if (!prev || prev === t || t.openTime - prev.closeTime > RULES.revengeWindowMs) continue;
    const rec = { size: t.entryNotional, gap: t.openTime - prev.closeTime };
    if (prev.net < 0) afterLoss.push(rec);
    else if (prev.net > 0) afterWin.push(rec);
  }
  const sizeAfterLoss = median(afterLoss.map((r) => r.size));
  const sizeAfterWin = median(afterWin.map((r) => r.size));
  const gapAfterLoss = median(afterLoss.map((r) => r.gap));
  const gapAfterWin = median(afterWin.map((r) => r.gap));

  // Execution and automation fingerprints, over orders (one order can fill many times).
  const orderList = [...orders.values()];
  const orderTimes = orderList.map((o) => o.time).sort((a, b) => a - b);
  const orderHours = new Array<number>(24).fill(0);
  for (const t of orderTimes) orderHours[new Date(t).getUTCHours()]!++;
  let entropy = 0;
  for (const h of orderHours) if (h > 0) entropy -= (h / orderTimes.length) * Math.log2(h / orderTimes.length);
  const entropyNorm = orderTimes.length ? entropy / Math.log2(24) : null;
  const gaps: number[] = [];
  for (let i = 1; i < orderTimes.length; i++) gaps.push(orderTimes[i]! - orderTimes[i - 1]!);
  const gapMean = gaps.length ? gaps.reduce((s, g) => s + g, 0) / gaps.length : 0;
  const gapCv = gaps.length >= RULES.dcaMinOrders - 1 && gapMean > 0 ? Math.sqrt(gaps.reduce((s, g) => s + (g - gapMean) ** 2, 0) / gaps.length) / gapMean : null;
  const sleepGaps: number[] = [];
  // Longest pause in each full two-day stretch of the window, edges included (the paper's GapBasedSleepiness).
  for (let from = startTime; from + 2 * DAY <= endTime; from += 2 * DAY) {
    const inWin = orderTimes.filter((t) => t >= from && t < from + 2 * DAY);
    if (inWin.length < 20) continue;
    let g = Math.max(inWin[0]! - from, from + 2 * DAY - inWin[inWin.length - 1]!);
    for (let i = 1; i < inWin.length; i++) g = Math.max(g, inWin[i]! - inWin[i - 1]!);
    sleepGaps.push(g);
  }
  const sleepGap = median(sleepGaps);
  const byCoin = new Map<string, number[]>();
  for (const o of orderList) {
    const list = byCoin.get(o.coin);
    if (list) list.push(o.sz);
    else byCoin.set(o.coin, [o.sz]);
  }
  let repeatHits = 0;
  let repeatBase = 0;
  for (const sizes of byCoin.values()) {
    if (sizes.length < 5) continue;
    const counts = new Map<string, number>();
    for (const s of sizes) {
      const k = s.toPrecision(8);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    repeatHits += Math.max(...counts.values());
    repeatBase += sizes.length;
  }
  const makerBucketCount = makerBuckets.size;
  const twoSided = [...makerBuckets.values()].filter((b) => b === 3).length;

  // Concentration.
  const coinRows = [...coins.entries()].sort((a, b) => b[1].notionalUsd - a[1].notionalUsd || a[0].localeCompare(b[0]));
  const hhi = volume > 0 ? coinRows.reduce((s, [, c]) => s + ((c.notionalUsd / volume) * 100) ** 2, 0) : null;
  const absPnl = coinRows.reduce((s, [, c]) => s + Math.abs(c.realizedPnlUsd), 0);
  const pnlTop = [...coinRows].sort((a, b) => Math.abs(b[1].realizedPnlUsd) - Math.abs(a[1].realizedPnlUsd) || a[0].localeCompare(b[0]))[0];

  // Liquidation events: this account's liquidation fills on one coin less than 10 minutes apart are one event.
  let liqEvents = 0;
  const lastLiq = new Map<string, number>();
  for (const f of liqSelf) {
    const prev = lastLiq.get(f.coin);
    if (prev === undefined || f.time - prev > 10 * MIN) liqEvents++;
    lastLiq.set(f.coin, f.time);
  }

  // Momentum: did positions open in the direction of the coin's last 24 h move?
  let aligned = 0;
  let counted = 0;
  if (extras.candles) {
    for (const e of entries) {
      const cs = extras.candles.get(e.coin);
      if (!cs || cs.length < 26) continue;
      let lo = 0;
      let hi = cs.length - 1;
      let idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (cs[mid]!.t + HOUR <= e.time) {
          idx = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      if (idx < 24) continue;
      const ret = (cs[idx]!.c / cs[idx - 24]!.c - 1) * 100;
      if (!Number.isFinite(ret) || Math.abs(ret) < RULES.momentumFlatPct) continue;
      counted++;
      if (Math.sign(ret) === e.side) aligned++;
    }
  }

  const topCoins = coinRows
    .slice(0, 5)
    .map(([coin, c]) => ({ coin, fills: c.fills, notionalUsd: fixed(c.notionalUsd, 0), sharePct: share(c.notionalUsd, volume), realizedPnlUsd: fixed(c.realizedPnlUsd) }));
  const busiestHoursUtc = hours
    .map((count, hour) => ({ hour, fills: count }))
    .filter((h) => h.fills > 0)
    .sort((a, b) => b.fills - a.fills || a.hour - b.hour)
    .slice(0, 3);
  const times = sorted.map((f) => f.time);
  const holdUnits = (ms: number | null) =>
    ms === null ? { minutes: null, hours: null, days: null } : { minutes: fixed(ms / MIN, 1), hours: fixed(ms / HOUR, 2), days: fixed(ms / DAY, 2) };
  const med = holdUnits(medHold);
  const funding = extras.funding ?? null;

  const metrics = {
    window: {
      requestedFrom: new Date(startTime).toISOString(),
      to: new Date(endTime).toISOString(),
      firstFill: times.length ? new Date(times[0]!).toISOString() : null,
      lastFill: times.length ? new Date(times[times.length - 1]!).toISOString() : null,
      coveredHours: times.length ? fixed((times[times.length - 1]! - times[0]!) / HOUR, 1) : null,
      coveredDays: times.length ? fixed((times[times.length - 1]! - times[0]!) / DAY, 1) : null,
    },
    trades: {
      fills: n,
      orders: orders.size,
      closingFills: closing,
      closingFillSharePct: share(closing, n),
      activeDays: daysActive.size,
      fillsPerActiveDay: fixed(perActiveDay, 1),
      markets: coins.size,
    },
    pnl: {
      realizedPnlUsd: fixed(realized),
      feesUsd: fixed(feesUsd),
      netAfterFeesUsd: fixed(realized - feesUsd),
      otherFees: [...otherFees.entries()].map(([token, amount]) => ({ token, amount: String(amount) })),
      winRatePct: closing > 0 ? fixed((wins / closing) * 100, 1) : null,
      bestFillPnlUsd: fixed(bestFill),
      worstFillPnlUsd: fixed(worstFill),
      feesShareOfRealizedPct: realized > 0 ? fixed((feesUsd / realized) * 100, 1) : null,
      netEdgeBps: volume > 0 ? fixed(((realized - feesUsd) / volume) * 10_000, 2) : null,
      maxDrawdownUsd: fixed(maxDd),
      grossProfitFromFillsUsd: fixed(grossWinsFills),
    },
    roundTrips: {
      closed: trips.length,
      stillOpenAtEnd: openAtEnd,
      wins: winTrips.length,
      losses: lossTrips.length,
      winRatePct: trips.length ? fixed((winTrips.length / trips.length) * 100, 1) : null,
      profitFactor: sumLoss > 0 ? fixed(sumWin / sumLoss, 2) : null,
      payoffRatio: ratio(avgWin, avgLoss),
      averageWinUsd: fixed(avgWin),
      averageLossUsd: avgLoss === null ? null : fixed(-avgLoss),
      expectancyUsd: trips.length ? fixed(trips.reduce((s, t) => s + t.net, 0) / trips.length) : null,
      maxConsecutiveLosses: maxStreak,
      medianEntryNotionalUsd: fixed(median(trips.map((t) => t.entryNotional)), 0),
    },
    volume: { totalNotionalUsd: fixed(volume, 0), averageFillNotionalUsd: n ? fixed(volume / n) : null },
    direction: {
      openedLongNotionalUsd: fixed(openLong, 0),
      openedShortNotionalUsd: fixed(openShort, 0),
      longSharePct: fixed(longPct, 1),
      shortSharePct: longPct === null ? null : fixed(100 - longPct, 1),
      bias,
    },
    topCoins,
    concentration: {
      topCoin: coinRows[0]?.[0] ?? null,
      topCoinVolumeSharePct: coinRows[0] ? share(coinRows[0][1].notionalUsd, volume) : null,
      volumeHhi: fixed(hhi, 0),
      topPnlCoin: pnlTop && absPnl > 0 ? pnlTop[0] : null,
      topPnlCoinSharePct: pnlTop && absPnl > 0 ? share(Math.abs(pnlTop[1].realizedPnlUsd), absPnl) : null,
    },
    busiestHoursUtc,
    holding: {
      roundTrips: trips.length,
      medianHoldMinutes: med.minutes,
      medianHoldHours: med.hours,
      medianHoldDays: med.days,
      band: band?.id ?? null,
      bandLowerMinutes: band ? fixed(band.lo / MIN, 0) : null,
      bandUpperMinutes: band && Number.isFinite(band.hi) ? fixed(band.hi / MIN, 0) : null,
      shareInBandPct: band ? share(inBand, trips.length) : null,
      medianWinnerHoldHours: holdUnits(medWinHold).hours,
      medianLoserHoldHours: holdUnits(medLossHold).hours,
      loserToWinnerHoldRatio: ratio(medLossHold, medWinHold),
    },
    execution: {
      makerVolumeSharePct: share(makerVolume, volume),
      makerFillSharePct: share(makerFills, n),
      twoSidedMakerHoursPct: share(twoSided, makerBucketCount),
      twapFillSharePct: share(twapFills, n),
      clientIdOrderSharePct: share(orderList.filter((o) => o.cloid).length, orderList.length),
      repeatedSizeOrderSharePct: share(repeatHits, repeatBase),
    },
    timing: {
      activeUtcHours: orderHours.filter((h) => h > 0).length,
      hourEntropy: fixed(entropyNorm, 2),
      medianSleepGapHours: sleepGap === null ? null : fixed(sleepGap / HOUR, 1),
      orderGapCv: fixed(gapCv, 2),
    },
    averagingDown: {
      tripsWithUnderwaterAdds: underwaterTrips.length,
      sharePct: share(underwaterTrips.length, trips.length),
      medianLargestAddToFirstEntry: fixed(median(addRatios), 2),
      adverseMovePct: RULES.adverseAddPct,
    },
    afterOutcome: {
      nextAfterLoss: afterLoss.length,
      nextAfterWin: afterWin.length,
      medianEntryAfterLossUsd: fixed(sizeAfterLoss, 0),
      medianEntryAfterWinUsd: fixed(sizeAfterWin, 0),
      sizeAfterLossVsWin: ratio(sizeAfterLoss, sizeAfterWin),
      medianMinutesToNextAfterLoss: gapAfterLoss === null ? null : fixed(gapAfterLoss / MIN, 1),
      medianMinutesToNextAfterWin: gapAfterWin === null ? null : fixed(gapAfterWin / MIN, 1),
    },
    leverage: {
      peakGrossLeverage: levs.length ? fixed(Math.max(...levs), 2) : null,
      medianGrossLeverage: fixed(median(levs), 2),
    },
    liquidations: {
      events: liqEvents,
      fills: liqSelf.length,
      realizedPnlUsd: fixed(liqSelf.reduce((s, f) => s + (num(f.closedPnl) ?? 0), 0)),
      counterpartyFills: liqCounterparty,
    },
    funding: funding ? { netUsd: fixed(funding.netUsd), payments: funding.payments, complete: !funding.capped } : null,
    momentum: {
      entriesChecked: counted,
      withTrendPct: share(aligned, counted),
      lookbackHours: 24,
    },
  };
  const style = classify(metrics);
  const traits = pickTraits(metrics, style.style);
  return { ...metrics, style: style.style, styleLabel: STYLE_LABELS[style.style], confidence: style.confidence, styleReason: style.reason, styleEvidence: style.evidence, traits };
}

export type Metrics = Omit<ReturnType<typeof profile>, "style" | "styleLabel" | "confidence" | "styleReason" | "styleEvidence" | "traits">;
export type Profile = ReturnType<typeof profile>;

function horizonBand(ms: number | null): { id: "scalper" | "day-trader" | "swing" | "position"; lo: number; hi: number } | null {
  if (ms === null) return null;
  if (ms < RULES.scalpMaxMs) return { id: "scalper", lo: 0, hi: RULES.scalpMaxMs };
  if (ms < RULES.dayMaxMs) return { id: "day-trader", lo: RULES.scalpMaxMs, hi: RULES.dayMaxMs };
  if (ms < RULES.swingMaxMs) return { id: "swing", lo: RULES.dayMaxMs, hi: RULES.swingMaxMs };
  return { id: "position", lo: RULES.swingMaxMs, hi: Infinity };
}

// ---------------------------------------------------------------------------------------------------------------
// Classification: ordered rules, the first that matches sets the primary style.

interface StyleResult {
  style: StyleId;
  confidence: Confidence;
  reason: string;
  evidence: Record<string, number | string | null>;
}

const v = (x: number | null | undefined) => x ?? 0;

function level(units: number, high: number, medium: number): Confidence {
  return units >= high ? "high" : units >= medium ? "medium" : "low";
}
const lower = (c: Confidence): Confidence => (c === "high" ? "medium" : "low");

export function classify(m: Metrics): StyleResult {
  const ex = m.execution;
  const orders = m.trades.orders;
  const trips = m.roundTrips.closed;
  const perDay = v(m.trades.fillsPerActiveDay);
  const medHoldMs = m.holding.medianHoldMinutes === null ? null : m.holding.medianHoldMinutes * MIN;
  const orderConf = (clear: boolean) => {
    const c = level(orders, RULES.ordersHigh, RULES.ordersMedium);
    return clear ? c : lower(c);
  };

  // 1. Execution algorithm.
  if (m.trades.fills >= 20 && v(ex.twapFillSharePct) >= RULES.twapPct) {
    const margin = v(ex.twapFillSharePct) / RULES.twapPct;
    return {
      style: "execution-algo",
      confidence: orderConf(margin >= 1.2),
      reason: `${ex.twapFillSharePct}% of fills are TWAP slices`,
      evidence: { twapFillSharePct: ex.twapFillSharePct },
    };
  }

  // 2. Market maker.
  const holdOk = medHoldMs === null || medHoldMs <= RULES.mmMaxHoldMs;
  if (v(ex.makerVolumeSharePct) >= RULES.mmMakerPct && perDay >= RULES.mmFillsPerDay && v(ex.twoSidedMakerHoursPct) >= RULES.mmTwoSidedPct && holdOk) {
    const margin = Math.min(v(ex.makerVolumeSharePct) / RULES.mmMakerPct, perDay / RULES.mmFillsPerDay, v(ex.twoSidedMakerHoursPct) / RULES.mmTwoSidedPct);
    return {
      style: "market-maker",
      confidence: orderConf(margin >= 1.2),
      reason: `${ex.makerVolumeSharePct}% of volume filled as maker, both sides filled in ${ex.twoSidedMakerHoursPct}% of active coin-hours, ${m.trades.fillsPerActiveDay} fills per active day`,
      evidence: { makerVolumeSharePct: ex.makerVolumeSharePct, twoSidedMakerHoursPct: ex.twoSidedMakerHoursPct, fillsPerActiveDay: m.trades.fillsPerActiveDay, netEdgeBps: m.pnl.netEdgeBps, medianHoldMinutes: m.holding.medianHoldMinutes },
    };
  }

  // 3. Grid bot.
  if (
    trips >= RULES.gridMinTrips &&
    v(ex.makerVolumeSharePct) >= RULES.gridMakerPct &&
    v(ex.repeatedSizeOrderSharePct) >= RULES.gridRepeatPct &&
    v(m.timing.hourEntropy) >= RULES.gridEntropy
  ) {
    const margin = Math.min(v(ex.makerVolumeSharePct) / RULES.gridMakerPct, v(ex.repeatedSizeOrderSharePct) / RULES.gridRepeatPct);
    return {
      style: "grid-bot",
      confidence: orderConf(margin >= 1.2),
      reason: `${ex.repeatedSizeOrderSharePct}% of orders repeat one size, ${ex.makerVolumeSharePct}% maker volume, active in ${m.timing.activeUtcHours} UTC hours`,
      evidence: { repeatedSizeOrderSharePct: ex.repeatedSizeOrderSharePct, makerVolumeSharePct: ex.makerVolumeSharePct, activeUtcHours: m.timing.activeUtcHours, hourEntropy: m.timing.hourEntropy },
    };
  }

  // 4. Accumulator (DCA-like).
  const longPct = m.direction.longSharePct;
  const oneSide = longPct === null ? 0 : Math.max(longPct, 100 - longPct);
  const regular = v(ex.repeatedSizeOrderSharePct) >= RULES.dcaRepeatPct || (m.timing.orderGapCv !== null && m.timing.orderGapCv <= RULES.dcaGapCv);
  if (orders >= RULES.dcaMinOrders && oneSide >= RULES.dcaOneSidePct && v(m.trades.closingFillSharePct) <= RULES.dcaMaxClosePct && regular) {
    return {
      style: "accumulator",
      confidence: orderConf(oneSide >= 98),
      reason: `${fixed(oneSide, 1)}% of opened notional on one side, ${m.trades.closingFillSharePct}% closing fills, regular sizes or timing`,
      evidence: { oneSideSharePct: fixed(oneSide, 1), closingFillSharePct: m.trades.closingFillSharePct, repeatedSizeOrderSharePct: ex.repeatedSizeOrderSharePct, orderGapCv: m.timing.orderGapCv },
    };
  }

  // 5. Funding harvester.
  const f = m.funding;
  if (f && f.complete && f.netUsd !== null && f.netUsd > 0 && f.payments >= RULES.fundingMinPayments && f.netUsd >= Math.abs(v(m.pnl.netAfterFeesUsd)) && (medHoldMs === null || medHoldMs >= DAY) && perDay <= 50) {
    const c = level(f.payments, 24 * 14, 24 * 3);
    return {
      style: "funding-harvester",
      confidence: f.netUsd >= 2 * Math.abs(v(m.pnl.netAfterFeesUsd)) ? c : lower(c),
      reason: `net funding of $${f.netUsd} is at least the realized trading result of $${m.pnl.netAfterFeesUsd}`,
      evidence: { fundingNetUsd: f.netUsd, fundingPayments: f.payments, netAfterFeesUsd: m.pnl.netAfterFeesUsd, medianHoldHours: m.holding.medianHoldHours },
    };
  }

  // 6. Martingale-style averaging down.
  const ad = m.averagingDown;
  if (trips >= RULES.martingaleMinTrips && v(ad.sharePct) >= RULES.martingaleTripPct && v(ad.medianLargestAddToFirstEntry) >= RULES.martingaleAddRatio) {
    const margin = Math.min(v(ad.sharePct) / RULES.martingaleTripPct, v(ad.medianLargestAddToFirstEntry) / RULES.martingaleAddRatio);
    const c = level(trips, RULES.sampleHigh, RULES.sampleMedium);
    return {
      style: "martingale",
      confidence: margin >= 1.2 ? c : lower(c),
      reason: `${ad.sharePct}% of round trips added to a losing position, the largest add a median ${ad.medianLargestAddToFirstEntry}x the first entry`,
      evidence: { underwaterAddTripSharePct: ad.sharePct, medianLargestAddToFirstEntry: ad.medianLargestAddToFirstEntry, closedRoundTrips: trips },
    };
  }

  // 7. Holding horizon.
  const h = m.holding;
  if (h.band && trips >= 3) {
    const c = level(trips, RULES.sampleHigh, RULES.sampleMedium);
    const clear = v(h.shareInBandPct) >= 60;
    return {
      style: h.band,
      confidence: clear ? c : lower(c),
      reason: `median holding time ${holdText(h)} over ${trips} round trips, ${h.shareInBandPct}% of them in the ${STYLE_LABELS[h.band]} band`,
      evidence: { medianHoldMinutes: h.medianHoldMinutes, closedRoundTrips: trips, shareInBandPct: h.shareInBandPct },
    };
  }
  // No position went flat to flat: the fills scaled positions held through the window. Many fills do not make a
  // scalper here; trimming and adding around one held position looks the same in fill counts.
  if (m.trades.fills > 0 && trips === 0 && v(m.window.coveredDays) >= 1) {
    return {
      style: "position",
      confidence: "low",
      reason: `no position opened and closed inside the window; ${m.trades.fills} fills adjusted positions held through it`,
      evidence: { fills: m.trades.fills, closedRoundTrips: trips, coveredDays: m.window.coveredDays },
    };
  }
  return { style: "undetermined", confidence: "low", reason: "not enough completed round trips in the window", evidence: { closedRoundTrips: trips } };
}

function holdText(h: Metrics["holding"]): string {
  if (h.medianHoldMinutes === null) return "unknown";
  if (h.medianHoldMinutes < 60) return `${fixed(h.medianHoldMinutes, 1)} min`;
  if (v(h.medianHoldHours) < 48) return `${fixed(h.medianHoldHours, 1)} h`;
  return `${fixed(h.medianHoldDays, 1)} days`;
}

// ---------------------------------------------------------------------------------------------------------------
// Traits: secondary findings, in a fixed order of importance. At most three.

export function pickTraits(m: Metrics, style: StyleId): Trait[] {
  const out: Trait[] = [];
  const rt = m.roundTrips;
  const enoughTrips = rt.closed >= RULES.minTripsBehaviour;
  const add = (code: string, text: string, evidence: Record<string, number | string | null>) => {
    const ev: Record<string, number | string> = {};
    for (const [k, x] of Object.entries(evidence)) if (x !== null) ev[k] = x;
    out.push({ code, text, evidence: ev });
  };

  const liq = m.liquidations;
  if (liq.events > 0)
    add("liquidated", `was liquidated ${liq.events} time${liq.events === 1 ? "" : "s"} (${liq.fills} fills, ${usd(v(liq.realizedPnlUsd))} realized on them)`, {
      events: liq.events,
      fills: liq.fills,
      realizedPnlUsd: liq.realizedPnlUsd,
    });

  const ao = m.afterOutcome;
  if (enoughTrips && ao.nextAfterLoss >= RULES.revengeMinEach && ao.nextAfterWin >= RULES.revengeMinEach && v(ao.sizeAfterLossVsWin) >= RULES.revengeRatio)
    add("sizes-up-after-losses", `opened positions ${ao.sizeAfterLossVsWin}x larger right after a loss than after a win`, {
      sizeAfterLossVsWin: ao.sizeAfterLossVsWin,
      medianEntryAfterLossUsd: ao.medianEntryAfterLossUsd,
      medianEntryAfterWinUsd: ao.medianEntryAfterWinUsd,
      nextAfterLoss: ao.nextAfterLoss,
      nextAfterWin: ao.nextAfterWin,
    });

  const ad = m.averagingDown;
  if (style !== "martingale" && enoughTrips && v(ad.sharePct) >= RULES.avgDownTraitPct)
    add("adds-to-losers", `added to losing positions in ${ad.sharePct}% of round trips`, {
      sharePct: ad.sharePct,
      tripsWithUnderwaterAdds: ad.tripsWithUnderwaterAdds,
      medianLargestAddToFirstEntry: ad.medianLargestAddToFirstEntry,
    });

  const h = m.holding;
  if (rt.wins >= RULES.dispositionMinEach && rt.losses >= RULES.dispositionMinEach && h.loserToWinnerHoldRatio !== null) {
    if (h.loserToWinnerHoldRatio >= RULES.dispositionRatio)
      add("holds-losers-longer", `held losing trades ${fixed(h.loserToWinnerHoldRatio, 1)}x longer than winning ones`, {
        loserToWinnerHoldRatio: h.loserToWinnerHoldRatio,
        medianLoserHoldHours: h.medianLoserHoldHours,
        medianWinnerHoldHours: h.medianWinnerHoldHours,
      });
    else if (h.loserToWinnerHoldRatio <= 1 / RULES.dispositionRatio)
      add("cuts-losers-fast", `closed losing trades faster than winners (loser hold ${fixed(h.loserToWinnerHoldRatio, 2)}x the winner hold)`, {
        loserToWinnerHoldRatio: h.loserToWinnerHoldRatio,
        medianLoserHoldHours: h.medianLoserHoldHours,
        medianWinnerHoldHours: h.medianWinnerHoldHours,
      });
  }

  const p = m.pnl;
  if (v(p.realizedPnlUsd) > 0 && v(p.netAfterFeesUsd) < 0)
    add("fees-exceed-gains", `paid ${usd(v(p.feesUsd))} in fees, more than the gross realized gain of ${usd(v(p.realizedPnlUsd))}`, { feesUsd: p.feesUsd, realizedPnlUsd: p.realizedPnlUsd });
  else if (v(p.feesShareOfRealizedPct) >= RULES.feeDragPct)
    add("heavy-fee-drag", `gave up ${p.feesShareOfRealizedPct}% of gross realized PnL to fees`, { feesShareOfRealizedPct: p.feesShareOfRealizedPct, feesUsd: p.feesUsd });

  const lev = m.leverage;
  if (v(lev.peakGrossLeverage) >= RULES.highLeverage)
    add("high-leverage", `ran gross exposure up to ${fixed(lev.peakGrossLeverage, 1)}x account value`, { peakGrossLeverage: lev.peakGrossLeverage, medianGrossLeverage: lev.medianGrossLeverage });

  if (rt.closed >= 10 && rt.winRatePct !== null && rt.payoffRatio !== null) {
    const lossToWin = rt.payoffRatio > 0 ? fixed(1 / rt.payoffRatio, 2) : null;
    if (rt.winRatePct >= 60 && rt.payoffRatio <= 0.5 && lossToWin !== null)
      add("small-wins-large-losses", `won often (${rt.winRatePct}%) but the average loss was ${fixed(lossToWin, 1)}x the average win`, {
        winRatePct: rt.winRatePct,
        payoffRatio: rt.payoffRatio,
        lossToWinSize: lossToWin,
      });
    else if (rt.winRatePct <= 40 && rt.payoffRatio >= 2)
      add("few-large-wins", `won ${rt.winRatePct}% of round trips with the average win ${fixed(rt.payoffRatio, 1)}x the average loss`, { winRatePct: rt.winRatePct, payoffRatio: rt.payoffRatio });
  }

  if (rt.maxConsecutiveLosses >= RULES.lossStreak)
    add("losing-streak", `had a run of ${rt.maxConsecutiveLosses} losing round trips in a row`, { maxConsecutiveLosses: rt.maxConsecutiveLosses });

  const ex = m.execution;
  if (style !== "market-maker" && style !== "grid-bot") {
    if (v(ex.makerVolumeSharePct) >= RULES.mmMakerPct) add("mostly-maker", `filled mostly as maker (${ex.makerVolumeSharePct}% of volume)`, { makerVolumeSharePct: ex.makerVolumeSharePct });
    else if (ex.makerVolumeSharePct !== null && ex.makerVolumeSharePct <= 10 && m.trades.fills >= 20)
      add("mostly-taker", `took liquidity on ${fixed(100 - ex.makerVolumeSharePct, 1)}% of volume`, { takerVolumeSharePct: fixed(100 - ex.makerVolumeSharePct, 1) });
  }

  const c = m.concentration;
  if (m.trades.markets >= 2 && v(c.topCoinVolumeSharePct) >= RULES.concentrationPct)
    add("concentrated", `put ${c.topCoinVolumeSharePct}% of volume in ${c.topCoin}`, { topCoin: c.topCoin, topCoinVolumeSharePct: c.topCoinVolumeSharePct, volumeHhi: c.volumeHhi });

  const mo = m.momentum;
  if (mo.entriesChecked >= RULES.momentumMinEntries && mo.withTrendPct !== null) {
    if (mo.withTrendPct >= RULES.momentumHighPct)
      add("trend-following", `opened ${mo.withTrendPct}% of positions in the direction of the prior ${mo.lookbackHours} h move`, { withTrendPct: mo.withTrendPct, entriesChecked: mo.entriesChecked });
    else if (mo.withTrendPct <= RULES.momentumLowPct)
      add("contrarian", `opened ${fixed(100 - mo.withTrendPct, 1)}% of positions against the prior ${mo.lookbackHours} h move`, { againstTrendPct: fixed(100 - mo.withTrendPct, 1), entriesChecked: mo.entriesChecked });
  }

  const t = m.timing;
  if (m.trades.orders >= RULES.autoMinOrders && m.trades.activeDays >= 3 && v(m.window.coveredDays) >= 2) {
    const auto = v(t.hourEntropy) >= RULES.autoEntropy && (t.medianSleepGapHours === null || t.medianSleepGapHours <= RULES.autoSleepGapHours);
    if (auto || v(ex.clientIdOrderSharePct) >= RULES.cloidPct)
      add("automated", auto
          ? `traded around the clock (${t.activeUtcHours} UTC hours${t.medianSleepGapHours === null ? "" : `, longest pause a median ${t.medianSleepGapHours} h per two days`}), consistent with automation`
          : `placed ${ex.clientIdOrderSharePct}% of orders with a client order id, consistent with API trading`, {
        activeUtcHours: t.activeUtcHours,
        hourEntropy: t.hourEntropy,
        medianSleepGapHours: t.medianSleepGapHours,
        clientIdOrderSharePct: ex.clientIdOrderSharePct,
      });
    else if (v(t.hourEntropy) <= RULES.humanEntropy || v(t.medianSleepGapHours) >= RULES.humanSleepGapHours)
      add("daily-schedule", t.medianSleepGapHours !== null && t.medianSleepGapHours >= RULES.humanSleepGapHours
          ? `paused for a median ${t.medianSleepGapHours} h in each two-day stretch, consistent with a human schedule`
          : `traded in only ${t.activeUtcHours} UTC hours of the day, consistent with a human schedule`, {
        medianSleepGapHours: t.medianSleepGapHours,
        activeUtcHours: t.activeUtcHours,
        hourEntropy: t.hourEntropy,
      });
  }

  const f = m.funding;
  if (style !== "funding-harvester" && f && f.netUsd !== null && Math.abs(f.netUsd) >= 0.25 * Math.max(Math.abs(v(p.netAfterFeesUsd)), 1) && Math.abs(f.netUsd) >= 100)
    add(f.netUsd > 0 ? "earns-funding" : "pays-funding", `${f.netUsd > 0 ? "received" : "paid"} ${usd(Math.abs(f.netUsd))} in net funding`, { fundingNetUsd: f.netUsd, payments: f.payments });

  return out.slice(0, 3);
}

// ---------------------------------------------------------------------------------------------------------------
// Narrative: condition-driven sentences, every number taken from the metrics.

function commas(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function usd(x: number): string {
  const a = Math.abs(x);
  const body = a >= 1000 ? commas(a) : a.toFixed(2);
  return `${x < 0 && body !== "0.00" ? "-" : ""}$${body}`;
}

const count = (n: number) => commas(n);

function styleSentence(p: Profile): string {
  const ev = p.styleEvidence;
  const h = p.holding;
  const lean =
    p.direction.bias === "long-biased"
      ? `, leaning long (${p.direction.longSharePct}% of opened notional)`
      : p.direction.bias === "short-biased"
        ? `, leaning short (${p.direction.shortSharePct}% of opened notional)`
        : "";
  switch (p.style) {
    case "execution-algo":
      return `${ev.twapFillSharePct}% of fills were TWAP slices, consistent with an execution algorithm working larger orders${lean}.`;
    case "market-maker":
      return `The pattern is consistent with market making: ${ev.makerVolumeSharePct}% of volume filled as maker, both sides filled in ${ev.twoSidedMakerHoursPct}% of active coin-hours, and the net edge was ${p.pnl.netEdgeBps} bps of volume.`;
    case "grid-bot":
      return `Repeated order sizes (${ev.repeatedSizeOrderSharePct}% of orders), ${ev.makerVolumeSharePct}% maker volume and activity in ${ev.activeUtcHours} UTC hours are consistent with a grid bot.`;
    case "accumulator":
      return `${ev.oneSideSharePct}% of opened notional was on one side and only ${ev.closingFillSharePct}% of fills closed anything, consistent with scheduled accumulation.`;
    case "funding-harvester":
      return `Net funding of ${usd(v(p.funding?.netUsd))} matched or beat the realized trading result${h.medianHoldMinutes === null ? " and positions stayed open through the window" : ` and positions were held for a median ${holdText(h)}`}, consistent with harvesting funding${lean}.`;
    case "martingale":
      return `In ${ev.underwaterAddTripSharePct}% of round trips the account added to a position already under water, the largest add a median ${ev.medianLargestAddToFirstEntry}x the first entry, a pattern consistent with martingale-style averaging down.`;
    case "scalper":
      return `A median hold of ${holdText(h)}, with ${h.shareInBandPct}% of round trips closed within ${h.bandUpperMinutes} minutes, is consistent with scalping${lean}.`;
    case "day-trader":
      return `A median hold of ${holdText(h)}, with ${h.shareInBandPct}% of round trips closed inside a day, is consistent with day trading${lean}.`;
    case "swing":
      return `A median hold of ${holdText(h)}, with ${h.shareInBandPct}% of round trips lasting days rather than hours, is consistent with swing trading${lean}.`;
    case "position":
      return p.roundTrips.closed >= 3
        ? `A median hold of ${holdText(h)} is consistent with position trading${lean}.`
        : `No position went from flat to flat in the window; the fills scaled positions held through it, consistent with longer-term holding${lean}.`;
    default:
      return `With ${p.roundTrips.closed} closed round trips there is too little to infer a holding style${lean}.`;
  }
}

function resultSentence(p: Profile): string {
  const pnl = p.pnl;
  const rt = p.roundTrips;
  const gross = v(pnl.realizedPnlUsd);
  const net = v(pnl.netAfterFeesUsd);
  let s: string;
  const fees = v(pnl.feesUsd);
  if (fees < 0) s = `Realized PnL was ${usd(gross)}, or ${usd(net)} with ${usd(-fees)} of maker rebates`;
  else if (gross > 0 && net < 0) s = `Fees of ${usd(fees)} turned a gross realized gain of ${usd(gross)} into a net ${usd(net)}`;
  else if (gross >= 0) s = `Realized PnL was ${usd(gross)}, or ${usd(net)} after ${usd(fees)} in fees`;
  else s = `Realized PnL was ${usd(gross)} before fees and ${usd(net)} after them`;
  if (rt.closed >= 3 && rt.winRatePct !== null) {
    s += `; ${rt.winRatePct}% of round trips won`;
    if (rt.payoffRatio !== null) s += ` and the average win was ${fixed(rt.payoffRatio, 2)}x the average loss`;
    if (rt.profitFactor !== null && rt.wins > 0) s += ` (profit factor ${fixed(rt.profitFactor, 2)})`;
  } else if (pnl.winRatePct !== null) s += `; ${pnl.winRatePct}% of closing fills were profitable`;
  return `${s}.`;
}

function confidenceSentence(p: Profile): string {
  const n = p.roundTrips.closed;
  const orderBased = p.style === "market-maker" || p.style === "grid-bot" || p.style === "execution-algo" || p.style === "accumulator";
  const funding = p.style === "funding-harvester" ? p.funding : null;
  const sample = funding ? `${count(funding.payments)} hourly funding payments` : orderBased ? `${count(p.trades.orders)} orders` : `${count(n)} closed round trips`;
  const small = funding ? false : orderBased ? p.trades.orders < RULES.ordersMedium : n < RULES.sampleMedium;
  if (p.confidence === "low") {
    if (!funding && !orderBased && n === 0) return "Low confidence: no round trip closed in the window, so per-trade results cannot be measured.";
    if (small) return `Low confidence: ${sample} is too small a sample to tell skill from chance.`;
    return `Low confidence: the signals behind the label are only just past their thresholds, from ${sample}.`;
  }
  return `${p.confidence === "high" ? "High" : "Medium"} confidence, from ${sample}.`;
}

export function narrative(p: Profile, address: string, days: number, capped: boolean): string {
  const scope =
    `In the last ${days === 1 ? "day" : `${days} days`}, ${shortAddr(address)} made ${count(p.trades.fills)} fills in ${p.trades.markets} market${p.trades.markets === 1 ? "" : "s"}` +
    (p.roundTrips.closed > 0 ? ` and closed ${count(p.roundTrips.closed)} round trip${p.roundTrips.closed === 1 ? "" : "s"}` : "") +
    (capped ? `, covering only the last ${coverage(p)} before Hyperliquid's fill cap` : "") +
    ".";
  const traitText = p.traits.filter((t) => !(p.style === "martingale" && t.code === "adds-to-losers")).map((t) => t.text);
  const close = `${confidenceSentence(p)} This describes past fills only and is not advice.`;
  const build = (k: number, withDd: boolean) => {
    const parts = [scope, styleSentence(p), resultSentence(p)];
    if (withDd && v(p.pnl.maxDrawdownUsd) > 0 && v(p.pnl.maxDrawdownUsd) >= 0.25 * Math.max(Math.abs(v(p.pnl.realizedPnlUsd)), 1))
      parts.push(`The deepest drop in cumulative realized PnL was ${usd(v(p.pnl.maxDrawdownUsd))}.`);
    if (k > 0) parts.push(`It also ${joinList(traitText.slice(0, k))}.`);
    parts.push(close);
    return parts.join(" ");
  };
  const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
  for (let k = Math.min(2, traitText.length); k >= 0; k--) {
    for (const dd of [true, false]) {
      const s = build(k, dd);
      if (words(s) <= RULES.narrativeMaxWords) return s;
    }
  }
  return build(0, false);
}

function coverage(p: Profile): string {
  const w = p.window;
  return v(w.coveredHours) < 48 ? `${w.coveredHours} h` : `${w.coveredDays} days`;
}

function joinList(xs: string[]): string {
  if (xs.length <= 1) return xs.join("");
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

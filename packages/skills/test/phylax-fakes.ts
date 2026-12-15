// Fakes for the Phylax tests: no network. The Hyperliquid answers copy the shapes the live info API returned on
// 2026-12-14 (values trimmed and simplified).

import type { SkillContext } from "../src/types.ts";
import type { Chains } from "../src/chains.ts";

export type FakeClient = Record<string, (...a: never[]) => Promise<unknown>>;
export type HlRouter = (body: Record<string, unknown>) => unknown;

export const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

export function ctxWith(client: FakeClient, hl: HlRouter = () => ({ role: "missing" }), calls: Record<string, unknown>[] = []): SkillContext {
  const chains = {
    evm: () => client,
    hlInfo: async (body: Record<string, unknown>) => {
      calls.push(body);
      const out = hl(body);
      if (out instanceof Error) throw out;
      return structuredClone(out);
    },
    explorerAddress: (_c: string, a: string) => `https://explorer.test/address/${a}`,
    explorerTx: (_c: string, h: string) => `https://explorer.test/tx/${h}`,
  } as unknown as Chains;
  return {
    net: {
      fetchText: async () => {
        throw new Error("no network in tests");
      },
      json: async () => {
        throw new Error("no network in tests");
      },
    },
    chains,
    now: () => NOW,
    signal: new AbortController().signal,
    keys: {},
  };
}

/* ---------- market fixtures ---------- */

const level = (px: number, sz: number) => ({ px: String(px), sz: String(sz), n: 1 });

/** Bids from `bid` downward and asks from `ask` upward, `step` apart, each `sz` deep. */
export function book(coin: string, bid: number, ask: number, step: number, sz: number, levels = 20) {
  return {
    coin,
    time: NOW,
    levels: [Array.from({ length: levels }, (_, i) => level(+(bid - i * step).toFixed(8), sz)), Array.from({ length: levels }, (_, i) => level(+(ask + i * step).toFixed(8), sz))],
  };
}

export const MAIN_META = [
  {
    universe: [
      { szDecimals: 5, name: "BTC", maxLeverage: 40, marginTableId: 56 },
      { szDecimals: 1, name: "MATIC", maxLeverage: 20, marginTableId: 20, isDelisted: true },
      { szDecimals: 2, name: "SOL", maxLeverage: 20, marginTableId: 20 },
      { szDecimals: 0, name: "HPOS", maxLeverage: 3, marginTableId: 3, onlyIsolated: true, marginMode: "strictIsolated" },
    ],
    marginTables: [[56, { description: "tiered 40x", marginTiers: [{ lowerBound: "0.0", maxLeverage: 40 }, { lowerBound: "150000000.0", maxLeverage: 20 }] }]],
    collateralToken: 0,
  },
  [
    { funding: "0.0000125", openInterest: "45355.1", prevDayPx: "47856.0", dayNtlVlm: "2140981386.0", premium: "-0.0002", oraclePx: "46867.0", markPx: "46852.0", midPx: "46853.5", impactPxs: ["46853.0", "46857.0"], dayBaseVlm: "45103.0" },
    { funding: "0.0", openInterest: "0.0", prevDayPx: "0.37621", dayNtlVlm: "0.0", premium: null, oraclePx: "0.3754", markPx: "0.37621", midPx: null, impactPxs: null, dayBaseVlm: "0.0" },
    { funding: "0.00001", openInterest: "1000000", prevDayPx: "58", dayNtlVlm: "500000000", premium: "0", oraclePx: "58.1", markPx: "58.0", midPx: "58.005", impactPxs: null, dayBaseVlm: "1" },
    { funding: "0.0", openInterest: "0.0", prevDayPx: "0.1", dayNtlVlm: "0.0", premium: null, oraclePx: "0.1", markPx: "0.1", midPx: "0.1", impactPxs: null, dayBaseVlm: "0.0" },
  ],
];

export const XYZ_META = [
  {
    universe: [{ szDecimals: 3, name: "xyz:TSLA", maxLeverage: 20, marginTableId: 20, growthMode: "enabled" }],
    marginTables: [[50, { description: "", marginTiers: [{ lowerBound: "0.0", maxLeverage: 50 }] }]],
    collateralToken: 0,
  },
  [{ funding: "-0.0000008", openInterest: "98106.79", prevDayPx: "352.16", dayNtlVlm: "10446782.37", premium: "-0.0001", oraclePx: "354.87", markPx: "354.82", midPx: "354.83", impactPxs: ["354.784", "354.865"], dayBaseVlm: "29500.9" }],
];

export const SPOT_META = [
  {
    universe: [
      { tokens: [1, 0], name: "PURR/USDC", index: 0, isCanonical: true },
      { tokens: [150, 0], name: "@107", index: 107, isCanonical: false },
      { tokens: [151, 0], name: "@200", index: 200, isCanonical: false },
    ],
    tokens: [
      { name: "USDC", szDecimals: 8, weiDecimals: 8, index: 0 },
      { name: "PURR", szDecimals: 0, weiDecimals: 5, index: 1 },
      ...Array.from({ length: 148 }, (_, i) => ({ name: `T${i + 2}`, szDecimals: 2, weiDecimals: 8, index: i + 2 })),
      { name: "HYPE", szDecimals: 2, weiDecimals: 8, index: 150 },
      { name: "HYPE", szDecimals: 2, weiDecimals: 8, index: 151 },
    ],
  },
  [
    { prevDayPx: "0.058", dayNtlVlm: "808848.6", markPx: "0.055357", midPx: "0.055317", circulatingSupply: "594515772", coin: "PURR/USDC", totalSupply: "594515783", dayBaseVlm: "14300368.0" },
    { prevDayPx: "61.339", dayNtlVlm: "22108752.18", markPx: "62.739", midPx: "62.7395", circulatingSupply: "300603713", coin: "@107", totalSupply: "998564551", dayBaseVlm: "359679.79" },
    { prevDayPx: "1", dayNtlVlm: "12.0", markPx: "1.0", midPx: "1.0", circulatingSupply: "1", coin: "@200", totalSupply: "1", dayBaseVlm: "12" },
  ],
];

export const PERP_DEXS = [null, { name: "xyz", fullName: "XYZ", deployer: "0x88806a71d74ad0a510b350545c9ae490912f0888" }];

export const BOOKS: Record<string, unknown> = {
  BTC: book("BTC", 46853, 46854, 1, 0.5),
  SOL: book("SOL", 58.0, 58.01, 0.01, 10),
  "xyz:TSLA": book("xyz:TSLA", 354.82, 354.84, 0.01, 5),
  "@107": book("@107", 62.739, 62.74, 0.001, 20),
  "PURR/USDC": book("PURR/USDC", 0.05531, 0.05532, 0.00001, 100000),
  HPOS: book("HPOS", 0.0999, 0.1001, 0.0001, 1000),
};

export const USER = "0xecb63caa47c7c4e77f60f1ce858cf28dc2b82b00";

export function clearinghouse(positions: { coin: string; szi: string; lev?: number }[], accountValue = "100000.0", withdrawable = "50000.0") {
  return {
    marginSummary: { accountValue, totalNtlPos: "0.0", totalRawUsd: "0.0", totalMarginUsed: "0.0" },
    crossMarginSummary: { accountValue, totalNtlPos: "0.0", totalRawUsd: "0.0", totalMarginUsed: "0.0" },
    crossMaintenanceMarginUsed: "0.0",
    withdrawable,
    assetPositions: positions.map((p) => ({
      type: "oneWay",
      position: { coin: p.coin, szi: p.szi, leverage: { type: "cross", value: p.lev ?? 20 }, entryPx: "47000.0", positionValue: "0", unrealizedPnl: "0", returnOnEquity: "0", liquidationPx: "99000.0", marginUsed: "0", maxLeverage: 40, cumFunding: { allTime: "0", sinceOpen: "0", sinceChange: "0" } },
    })),
    time: NOW,
  };
}

export interface MarketWorld {
  state?: unknown;
  active?: unknown;
  spotState?: unknown;
  role?: unknown;
  books?: Record<string, unknown>;
  /** Replaces the main-dex or xyz-dex metaAndAssetCtxs answer. */
  meta?: unknown;
  xyzMeta?: unknown;
  openOrders?: unknown;
  rateLimit?: unknown;
}

/** Answers the info requests order-check makes. */
export function marketRouter(w: MarketWorld = {}): HlRouter {
  return (b) => {
    switch (b.type) {
      case "metaAndAssetCtxs":
        return b.dex === "xyz" ? (w.xyzMeta ?? XYZ_META) : b.dex ? new Error("HTTP 500") : (w.meta ?? MAIN_META);
      case "perpDexs":
        return PERP_DEXS;
      case "spotMetaAndAssetCtxs":
        return SPOT_META;
      case "spotMeta":
        return SPOT_META[0];
      case "l2Book":
        return (w.books ?? BOOKS)[String(b.coin)] ?? new Error("HTTP 500");
      case "clearinghouseState":
        return w.state ?? clearinghouse([]);
      case "activeAssetData":
        return w.active ?? { user: b.user, coin: b.coin, leverage: { type: "cross", value: 20 }, maxTradeSzs: ["10.0", "10.0"], availableToTrade: ["50000.0", "50000.0"], markPx: "46852.0" };
      case "spotClearinghouseState":
        return w.spotState ?? { balances: [] };
      case "userRole":
        return w.role ?? { role: "user" };
      case "openOrders":
        return w.openOrders ?? [];
      case "userRateLimit":
        return w.rateLimit ?? { cumVlm: "250000.0", nRequestsUsed: 120, nRequestsCap: 260000, nRequestsSurplus: 0 };
      default:
        return new Error(`unexpected request ${String(b.type)}`);
    }
  };
}

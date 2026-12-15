import assert from "node:assert/strict";
import type { Chains } from "../src/chains.ts";
import type { runSkill } from "../src/runtime.ts";
import type { SkillContext } from "../src/types.ts";

// Shared fakes for the Metron tests. No network: every Hyperliquid answer comes from a handler.
// ---------------------------------------------------------------------------------------------------------------
// Fakes: shapes copied from Hyperliquid's live info API (2026-12-14), trimmed to a few markets.

export const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

const perpMeta = {
  universe: [
    { szDecimals: 5, name: "BTC", maxLeverage: 40, marginTableId: 56 },
    { szDecimals: 2, name: "HYPE", maxLeverage: 10, marginTableId: 10 },
    { szDecimals: 0, name: "APE", maxLeverage: 5, marginTableId: 5 },
    { szDecimals: 1, name: "MATIC", maxLeverage: 20, marginTableId: 20, isDelisted: true },
    { szDecimals: 0, name: "kPEPE", maxLeverage: 10, marginTableId: 10 },
  ],
  marginTables: [],
  collateralToken: 0,
};
const perpCtxs = [
  { funding: "0.0000125", openInterest: "45000.0", prevDayPx: "48000.0", dayNtlVlm: "2200000000.0", premium: "-0.0004", oraclePx: "46800.0", markPx: "46750.0", midPx: "46749.5", impactPxs: ["46749.0", "46751.0"], dayBaseVlm: "46000.0" },
  { funding: "0.00005", openInterest: "1000000.0", prevDayPx: "60.0", dayNtlVlm: "300000000.0", premium: "0.0002", oraclePx: "61.5", markPx: "61.6", midPx: "61.61", impactPxs: null, dayBaseVlm: "5000000.0" },
  { funding: "-0.00014", openInterest: "30000000.0", prevDayPx: "0.05", dayNtlVlm: "750000.0", premium: "-0.0016", oraclePx: "0.0485", markPx: "0.0484", midPx: "0.04839", impactPxs: null, dayBaseVlm: "1.0" },
  { funding: "0.001", openInterest: "99999999.0", prevDayPx: "0.37", dayNtlVlm: "0.0", premium: null, oraclePx: "0.375", markPx: "0.376", midPx: null, impactPxs: null, dayBaseVlm: "0.0" },
  { funding: "-0.00002", openInterest: "100.0", prevDayPx: "0.0036", dayNtlVlm: "3000000.0", premium: "0.0", oraclePx: "0.0036", markPx: "0.0036", midPx: "0.0036", impactPxs: null, dayBaseVlm: "1.0" },
];

const xyzMeta = { universe: [{ szDecimals: 3, name: "xyz:TSLA", maxLeverage: 20, marginTableId: 20, growthMode: "enabled" }], marginTables: [], collateralToken: 0 };
const xyzCtxs = [{ funding: "0.00000625", openInterest: "97863.812", prevDayPx: "350.0", dayNtlVlm: "50000000.0", premium: "0.0001", oraclePx: "354.0", markPx: "354.25", midPx: "354.2", impactPxs: null, dayBaseVlm: "1.0" }];

const tok = (name: string, index: number, szDecimals = 2) => ({ name, szDecimals, weiDecimals: 8, index, tokenId: `0x${index.toString(16).padStart(32, "0")}`, isCanonical: false, evmContract: null, fullName: null, deployerTradingFeeShare: "0.0" });
const spotMeta = {
  universe: [
    { tokens: [1, 0], name: "PURR/USDC", index: 0, isCanonical: true },
    { tokens: [150, 0], name: "@107", index: 107, isCanonical: false },
    { tokens: [360, 0], name: "@230", index: 230, isCanonical: false },
    { tokens: [150, 360], name: "@232", index: 232, isCanonical: false },
    { tokens: [277, 0], name: "@173", index: 173, isCanonical: false },
  ],
  tokens: [tok("USDC", 0, 8), tok("PURR", 1, 0), { ...tok("HYPE", 150), fullName: "Hyperliquid" }, tok("RUB", 277), tok("USDH", 360)],
};
const spotCtxs = [
  { prevDayPx: "0.058", dayNtlVlm: "776586.97", markPx: "0.0537", midPx: "0.0536", circulatingSupply: "594515983.13", coin: "PURR/USDC", totalSupply: "594515994.44", dayBaseVlm: "13704711.0" },
  { prevDayPx: "61.18", dayNtlVlm: "20925921.09", markPx: "61.614", midPx: "61.6", circulatingSupply: "300602867.78", coin: "@107", totalSupply: "998564616.92", dayBaseVlm: "340829.74" },
  { prevDayPx: "1.0", dayNtlVlm: "5000000.0", markPx: "0.9995", midPx: "0.999", circulatingSupply: "100000000.0", coin: "@230", totalSupply: "100000000.0", dayBaseVlm: "5000000.0" },
  { prevDayPx: "61.0", dayNtlVlm: "1000000.0", markPx: "61.7", midPx: "61.65", circulatingSupply: "300602867.78", coin: "@232", totalSupply: "998564616.92", dayBaseVlm: "16000.0" },
  // An idle book: no volume, an absurd mid. It must not price anything.
  { prevDayPx: "16027.0", dayNtlVlm: "0.0", markPx: "14769.0", midPx: "12084.5", circulatingSupply: "0.99", coin: "@173", totalSupply: "99999999.99", dayBaseVlm: "0.0" },
];

// A builder dex settled in USDH (token 360), as flx is live.
const flxMeta = { universe: [{ szDecimals: 2, name: "flx:GOLD", maxLeverage: 10, marginTableId: 10 }], marginTables: [], collateralToken: 360 };
const flxCtxs = [{ funding: "-0.0002", openInterest: "1000.0", prevDayPx: "2600.0", dayNtlVlm: "4000000.0", premium: "-0.001", oraclePx: "2650.0", markPx: "2648.0", midPx: "2648.5", impactPxs: null, dayBaseVlm: "1.0" }];

export type Handler = (body: Record<string, unknown>) => unknown;

export function marketHandler(): Handler {
  return (body) => {
    switch (body.type) {
      case "metaAndAssetCtxs":
        if (body.dex === "flx") return [flxMeta, flxCtxs];
        return body.dex === "xyz" ? [xyzMeta, xyzCtxs] : [perpMeta, perpCtxs];
      case "spotMetaAndAssetCtxs":
        return [spotMeta, spotCtxs];
      case "perpDexs":
        return [null, { name: "xyz", fullName: "XYZ" }, { name: "flx", fullName: "Felix" }];
      default:
        throw new Error(`unexpected info call ${JSON.stringify(body)}`);
    }
  };
}

const noNet = { fetchText: () => Promise.reject(new Error("no network in tests")), json: () => Promise.reject(new Error("no network in tests")) };

export function deps(handler: Handler) {
  const calls: Record<string, unknown>[] = [];
  const chains: Chains = {
    evm: () => {
      throw new Error("no EVM in this test");
    },
    hlInfo: async <T>(body: Record<string, unknown>) => {
      calls.push(body);
      return handler(body) as T;
    },
    explorerAddress: (c, a) => `https://explorer.test/${c}/address/${a}`,
    explorerTx: (c, h) => `https://explorer.test/${c}/tx/${h}`,
  };
  return { deps: { net: noNet, chains, now: () => NOW }, calls };
}

export const out = <T = any>(r: Awaited<ReturnType<typeof runSkill>>): T => {
  if (!r.ok) assert.fail(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r.output as T;
};

// ---------------------------------------------------------------------------------------------------------------
/** A SkillContext for calling loaders directly. */
export function ctxOf(d: ReturnType<typeof deps>["deps"]): SkillContext {
  return { ...d, signal: new AbortController().signal, keys: {} } as unknown as SkillContext;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading checks, shared by the Metron and Pheme tests.

/** Every numeric leaf of an answer (strings are not searched). */
export function numericLeaves(x: unknown, out: number[] = []): number[] {
  if (typeof x === "number" && Number.isFinite(x)) out.push(x);
  else if (Array.isArray(x)) for (const v of x) numericLeaves(v, out);
  else if (x && typeof x === "object") for (const v of Object.values(x)) numericLeaves(v, out);
  return out;
}

const SCALE: Record<string, number> = { k: 1e3, M: 1e6, B: 1e9 };

/** Numbers as written in a reading: 1,234 / 0.21 / -12.5% / $1.23M / $45.6k / 3.4x. Addresses and coin names are skipped. */
export function numbersIn(text: string): { raw: string; value: number; tol: number }[] {
  const clean = text.replace(/0x[0-9a-fA-F]+(…[0-9a-fA-F]+)?/g, " ");
  const re = /(?<![\w@:.])([+-]?)\$?(\d[\d,]*)(\.\d+)?([kMB](?![A-Za-z]))?/g;
  const out: { raw: string; value: number; tol: number }[] = [];
  for (const m of clean.matchAll(re)) {
    const intPart = m[2]!.replace(/,/g, "");
    const dec = m[3] ?? "";
    const scale = m[4] ? SCALE[m[4]]! : 1;
    const value = Number(`${m[1] === "-" ? "-" : ""}${intPart}${dec}`) * scale;
    const decimals = dec ? dec.length - 1 : 0;
    out.push({ raw: m[0], value, tol: 0.5 * 10 ** -decimals * scale + 1e-9 });
  }
  return out;
}

/** Asserts that every number in the reading equals (after the reading's rounding) a numeric field of the answer. */
export function assertNumbersTrace(reading: string, answer: unknown): void {
  const leaves = numericLeaves(answer);
  for (const n of numbersIn(reading)) {
    const hit = leaves.some((l) => Math.abs(l - n.value) <= n.tol || Math.abs(Math.abs(l) - Math.abs(n.value)) <= n.tol);
    assert.ok(hit, `"${n.raw}" in the reading is not a field of the answer: ${reading}`);
  }
}

/** Sentences, split at a full stop followed by a space and a capital or digit. */
export const sentences = (s: string) => s.split(/(?<=[.!?])\s+(?=[A-Z0-9$"])/).filter(Boolean);

/** Readings state facts and hedged inferences; they never tell the reader what to do. */
export const ADVICE = /\b(you should|should|recommend|we suggest|consider (buying|selling)|buy now|sell now|take profit|stop loss)\b/i;

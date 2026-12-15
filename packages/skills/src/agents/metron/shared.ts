import { getAddress, isAddress } from "viem";
import { z } from "zod";
import { SkillError, type SkillContext } from "../../types.ts";

// Shared pieces for Metron: input schemas, number parsing, market names, and typed loaders for Hyperliquid's info
// API. Hyperliquid sends numbers as decimal strings; everything here parses them once and keeps null for missing
// values.

export const addressInput = z
  .string()
  .trim()
  .refine((v) => isAddress(v, { strict: false }), "must be a 0x address with 40 hex characters")
  .transform((v) => getAddress(v));

export const coinInput = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .describe('Market name: a perp such as "BTC" or "HYPE", a builder-dex perp such as "xyz:TSLA", a spot pair such as "HYPE/USDC", or a spot index such as "@107".');

/** Parses a Hyperliquid decimal string (or number). Null when missing or not finite. */
export function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Rounds to a fixed number of decimals, for USD amounts and percentages. */
export function fixed(n: number | null, decimals = 2): number | null {
  if (n === null || !Number.isFinite(n)) return null;
  const f = 10 ** decimals;
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

/** Rounds to significant digits, for prices that range from 0.00001 to 100000. */
export function sig(n: number | null, digits = 6): number | null {
  if (n === null || !Number.isFinite(n)) return null;
  if (n === 0) return 0;
  return Number(n.toPrecision(digits));
}

export const pct = (ratio: number | null, decimals = 4): number | null => (ratio === null ? null : fixed(ratio * 100, decimals));

export const HOURS_PER_YEAR = 24 * 365;

/** Funding on Hyperliquid is paid every hour; the API reports the hourly rate. */
export function annualizedFundingPct(hourly: number | null): number | null {
  return hourly === null ? null : fixed(hourly * HOURS_PER_YEAR * 100, 2);
}

export const iso = (ms: number): string => new Date(ms).toISOString();

export function shortAddr(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

// ---------------------------------------------------------------------------------------------------------------
// Raw Hyperliquid shapes (checked against the live API on 2026-12-14).

export interface PerpUniverseItem {
  name: string;
  szDecimals: number;
  maxLeverage: number;
  marginTableId?: number;
  onlyIsolated?: boolean;
  isDelisted?: boolean;
  marginMode?: string;
}

export interface PerpAssetCtx {
  funding: string;
  openInterest: string;
  prevDayPx: string;
  dayNtlVlm: string;
  premium: string | null;
  oraclePx: string;
  markPx: string;
  midPx: string | null;
  impactPxs: string[] | null;
  dayBaseVlm: string;
}

export interface SpotToken {
  name: string;
  szDecimals: number;
  weiDecimals: number;
  index: number;
  tokenId: string;
  isCanonical: boolean;
  evmContract: { address: string; evm_extra_wei_decimals: number } | null;
  fullName: string | null;
}

export interface SpotPair {
  tokens: [number, number];
  name: string;
  index: number;
  isCanonical: boolean;
}

export interface SpotAssetCtx {
  prevDayPx: string;
  dayNtlVlm: string;
  markPx: string;
  midPx: string | null;
  circulatingSupply?: string;
  totalSupply?: string;
  coin: string;
  dayBaseVlm: string;
}

export interface PerpPositionRaw {
  coin: string;
  szi: string;
  leverage: { type: "cross" | "isolated"; value: number; rawUsd?: string };
  entryPx: string | null;
  positionValue: string;
  unrealizedPnl: string;
  returnOnEquity: string;
  liquidationPx: string | null;
  marginUsed: string;
  maxLeverage: number;
  cumFunding?: { allTime: string; sinceOpen: string; sinceChange: string };
}

export interface MarginSummaryRaw {
  accountValue: string;
  totalNtlPos: string;
  totalRawUsd: string;
  totalMarginUsed: string;
}

export interface ClearinghouseStateRaw {
  marginSummary: MarginSummaryRaw;
  crossMarginSummary: MarginSummaryRaw;
  crossMaintenanceMarginUsed: string;
  withdrawable: string;
  assetPositions: { type: string; position: PerpPositionRaw }[];
  time: number;
}

export interface SpotBalanceRaw {
  coin: string;
  token: number;
  total: string;
  hold: string;
  entryNtl: string;
}

export interface OpenOrderRaw {
  coin: string;
  side: "A" | "B";
  limitPx: string;
  sz: string;
  oid: number;
  timestamp: number;
  isTrigger?: boolean;
  reduceOnly?: boolean;
  orderType?: string;
}

export interface FillRaw {
  coin: string;
  px: string;
  sz: string;
  side: "A" | "B";
  time: number;
  startPosition: string;
  dir: string;
  closedPnl: string;
  hash: string;
  oid: number;
  crossed: boolean;
  fee: string;
  tid: number;
  feeToken: string;
  /** Present when the fill was part of a liquidation: { liquidatedUser, markPx, method: "market" | "backstop" }. */
  liquidation?: unknown;
  /** Client order id set by the order's sender; absent when none was set. */
  cloid?: string | null;
  /** Id of the TWAP order this fill is a slice of; null for ordinary fills. */
  twapId?: number | null;
  builderFee?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Loaders

export interface PerpMarket {
  dex: string;
  meta: PerpUniverseItem;
  ctx: PerpAssetCtx;
}

export interface PerpDex {
  dex: string;
  markets: PerpMarket[];
  /** Spot token index the dex settles in: 0 (USDC) on the main dex, other stablecoins on some builder dexes. */
  collateralToken: number;
}

/** Perp markets of one dex ("" is the main Hyperliquid dex), meta zipped with its live context by index. */
export async function loadPerpDex(ctx: SkillContext, dex = ""): Promise<PerpDex> {
  const body: Record<string, unknown> = { type: "metaAndAssetCtxs" };
  if (dex) body.dex = dex;
  const res = await ctx.chains.hlInfo<[{ universe: PerpUniverseItem[]; collateralToken?: number }, PerpAssetCtx[]]>(body);
  if (!Array.isArray(res) || !res[0] || !Array.isArray(res[0].universe) || !Array.isArray(res[1])) throw new Error("unexpected metaAndAssetCtxs answer");
  const markets: PerpMarket[] = [];
  res[0].universe.forEach((meta, i) => {
    const c = res[1][i];
    if (c) markets.push({ dex, meta, ctx: c });
  });
  return { dex, markets, collateralToken: typeof res[0].collateralToken === "number" ? res[0].collateralToken : USDC_TOKEN };
}

export async function loadPerps(ctx: SkillContext, dex = ""): Promise<PerpMarket[]> {
  return (await loadPerpDex(ctx, dex)).markets;
}

/** Names of the builder-deployed (HIP-3) perp dexes. The first entry of perpDexs is null: the main dex. */
export async function loadPerpDexNames(ctx: SkillContext): Promise<string[]> {
  const res = await ctx.chains.hlInfo<({ name: string } | null)[]>({ type: "perpDexs" });
  if (!Array.isArray(res)) return [];
  return res.filter((d): d is { name: string } => !!d && typeof d.name === "string" && d.name.length > 0).map((d) => d.name);
}

export interface SpotData {
  tokens: Map<number, SpotToken>;
  pairs: SpotPair[];
  ctxByCoin: Map<string, SpotAssetCtx>;
  /**
   * USD price per token index, from USDC pairs first, then through other priced quote tokens. Only pairs that traded
   * at least MIN_PRICING_VOLUME_USD in the last 24 hours set a price: an idle book can show any mid.
   */
  usdPrice: Map<number, number>;
}

export const USDC_TOKEN = 0;
export const MIN_PRICING_VOLUME_USD = 100;

export async function loadSpot(ctx: SkillContext): Promise<SpotData> {
  const res = await ctx.chains.hlInfo<[{ universe: SpotPair[]; tokens: SpotToken[] }, SpotAssetCtx[]]>({ type: "spotMetaAndAssetCtxs" });
  if (!Array.isArray(res) || !res[0] || !Array.isArray(res[0].universe) || !Array.isArray(res[0].tokens)) throw new Error("unexpected spotMetaAndAssetCtxs answer");
  const tokens = new Map(res[0].tokens.map((t) => [t.index, t]));
  const ctxByCoin = new Map((res[1] ?? []).map((c) => [c.coin, c]));
  const pairs = res[0].universe;
  return { tokens, pairs, ctxByCoin, usdPrice: priceTokens(pairs, ctxByCoin) };
}

export function pairPx(c: SpotAssetCtx | undefined): number | null {
  if (!c) return null;
  const mid = num(c.midPx);
  if (mid !== null && mid > 0) return mid;
  const mark = num(c.markPx);
  return mark !== null && mark > 0 ? mark : null;
}

function priceTokens(pairs: SpotPair[], ctxByCoin: Map<string, SpotAssetCtx>): Map<number, number> {
  const price = new Map<number, number>([[USDC_TOKEN, 1]]);
  const volume = new Map<number, number>();
  // Up to three passes: USDC pairs, then pairs quoted in tokens priced in an earlier pass.
  for (let pass = 0; pass < 3; pass++) {
    let added = false;
    for (const p of pairs) {
      const [base, quote] = p.tokens;
      const qp = price.get(quote);
      if (qp === undefined || (price.has(base) && !volume.has(base))) continue;
      const c = ctxByCoin.get(p.name);
      const px = pairPx(c);
      if (px === null) continue;
      const vol = (num(c?.dayNtlVlm) ?? 0) * qp;
      if (vol < MIN_PRICING_VOLUME_USD) continue;
      // Among several pairs for the same base, the most traded one sets the price.
      if (price.has(base) && (volume.get(base) ?? 0) >= vol) continue;
      if (!price.has(base)) added = true;
      price.set(base, px * qp);
      volume.set(base, vol);
    }
    if (!added) break;
  }
  return price;
}

export function pairLabel(spot: SpotData, p: SpotPair): string {
  const b = spot.tokens.get(p.tokens[0])?.name ?? `#${p.tokens[0]}`;
  const q = spot.tokens.get(p.tokens[1])?.name ?? `#${p.tokens[1]}`;
  return `${b}/${q}`;
}

/** HYPE's token index on HyperCore. */
export const HYPE_TOKEN = 150;

export function hypeUsd(spot: SpotData): number | null {
  return spot.usdPrice.get(HYPE_TOKEN) ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Perp positions across all dexes

export interface Position {
  coin: string;
  dex: string;
  side: "long" | "short";
  size: number;
  entryPx: number | null;
  markPx: number | null;
  notionalUsd: number | null;
  unrealizedPnlUsd: number | null;
  roePct: number | null;
  leverage: { type: "cross" | "isolated"; value: number };
  liquidationPx: number | null;
  /** How far the mark may move against the position before it reaches the liquidation price, in percent. */
  distanceToLiquidationPct: number | null;
  marginUsedUsd: number | null;
  /** Positive: the position paid funding since it was opened; negative: it received funding. */
  fundingSinceOpenUsd: number | null;
}

export function toPosition(raw: PerpPositionRaw, dex: string): Position | null {
  const szi = num(raw.szi);
  if (szi === null || szi === 0) return null;
  const size = Math.abs(szi);
  const notional = num(raw.positionValue);
  const mark = notional !== null ? notional / size : null;
  const liq = num(raw.liquidationPx);
  const side = szi > 0 ? "long" : "short";
  let dist: number | null = null;
  if (liq !== null && liq > 0 && mark !== null && mark > 0) dist = side === "long" ? (mark - liq) / mark : (liq - mark) / mark;
  return {
    coin: raw.coin,
    dex: dex || "main",
    side,
    size,
    entryPx: sig(num(raw.entryPx)),
    markPx: sig(mark),
    notionalUsd: fixed(notional),
    unrealizedPnlUsd: fixed(num(raw.unrealizedPnl)),
    roePct: pct(num(raw.returnOnEquity), 2),
    leverage: { type: raw.leverage?.type === "isolated" ? "isolated" : "cross", value: num(raw.leverage?.value) ?? 0 },
    liquidationPx: liq !== null && liq > 0 ? sig(liq) : null,
    distanceToLiquidationPct: dist === null ? null : fixed(dist * 100, 2),
    marginUsedUsd: fixed(num(raw.marginUsed)),
    fundingSinceOpenUsd: fixed(num(raw.cumFunding?.sinceOpen)),
  };
}

export interface DexAccount {
  dex: string;
  state: ClearinghouseStateRaw;
}

export interface PerpAccounts {
  accounts: DexAccount[];
  /** Builder dexes whose state could not be read. */
  failedDexes: string[];
}

function hasActivity(s: ClearinghouseStateRaw): boolean {
  return (s.assetPositions?.length ?? 0) > 0 || Math.abs(num(s.marginSummary?.accountValue) ?? 0) >= 0.01;
}

/**
 * The user's perp clearinghouse state on the main dex and on every builder dex. The main dex must answer; a builder
 * dex that fails is listed in failedDexes. Builder dexes with nothing in them are dropped.
 */
export async function loadPerpAccounts(ctx: SkillContext, user: string): Promise<PerpAccounts> {
  const [main, dexNames] = await Promise.all([
    ctx.chains.hlInfo<ClearinghouseStateRaw>({ type: "clearinghouseState", user }),
    loadPerpDexNames(ctx).catch(() => [] as string[]),
  ]);
  if (!main || !main.marginSummary) throw new Error("unexpected clearinghouseState answer");
  const others = await Promise.allSettled(dexNames.map((dex) => ctx.chains.hlInfo<ClearinghouseStateRaw>({ type: "clearinghouseState", user, dex })));
  const accounts: DexAccount[] = [{ dex: "", state: main }];
  const failedDexes: string[] = [];
  others.forEach((r, i) => {
    const dex = dexNames[i]!;
    if (r.status === "fulfilled" && r.value && r.value.marginSummary) {
      if (hasActivity(r.value)) accounts.push({ dex, state: r.value });
    } else failedDexes.push(dex);
  });
  return { accounts, failedDexes };
}

export function positionsOf(p: PerpAccounts): Position[] {
  const out: Position[] = [];
  for (const a of p.accounts) for (const ap of a.state.assetPositions ?? []) {
    const pos = toPosition(ap.position, a.dex);
    if (pos) out.push(pos);
  }
  return out;
}

export function perpAccountValue(p: PerpAccounts): number {
  return p.accounts.reduce((s, a) => s + (num(a.state.marginSummary.accountValue) ?? 0), 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Spot balances

export interface SpotBalance {
  coin: string;
  token: number;
  total: string;
  hold: string;
  priceUsd: number | null;
  valueUsd: number | null;
}

export function valueSpotBalances(raw: SpotBalanceRaw[], spot: SpotData): { balances: SpotBalance[]; totalUsd: number; unpriced: string[] } {
  const balances: SpotBalance[] = [];
  const unpriced: string[] = [];
  let totalUsd = 0;
  for (const b of raw) {
    const amount = num(b.total) ?? 0;
    if (amount === 0) continue;
    const price = spot.usdPrice.get(b.token) ?? null;
    const value = price === null ? null : amount * price;
    if (value === null) unpriced.push(b.coin);
    else totalUsd += value;
    balances.push({ coin: b.coin, token: b.token, total: b.total, hold: b.hold, priceUsd: sig(price), valueUsd: fixed(value) });
  }
  balances.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1));
  return { balances, totalUsd, unpriced };
}

/** Account mode: "unifiedAccount" and "portfolioMargin" accounts keep perp collateral in spot balances. */
export async function loadAbstraction(ctx: SkillContext, user: string): Promise<string | null> {
  try {
    const r = await ctx.chains.hlInfo<unknown>({ type: "userAbstraction", user });
    return typeof r === "string" ? r : null;
  } catch {
    return null;
  }
}

export function isUnifiedMode(mode: string | null): boolean {
  return mode === "unifiedAccount" || mode === "portfolioMargin";
}

/** Hyperliquid's own total for the address (spot, every perp dex, staking, vaults): last point of the portfolio history. */
export async function loadReportedTotal(ctx: SkillContext, user: string): Promise<number | null> {
  try {
    const r = await ctx.chains.hlInfo<[string, { accountValueHistory: [number, string][] }][]>({ type: "portfolio", user });
    if (!Array.isArray(r)) return null;
    const entry = r.find((e) => Array.isArray(e) && e[0] === "day") ?? r.find((e) => Array.isArray(e) && e[0] === "allTime");
    const hist = entry?.[1]?.accountValueHistory;
    const last = Array.isArray(hist) && hist.length > 0 ? hist[hist.length - 1] : undefined;
    return last ? num(last[1]) : null;
  } catch {
    return null;
  }
}

export interface StakingAndVaults {
  /** HYPE in the staking account: delegated, undelegated and pending withdrawal. Null when it could not be read. */
  stakedHype: string | null;
  vaults: { vaultAddress: string; equityUsd: number | null }[] | null;
}

/** Staked HYPE (delegatorSummary) and vault deposits (userVaultEquities). Either may be null if unreadable. */
export async function loadStakingAndVaults(ctx: SkillContext, user: string): Promise<StakingAndVaults> {
  const [st, vs] = await Promise.allSettled([
    ctx.chains.hlInfo<{ delegated: string; undelegated: string; totalPendingWithdrawal: string }>({ type: "delegatorSummary", user }),
    ctx.chains.hlInfo<{ vaultAddress: string; equity: string }[]>({ type: "userVaultEquities", user }),
  ]);
  let stakedHype: string | null = null;
  if (st.status === "fulfilled" && st.value && typeof st.value === "object") {
    const total = (num(st.value.delegated) ?? 0) + (num(st.value.undelegated) ?? 0) + (num(st.value.totalPendingWithdrawal) ?? 0);
    stakedHype = String(Number(total.toFixed(8)));
  }
  const vaults =
    vs.status === "fulfilled" && Array.isArray(vs.value) ? vs.value.map((v) => ({ vaultAddress: v.vaultAddress, equityUsd: fixed(num(v.equity)) })) : null;
  return { stakedHype, vaults };
}

/** Levenshtein distance, for "did you mean" suggestions on short market names. */
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n]!;
}

// ---------------------------------------------------------------------------------------------------------------
// Market names: "BTC", "xyz:TSLA", "HYPE/USDC", "@107"

export interface ResolvedMarket {
  kind: "perp" | "spot";
  /** The name Hyperliquid's API uses for the market (e.g. "BTC", "xyz:TSLA", "@107", "PURR/USDC"). */
  coin: string;
  /** Readable name: the perp name, or "BASE/QUOTE" for spot. */
  label: string;
  /** "main" or a builder dex name for perps; null for spot. */
  dex: string | null;
  /** Token the prices are quoted in. */
  quote: string;
  /** USD price of the quote token; null when no traded pair prices it. */
  quoteUsd: number | null;
  markPx: number | null;
  szDecimals: number | null;
  delisted: boolean;
}

export function findSpotPair(spot: SpotData, query: string): SpotPair | null {
  const q = query.toUpperCase();
  if (q.startsWith("@")) return spot.pairs.find((p) => p.name.toUpperCase() === q) ?? null;
  const exact = spot.pairs.find((p) => p.name.toUpperCase() === q);
  if (exact) return exact;
  const [b, qt] = q.split("/");
  if (!b) return null;
  const quoteName = qt || "USDC";
  const matches = spot.pairs.filter((p) => {
    const base = spot.tokens.get(p.tokens[0])?.name.toUpperCase();
    const quote = spot.tokens.get(p.tokens[1])?.name.toUpperCase();
    return base === b && quote === quoteName;
  });
  // Token names can repeat across non-canonical deployments; the most traded pair wins.
  matches.sort((x, y) => (num(spot.ctxByCoin.get(y.name)?.dayNtlVlm) ?? 0) - (num(spot.ctxByCoin.get(x.name)?.dayNtlVlm) ?? 0));
  return matches[0] ?? null;
}

/** Close names for a "did you mean" hint. */
export function suggestNames(query: string, names: string[]): string[] {
  const q = query.toUpperCase();
  const scored = names
    .map((n) => {
      const u = n.toUpperCase();
      const d = editDistance(q, u);
      const bonus = u.startsWith(q) || q.startsWith(u) ? -1 : u.includes(q) ? -0.5 : 0;
      return { n, s: d + bonus };
    })
    .filter((x) => x.s <= Math.max(1, Math.floor(q.length / 3)) || x.n.toUpperCase().startsWith(q))
    .sort((a, b) => a.s - b.s || a.n.localeCompare(b.n));
  return [...new Set(scored.map((x) => x.n))].slice(0, 5);
}

const tokenName = (spot: SpotData | null, index: number) => (index === USDC_TOKEN ? "USDC" : (spot?.tokens.get(index)?.name ?? `token #${index}`));

function perpMarket(m: PerpMarket, dex: string, collateral: number, spot: SpotData | null): ResolvedMarket {
  return {
    kind: "perp",
    coin: m.meta.name,
    label: m.meta.name,
    dex,
    quote: tokenName(spot, collateral),
    quoteUsd: collateral === USDC_TOKEN ? 1 : (spot?.usdPrice.get(collateral) ?? null),
    markPx: num(m.ctx.markPx),
    szDecimals: m.meta.szDecimals,
    delisted: m.meta.isDelisted === true,
  };
}

/**
 * Finds one market by the names traders use. A bare name is a main-dex perp first, then a spot pair against USDC;
 * "dex:COIN" is a builder-dex perp; "BASE/QUOTE" and "@index" are spot. Unknown names throw not_found with close
 * matches, so a typo never reaches the order book endpoint (which answers HTTP 500 for unknown coins).
 */
export async function resolveMarket(ctx: SkillContext, raw: string): Promise<ResolvedMarket> {
  const colon = raw.indexOf(":");
  if (colon > 0) {
    const dex = raw.slice(0, colon).toLowerCase();
    const dexes = await loadPerpDexNames(ctx);
    if (!dexes.includes(dex)) throw new SkillError("not_found", `There is no perp dex named "${dex}". Known builder dexes: ${dexes.join(", ") || "none"}.`);
    const pd = await loadPerpDex(ctx, dex);
    const want = `${dex}:${raw.slice(colon + 1)}`.toUpperCase();
    const m = pd.markets.find((x) => x.meta.name.toUpperCase() === want);
    if (!m) {
      const s = suggestNames(want, pd.markets.map((x) => x.meta.name));
      throw new SkillError("not_found", `No market "${raw}" on the ${dex} dex.${s.length ? ` Did you mean: ${s.join(", ")}?` : ""}`);
    }
    const spot = pd.collateralToken === USDC_TOKEN ? null : await loadSpot(ctx).catch(() => null);
    return perpMarket(m, dex, pd.collateralToken, spot);
  }

  const looksSpot = raw.startsWith("@") || raw.includes("/");
  let perps: PerpMarket[] = [];
  if (!looksSpot) {
    perps = await loadPerps(ctx);
    const m = perps.find((x) => x.meta.name === raw) ?? perps.find((x) => x.meta.name.toUpperCase() === raw.toUpperCase());
    if (m) return perpMarket(m, "main", USDC_TOKEN, null);
  }
  const spot = await loadSpot(ctx);
  const pair = findSpotPair(spot, raw);
  if (pair) {
    return {
      kind: "spot",
      coin: pair.name,
      label: pairLabel(spot, pair),
      dex: null,
      quote: tokenName(spot, pair.tokens[1]),
      quoteUsd: spot.usdPrice.get(pair.tokens[1]) ?? null,
      markPx: num(spot.ctxByCoin.get(pair.name)?.markPx),
      szDecimals: spot.tokens.get(pair.tokens[0])?.szDecimals ?? null,
      delisted: false,
    };
  }
  const base = raw.split("/")[0] ?? raw;
  const names = [
    ...perps.filter((p) => !p.meta.isDelisted).map((p) => p.meta.name),
    ...spot.pairs.filter((p) => p.tokens[1] === USDC_TOKEN).map((p) => pairLabel(spot, p)),
  ];
  const s = suggestNames(looksSpot && raw.includes("/") ? raw : base, names);
  throw new SkillError("not_found", `No Hyperliquid market matches "${raw}".${s.length ? ` Did you mean: ${s.join(", ")}?` : ""}`);
}

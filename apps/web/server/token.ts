import { decodeFunctionResult, encodeFunctionData, getAddress, parseAbi, type Address } from "viem";
import { formatDecimal, parseDecimalLenient, type TokenPriceFeed, type TokenRailSpec } from "@kolyagent/pay";
import type { EvmClient } from "@kolyagent/pay/server";
import { HOLDER_TIERS, type HolderTier } from "../lib/token.ts";

// $KOLY as the server sees it: balances, the holder tier and discount they reach, and the buyback ledger read from
// the Elysium explorer. Every read is cached briefly; a failed read means "no discount" or "ledger unavailable",
// never a failed paid call.

const BALANCE_OF = parseAbi(["function balanceOf(address owner) view returns (uint256)"]);
const BALANCE_TTL_MS = 30_000;
const LEDGER_TTL_MS = 5 * 60_000;
const USD_DECIMALS = 18;

export interface Holding {
  address: Address;
  /** Base units. */
  balance: string;
  /** Whole tokens, as a decimal string. */
  amount: string;
  /** Dollar value at the live price; null when no price could be read. */
  usd: string | null;
  tier: HolderTier | null;
  discountBps: number;
  /** The next tier up and the dollars of $KOLY still needed to reach it. */
  next: { tier: HolderTier; usdToGo: string } | null;
}

export interface BuybackTransfer {
  hash: string;
  from: string;
  /** Whole tokens. */
  amount: string;
  /** Unix seconds. */
  at: number;
}

export interface BuybackLedger {
  wallet: Address;
  /** Whole tokens received by the buyback wallet, in total. */
  total: string;
  count: number;
  /** Latest first, at most 50. */
  transfers: BuybackTransfer[];
}

export interface TokenServiceOptions {
  spec: TokenRailSpec;
  client: Pick<EvmClient, "call">;
  price: TokenPriceFeed;
  /** Etherscan-style API of the chain's explorer, e.g. https://elysium.kinetiq.xyz/explorer/api. */
  explorerApi: string;
  buybackWallet: Address | null;
  tiers?: readonly HolderTier[];
  fetch?: typeof fetch;
  now?: () => number;
}

/** The highest tier whose threshold `usd` reaches, and the next one up. Exported for tests. */
export function tierFor(usd: string | null, tiers: readonly HolderTier[] = HOLDER_TIERS): { tier: HolderTier | null; next: Holding["next"] } {
  const sorted = [...tiers].sort((a, b) => Number(parseDecimalLenient(a.minUsd, USD_DECIMALS) - parseDecimalLenient(b.minUsd, USD_DECIMALS)));
  if (usd === null) return { tier: null, next: null };
  const held = parseDecimalLenient(usd, USD_DECIMALS);
  let tier: HolderTier | null = null;
  for (const t of sorted) if (held >= parseDecimalLenient(t.minUsd, USD_DECIMALS)) tier = t;
  const up = sorted.find((t) => parseDecimalLenient(t.minUsd, USD_DECIMALS) > held);
  return { tier, next: up ? { tier: up, usdToGo: formatDecimal(parseDecimalLenient(up.minUsd, USD_DECIMALS) - held, USD_DECIMALS) } : null };
}

/** Dollar value of `units` base units at `priceUsd` per whole token, kept to 18 decimals. */
export function valueUsd(units: bigint, decimals: number, priceUsd: string): string {
  const price = parseDecimalLenient(priceUsd, USD_DECIMALS);
  return formatDecimal((units * price) / 10n ** BigInt(decimals), USD_DECIMALS);
}

export class TokenService {
  readonly spec: TokenRailSpec;
  private readonly opts: TokenServiceOptions;
  private readonly balances = new Map<string, { at: number; value: bigint }>();
  private ledger: { at: number; value: BuybackLedger } | null = null;
  private ledgerInflight: Promise<BuybackLedger> | null = null;

  constructor(options: TokenServiceOptions) {
    this.opts = options;
    this.spec = options.spec;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  get buybackWallet(): Address | null {
    return this.opts.buybackWallet;
  }

  priceUsd(): Promise<string> {
    return this.opts.price.tokenUsd();
  }

  /** The balance of `owner`, cached for 30 s. `fresh` reads the chain every time; votes use it. */
  async balanceOf(owner: Address, fresh = false): Promise<bigint> {
    const key = owner.toLowerCase();
    const hit = this.balances.get(key);
    if (!fresh && hit && this.now() - hit.at < BALANCE_TTL_MS) return hit.value;
    const r = await this.opts.client.call({ to: this.spec.token, data: encodeFunctionData({ abi: BALANCE_OF, functionName: "balanceOf", args: [getAddress(owner)] }) });
    const value = decodeFunctionResult({ abi: BALANCE_OF, functionName: "balanceOf", data: r.data ?? "0x" });
    if (this.balances.size > 10_000) this.balances.clear();
    this.balances.set(key, { at: this.now(), value });
    return value;
  }

  async holding(owner: Address): Promise<Holding> {
    const address = getAddress(owner);
    const [balance, price] = await Promise.all([this.balanceOf(address), this.priceUsd().catch(() => null)]);
    const usd = price ? valueUsd(balance, this.spec.decimals, price) : null;
    const { tier, next } = tierFor(usd, this.opts.tiers ?? HOLDER_TIERS);
    return { address, balance: balance.toString(), amount: formatDecimal(balance, this.spec.decimals), usd, tier, discountBps: tier?.discountBps ?? 0, next };
  }

  /** The discount `owner` gets on a paid call, in basis points. */
  async discountBps(owner: Address): Promise<number> {
    return (await this.holding(owner)).discountBps;
  }

  /** Every $KOLY transfer into the buyback wallet, from the explorer. Null when no wallet is set. */
  async buybacks(): Promise<BuybackLedger | null> {
    const wallet = this.opts.buybackWallet;
    if (!wallet) return null;
    if (this.ledger && this.now() - this.ledger.at < LEDGER_TTL_MS) return this.ledger.value;
    this.ledgerInflight ??= this.loadLedger(wallet).finally(() => {
      this.ledgerInflight = null;
    });
    const value = await this.ledgerInflight;
    this.ledger = { at: this.now(), value };
    return value;
  }

  private async loadLedger(wallet: Address): Promise<BuybackLedger> {
    const url = new URL(this.opts.explorerApi);
    url.search = new URLSearchParams({ module: "account", action: "tokentx", contractaddress: this.spec.token, address: wallet, sort: "desc", page: "1", offset: "1000" }).toString();
    const res = await (this.opts.fetch ?? fetch)(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`explorer answered HTTP ${res.status}`);
    const body = (await res.json()) as { status?: string; message?: string; result?: unknown };
    // "No transactions found" is an empty ledger, not an error.
    const rows = Array.isArray(body.result) ? body.result : [];
    if (!Array.isArray(body.result) && !/no (token )?transfers|no transactions/i.test(String(body.message ?? ""))) throw new Error("explorer returned no list");
    return buybackLedgerFrom(rows, wallet, this.spec.token, this.spec.decimals);
  }
}

/** Builds the ledger from explorer rows: only $KOLY transfers into the wallet count. Exported for tests. */
export function buybackLedgerFrom(rows: unknown[], wallet: Address, token: Address, decimals: number): BuybackLedger {
  const w = wallet.toLowerCase();
  const t = token.toLowerCase();
  const seen = new Set<string>();
  const transfers: (BuybackTransfer & { units: bigint })[] = [];
  for (const raw of rows) {
    const r = raw as { hash?: unknown; from?: unknown; to?: unknown; value?: unknown; contractAddress?: unknown; timeStamp?: unknown; logIndex?: unknown };
    if (String(r.to ?? "").toLowerCase() !== w || String(r.contractAddress ?? "").toLowerCase() !== t) continue;
    if (typeof r.value !== "string" || !/^\d{1,78}$/.test(r.value) || typeof r.hash !== "string") continue;
    const key = `${r.hash}:${String(r.logIndex ?? "")}:${r.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const units = BigInt(r.value);
    transfers.push({ hash: r.hash, from: String(r.from ?? ""), units, amount: formatDecimal(units, decimals), at: Number(r.timeStamp) || 0 });
  }
  transfers.sort((a, b) => b.at - a.at);
  const total = transfers.reduce((s, x) => s + x.units, 0n);
  return { wallet: getAddress(wallet), total: formatDecimal(total, decimals), count: transfers.length, transfers: transfers.slice(0, 50).map(({ units: _units, ...rest }) => rest) };
}

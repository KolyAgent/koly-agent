import { MAINNET_RAILS } from "@kolyagent/pay";
import { createPublicClient, fallback, http, type PublicClient } from "viem";
import { NetError, type Net } from "./net.ts";

// Read access to the chains the agents look at: Elysium and HyperEVM over JSON-RPC, HyperCore through
// Hyperliquid's info API.

export type EvmChainId = "elysium" | "hyperevm";

export interface Chains {
  evm(chain: EvmChainId): PublicClient;
  /** POST to Hyperliquid's /info. */
  hlInfo<T = unknown>(body: Record<string, unknown>): Promise<T>;
  explorerAddress(chain: EvmChainId, address: string): string;
  explorerTx(chain: EvmChainId, hash: string): string;
}

export interface ChainsOptions {
  net: Net;
  elysiumRpc?: string[];
  hyperevmRpc?: string[];
  hlApiUrl?: string;
  /** How long market-wide Hyperliquid answers are reused. Default 5 s. */
  cacheMs?: number;
  /** Base wait before the single retry after an HTTP 429. Default 600 ms. */
  retryDelayMs?: number;
}

export function createChains(opts: ChainsOptions): Chains {
  const transports = (urls: readonly string[]) => fallback(urls.map((u) => http(u, { timeout: 10_000, retryCount: 1 })));
  const clients: Record<EvmChainId, PublicClient> = {
    elysium: createPublicClient({ chain: MAINNET_RAILS.elysium.chain, transport: transports(opts.elysiumRpc ?? MAINNET_RAILS.elysium.chain.rpcUrls.default.http) }) as PublicClient,
    hyperevm: createPublicClient({ chain: MAINNET_RAILS.hyperevm.chain, transport: transports(opts.hyperevmRpc ?? MAINNET_RAILS.hyperevm.chain.rpcUrls.default.http) }) as PublicClient,
  };
  const hl = opts.hlApiUrl ?? MAINNET_RAILS.hypercore.apiUrl;
  // Market-wide answers are the same for every caller and some are large (spotMetaAndAssetCtxs ~370 KB): keep them
  // a few seconds. Account answers are never cached.
  const SHARED = new Set(["meta", "spotMeta", "metaAndAssetCtxs", "spotMetaAndAssetCtxs", "perpDexs", "allMids", "validatorSummaries"]);
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();
  const hlInfo = (body: Record<string, unknown>): Promise<unknown> => {
    // Hyperliquid rate-limits by IP: one short, jittered retry on HTTP 429 before giving up.
    const once = () => opts.net.json(`${hl}/info`, { method: "POST", body, timeoutMs: 10_000 });
    const call = () =>
      once().catch(async (e: unknown) => {
        if (!(e instanceof NetError) || !/HTTP 429\b/.test(e.message)) throw e;
        await new Promise((r) => setTimeout(r, (opts.retryDelayMs ?? 600) * (1 + Math.random())));
        return once();
      });
    if (!SHARED.has(String(body.type))) return call();
    const key = JSON.stringify(body);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < (opts.cacheMs ?? 5_000)) return hit.value;
    const value = call();
    cache.set(key, { at: Date.now(), value });
    value.catch(() => cache.delete(key));
    return value;
  };
  const explorer = (c: EvmChainId) => (c === "elysium" ? MAINNET_RAILS.elysium : MAINNET_RAILS.hyperevm).chain.blockExplorers!.default.url;
  return {
    evm: (c) => clients[c],
    hlInfo: <T>(body: Record<string, unknown>) => hlInfo(body) as Promise<T>,
    explorerAddress: (c, a) => `${explorer(c)}/address/${a}`,
    explorerTx: (c, h) => `${explorer(c)}/tx/${h}`,
  };
}

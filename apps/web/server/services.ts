import { join } from "node:path";
import { createPublicClient, fallback, http } from "viem";
import { MAINNET_RAILS, TESTNET_RAILS, montraTokenPriceFeed, tokenRail } from "@kolyagent/pay";
import { HypeFacilitator, JsonlStore, hyperliquidApi, hyperliquidPriceFeed, type EvmClient, type FacilitatorRails } from "@kolyagent/pay/server";
import { KOLY_TOKEN } from "../lib/token.ts";
import { AGENTS, createChains, createNet } from "@kolyagent/skills";
import { loadConfig, type ServerConfig } from "./config.ts";
import { GovernanceStore } from "./governance.ts";
import type { App } from "./handlers.ts";
import { FailureLimiter, ResultCache, TrialLimiter } from "./limits.ts";
import { liveRefundSenders, Refunder } from "./refunds.ts";
import { TokenService } from "./token.ts";

// Builds the running server from its configuration. One instance per process.

export function buildApp(config: ServerConfig = loadConfig()): App {
  const specs = config.network === "mainnet" ? MAINNET_RAILS : TESTNET_RAILS;
  const net = createNet();
  // Skills always read mainnet data. Only the payment rails follow KOLY_NETWORK.
  const chains = createChains({ net, elysiumRpc: config.elysiumRpc, hyperevmRpc: config.hyperevmRpc });
  const payClient = (spec: typeof specs.elysium | typeof specs.hyperevm, rpc: string[] | undefined): EvmClient =>
    config.network === "mainnet"
      ? (chains.evm(spec.id) as unknown as EvmClient)
      : (createPublicClient({ chain: spec.chain, transport: fallback((rpc ?? spec.chain.rpcUrls.default.http).map((u) => http(u, { timeout: 10_000, retryCount: 1 }))) }) as unknown as EvmClient);
  // "@107" is the HYPE spot book on mainnet only; on testnet the perp mid is the reliable price.
  const priceFeed = hyperliquidPriceFeed({ apiUrl: specs.hypercore.apiUrl, ...(config.network === "testnet" ? { keys: ["HYPE"] } : {}) });
  const coreApi = hyperliquidApi(specs.hypercore.apiUrl);

  // $KOLY: a rail on Elysium, the holder discount on every rail, the buyback ledger and votes. Off without a token.
  const elysiumClient = payClient(specs.elysium, config.network === "mainnet" ? config.elysiumRpc : undefined);
  const kolySpec = config.token ? tokenRail(specs.elysium.chain, config.token, { symbol: KOLY_TOKEN.symbol, decimals: KOLY_TOKEN.decimals }) : null;
  const kolyPrice = kolySpec ? montraTokenPriceFeed({ token: kolySpec.token, hype: priceFeed }) : null;
  const token = kolySpec && kolyPrice
    ? new TokenService({
        spec: kolySpec,
        client: elysiumClient,
        price: kolyPrice,
        explorerApi: `${specs.elysium.chain.blockExplorers?.default.url ?? "https://elysium.kinetiq.xyz/explorer"}/api`,
        buybackWallet: config.buybackWallet,
      })
    : null;

  // Opened even when paid calls are off, so the owner's summary can still read past payments.
  const payments = new JsonlStore(join(config.dataDir, "payments.jsonl"));
  let facilitator: HypeFacilitator | null = null;
  if (config.payTo) {
    const rails: FacilitatorRails = {};
    if (config.rails.includes("elysium")) rails.elysium = { spec: specs.elysium, client: elysiumClient };
    if (config.rails.includes("hyperevm")) rails.hyperevm = { spec: specs.hyperevm, client: payClient(specs.hyperevm, config.network === "mainnet" ? config.hyperevmRpc : undefined) };
    if (config.rails.includes("hypercore")) rails.hypercore = { spec: specs.hypercore, api: coreApi };
    if (token && kolyPrice) rails.koly = { spec: token.spec, client: elysiumClient, price: kolyPrice };
    facilitator = new HypeFacilitator({
      rails,
      quoteKey: config.quoteKey,
      store: payments,
      priceFeed,
      quoteTtlSeconds: 120,
      ...(token ? { discount: (holder) => token.discountBps(holder) } : {}),
    });
  }

  const refunder = new Refunder(
    config.refundKey
      ? liveRefundSenders({
          key: config.refundKey,
          evm: config.network === "mainnet" ? { elysium: { spec: specs.elysium, rpc: config.elysiumRpc }, hyperevm: { spec: specs.hyperevm, rpc: config.hyperevmRpc } } : { elysium: { spec: specs.elysium }, hyperevm: { spec: specs.hyperevm } },
          core: { spec: specs.hypercore, api: coreApi },
          ...(kolySpec ? { token: { spec: kolySpec, ...(config.network === "mainnet" && config.elysiumRpc ? { rpc: config.elysiumRpc } : {}) } } : {}),
        })
      : {},
    join(config.dataDir, "refunds.jsonl"),
  );

  return {
    config,
    agents: AGENTS,
    facilitator,
    priceFeed,
    deps: { net, chains, keys: config.keys },
    refunder,
    trial: new TrialLimiter(config.trialPerDay),
    results: new ResultCache(),
    inFlight: new Map(),
    payments,
    ownerGuard: new FailureLimiter(10, 15 * 60_000),
    token,
    governance: new GovernanceStore(join(config.dataDir, "votes.jsonl")),
  };
}

let app: App | null = null;

/** The process-wide app, built on first use. */
export function getApp(): App {
  if (!app) {
    app = buildApp();
    if (app.config.quoteKeyIsEphemeral && app.facilitator) console.warn("[koly] KOLY_QUOTE_KEY is not set: using a random key, quotes will not survive a restart.");
    if (!app.facilitator) console.warn("[koly] KOLY_PAY_TO is not set: paid calls are disabled, the free trial works.");
    if (app.facilitator && !app.config.refundKey) console.warn("[koly] KOLY_REFUND_KEY is not set: refunds after a failed skill are queued in refunds.jsonl.");
  }
  return app;
}

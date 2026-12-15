import { defineChain, type Chain } from "viem";

// Facts checked on 2026-12-14 against the chains themselves (eth_chainId, Hyperliquid spotMeta) and Elysium's docs.

export const elysium: Chain = defineChain({
  id: 99901,
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: { default: { name: "Elysium Explorer", url: "https://elysium.kinetiq.xyz/explorer" } },
});

export const elysiumTestnet: Chain = defineChain({
  id: 99801,
  name: "Elysium Testnet",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet-rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: { default: { name: "Elysium Testnet Explorer", url: "https://elysium.kinetiq.xyz/testnet-explorer" } },
  testnet: true,
});

export const hyperEvm: Chain = defineChain({
  id: 999,
  name: "HyperEVM",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.hyperliquid.xyz/evm"] } },
  blockExplorers: { default: { name: "HyperEVMScan", url: "https://hyperevmscan.io" } },
});

export const hyperEvmTestnet: Chain = defineChain({
  id: 998,
  name: "HyperEVM Testnet",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.hyperliquid-testnet.xyz/evm"] } },
  blockExplorers: { default: { name: "HyperEVMScan Testnet", url: "https://testnet.hyperevmscan.io" } },
  testnet: true,
});

/** The three HYPE rails. */
export type HypeRailId = "elysium" | "hyperevm" | "hypercore";
/** Every rail: the HYPE rails plus "koly", the $KOLY token on Elysium. */
export type RailId = HypeRailId | "koly";

export interface EvmRailSpec {
  id: "elysium" | "hyperevm";
  method: "native-tx";
  label: string;
  network: `eip155:${number}`;
  chain: Chain;
  decimals: 18;
}

export interface HyperCoreRailSpec {
  id: "hypercore";
  method: "hypercore-spot-send";
  label: string;
  network: "hypercore:mainnet" | "hypercore:testnet";
  apiUrl: string;
  hyperliquidChain: "Mainnet" | "Testnet";
  /** Token string as spotSend expects it: name:tokenId. */
  token: string;
  /** HyperCore token index, as balances report it. */
  tokenIndex: number;
  decimals: 8;
}

/** An ERC-20 token paid with a plain transfer(payTo, amount) on an EVM chain. Used for $KOLY on Elysium. */
export interface TokenRailSpec {
  id: "koly";
  method: "erc20-tx";
  label: string;
  network: `eip155:${number}`;
  chain: Chain;
  /** The token contract. */
  token: `0x${string}`;
  symbol: string;
  decimals: number;
}

export type RailSpec = EvmRailSpec | HyperCoreRailSpec | TokenRailSpec;

/** The $KOLY rail for a token on a chain (Elysium mainnet or testnet). */
export function tokenRail(chain: Chain, token: `0x${string}`, opts: { symbol?: string; decimals?: number } = {}): TokenRailSpec {
  const symbol = opts.symbol ?? "KOLY";
  return { id: "koly", method: "erc20-tx", label: `${symbol} on ${chain.name}`, network: `eip155:${chain.id}`, chain, token, symbol, decimals: opts.decimals ?? 18 };
}

export const NATIVE_ASSET = "0x0000000000000000000000000000000000000000";

export const MAINNET_RAILS = {
  elysium: { id: "elysium", method: "native-tx", label: "HYPE on Elysium", network: "eip155:99901", chain: elysium, decimals: 18 },
  hyperevm: { id: "hyperevm", method: "native-tx", label: "HYPE on HyperEVM", network: "eip155:999", chain: hyperEvm, decimals: 18 },
  hypercore: {
    id: "hypercore",
    method: "hypercore-spot-send",
    label: "HYPE on HyperCore",
    network: "hypercore:mainnet",
    apiUrl: "https://api.hyperliquid.xyz",
    hyperliquidChain: "Mainnet",
    token: "HYPE:0x0d01dc56dcaaca66ad901c959b4011ec",
    tokenIndex: 150,
    decimals: 8,
  },
} as const satisfies Record<HypeRailId, RailSpec>;

export const TESTNET_RAILS = {
  elysium: { id: "elysium", method: "native-tx", label: "HYPE on Elysium Testnet", network: "eip155:99801", chain: elysiumTestnet, decimals: 18 },
  hyperevm: { id: "hyperevm", method: "native-tx", label: "HYPE on HyperEVM Testnet", network: "eip155:998", chain: hyperEvmTestnet, decimals: 18 },
  hypercore: {
    id: "hypercore",
    method: "hypercore-spot-send",
    label: "HYPE on HyperCore Testnet",
    network: "hypercore:testnet",
    apiUrl: "https://api.hyperliquid-testnet.xyz",
    hyperliquidChain: "Testnet",
    token: "HYPE:0x7317beb7cceed72ef0b346074cc8e7ab",
    tokenIndex: 1105,
    decimals: 8,
  },
} as const satisfies Record<HypeRailId, RailSpec>;

export function explorerTxUrl(spec: RailSpec, tx: string): string | null {
  if (!tx) return null;
  if (spec.method !== "hypercore-spot-send") return `${spec.chain.blockExplorers?.default.url}/tx/${tx}`;
  return spec.hyperliquidChain === "Mainnet" ? `https://app.hyperliquid.xyz/explorer/tx/${tx}` : `https://app.hyperliquid-testnet.xyz/explorer/tx/${tx}`;
}

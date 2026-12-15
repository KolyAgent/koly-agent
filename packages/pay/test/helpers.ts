import { encodeAbiParameters, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { EvmClient } from "../src/evm.ts";
import type { HyperCoreApi } from "../src/hypercore.ts";
import type { PayerClient } from "../src/buyer.ts";

export const BUYER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
export const SELLER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as const;
export const buyer = privateKeyToAccount(BUYER_KEY);
export const seller = privateKeyToAccount(SELLER_KEY);
export const QUOTE_KEY = "11".repeat(32);

export interface FakeChain {
  chainId: number;
  nonce: number;
  balance: bigint;
  baseFee: bigint;
  callReverts: boolean;
  sendError: string | null;
  receiptStatus: "success" | "reverted" | "timeout";
  sent: string[];
  /** What balanceOf answers for any owner. */
  tokenBalance: bigint;
  /** Mined transactions by hash, for hash proofs: what getTransaction returns. */
  mined: Record<string, { from: string; to: string | null; value: bigint; input: Hex; chainId?: number }>;
  /** Logs of every receipt. */
  receiptLogs: { address: string; topics: Hex[]; data: Hex }[];
}

const BALANCE_OF = "0x70a08231";

export function fakeChain(over: Partial<FakeChain> = {}): FakeChain {
  return {
    chainId: 99901,
    nonce: 3,
    balance: 10n ** 18n,
    baseFee: 500_000_000n,
    callReverts: false,
    sendError: null,
    receiptStatus: "success",
    sent: [],
    tokenBalance: 10n ** 24n,
    mined: {},
    receiptLogs: [],
    ...over,
  };
}

/** An EvmClient and PayerClient over in-memory chain state. */
export function fakeEvmClient(state: FakeChain): EvmClient & PayerClient {
  const client = {
    getChainId: async () => state.chainId,
    getTransactionCount: async () => state.nonce,
    getBalance: async () => state.balance,
    getBlock: async () => ({ baseFeePerGas: state.baseFee, timestamp: 1_797_000_000n }),
    estimateFeesPerGas: async () => ({ maxFeePerGas: state.baseFee * 2n, maxPriorityFeePerGas: 0n }),
    estimateGas: async () => 21_000n,
    call: async ({ data }: { data?: Hex }) => {
      if (data?.startsWith(BALANCE_OF)) return { data: encodeAbiParameters([{ type: "uint256" }], [state.tokenBalance]) };
      if (state.callReverts) throw new Error("execution reverted");
      return { data: undefined };
    },
    getTransaction: async ({ hash }: { hash: string }) => {
      const tx = state.mined[hash.toLowerCase()];
      if (!tx) throw new Error("not found");
      return tx;
    },
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: string }) => {
      if (state.sendError) throw new Error(state.sendError);
      state.sent.push(serializedTransaction);
      return "0x" as const;
    },
    waitForTransactionReceipt: async () => {
      if (state.receiptStatus === "timeout") throw new Error("timed out");
      return { status: state.receiptStatus, blockNumber: 1n, logs: state.receiptLogs };
    },
  };
  return client as unknown as EvmClient & PayerClient;
}

export interface FakeCore {
  balances: Record<string, { total: string; hold: string }>;
  exchangeAnswer: unknown;
  exchangeThrows: boolean;
  exchanged: Record<string, unknown>[];
  ledger: unknown[];
}

export function fakeCore(over: Partial<FakeCore> = {}): FakeCore {
  return { balances: {}, exchangeAnswer: { status: "ok", response: { type: "default" } }, exchangeThrows: false, exchanged: [], ledger: [], ...over };
}

export function fakeCoreApi(state: FakeCore, tokenIndex = 150): HyperCoreApi {
  return {
    info: async (body) => {
      if (body.type === "spotClearinghouseState") {
        const b = state.balances[String(body.user).toLowerCase()];
        return { balances: b ? [{ coin: "HYPE", token: tokenIndex, total: b.total, hold: b.hold }] : [] };
      }
      if (body.type === "userNonFundingLedgerUpdates") return state.ledger;
      throw new Error(`unexpected info ${String(body.type)}`);
    },
    exchange: async (body) => {
      if (state.exchangeThrows) throw new Error("socket hang up");
      state.exchanged.push(body);
      return state.exchangeAnswer;
    },
  };
}

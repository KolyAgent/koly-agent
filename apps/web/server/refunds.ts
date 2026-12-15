import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createWalletClient, encodeFunctionData, fallback, http, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { formatDecimal, spotSendTypedData, type EvmRailSpec, type HyperCoreRailSpec, type RailId, type TokenRailSpec } from "@kolyagent/pay";
import type { HyperCoreApi } from "@kolyagent/pay/server";

// When a skill fails after its payment settled, the same amount goes back to the payer on the same rail. Each
// payment is refunded at most once; a refund that cannot be sent right now is queued for the operator. A $KOLY
// payment is refunded in $KOLY.

export interface RefundRequest {
  rail: RailId;
  network: string;
  payer: Address;
  /** Base units, as paid. */
  amount: string;
  /** The payment's transaction (or HyperCore ledger hash); also the refund's idempotency key. */
  paymentTx: string;
  quoteId: string;
  skill: string;
  reason: string;
}

export interface RefundResult {
  status: "sent" | "queued";
  transaction?: string;
}

export interface RefundSenders {
  evm?(rail: "elysium" | "hyperevm", to: Address, value: bigint): Promise<Hex>;
  core?(to: Address, amount: bigint): Promise<string>;
  /** $KOLY: transfer(to, amount) on the token, from payTo. */
  token?(to: Address, amount: bigint): Promise<Hex>;
}

export interface RefundLine extends RefundRequest {
  at: number;
  status: "sent" | "queued";
  transaction?: string;
  error?: string;
}

export class Refunder {
  private readonly file: string | null;
  private readonly senders: RefundSenders;
  private readonly done = new Map<string, RefundLine>();
  private readonly inFlight = new Set<string>();

  constructor(senders: RefundSenders, file: string | null) {
    this.senders = senders;
    this.file = file;
    if (file) {
      mkdirSync(dirname(file), { recursive: true });
      if (existsSync(file))
        for (const l of readFileSync(file, "utf8").split("\n")) {
          if (!l.trim()) continue;
          try {
            const r = JSON.parse(l) as RefundLine;
            this.done.set(this.key(r), r);
          } catch {
            /* torn last line */
          }
        }
    }
  }

  private key(r: Pick<RefundRequest, "network" | "paymentTx" | "quoteId">): string {
    return `${r.network}:${(r.paymentTx || r.quoteId).toLowerCase()}`;
  }

  private write(line: RefundLine): void {
    this.done.set(this.key(line), line);
    if (this.file) appendFileSync(this.file, `${JSON.stringify(line)}\n`);
  }

  /** The latest line of every refund, sent or queued. */
  all(): RefundLine[] {
    return [...this.done.values()];
  }

  /** Every refund still waiting for the operator. */
  queued(): RefundLine[] {
    return [...this.done.values()].filter((l) => l.status === "queued");
  }

  async refund(r: RefundRequest): Promise<RefundResult> {
    const k = this.key(r);
    const prior = this.done.get(k);
    if (prior?.status === "sent") return { status: "sent", transaction: prior.transaction };
    if (this.inFlight.has(k)) return { status: "queued" };
    this.inFlight.add(k);
    try {
      const amount = BigInt(r.amount);
      let tx: string | undefined;
      try {
        if (r.rail === "hypercore") {
          if (!this.senders.core) throw new Error("no HyperCore refund signer configured");
          tx = await this.senders.core(r.payer, amount);
        } else if (r.rail === "koly") {
          if (!this.senders.token) throw new Error("no token refund signer configured");
          tx = await this.senders.token(r.payer, amount);
        } else {
          if (!this.senders.evm) throw new Error("no EVM refund signer configured");
          tx = await this.senders.evm(r.rail, r.payer, amount);
        }
      } catch (e) {
        this.write({ ...r, at: Date.now(), status: "queued", error: (e as Error).message?.slice(0, 200) });
        return { status: "queued" };
      }
      this.write({ ...r, at: Date.now(), status: "sent", transaction: tx });
      return { status: "sent", ...(tx ? { transaction: tx } : {}) };
    } finally {
      this.inFlight.delete(k);
    }
  }
}

const TRANSFER = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);

/** Real senders: HYPE (or $KOLY) transfers signed with the payTo key. */
export function liveRefundSenders(opts: {
  key: Hex;
  evm: Partial<Record<"elysium" | "hyperevm", { spec: EvmRailSpec; rpc?: string[] }>>;
  core?: { spec: HyperCoreRailSpec; api: HyperCoreApi };
  token?: { spec: TokenRailSpec; rpc?: string[] };
}): RefundSenders {
  const account = privateKeyToAccount(opts.key);
  const senders: RefundSenders = {};
  senders.evm = async (rail, to, value) => {
    const cfg = opts.evm[rail];
    if (!cfg) throw new Error(`rail ${rail} not configured`);
    const urls = cfg.rpc ?? cfg.spec.chain.rpcUrls.default.http;
    const wallet = createWalletClient({ account, chain: cfg.spec.chain, transport: fallback(urls.map((u) => http(u, { timeout: 15_000 }))) });
    return wallet.sendTransaction({ to, value, chain: cfg.spec.chain });
  };
  if (opts.token) {
    const { spec, rpc } = opts.token;
    senders.token = async (to, amount) => {
      const wallet = createWalletClient({ account, chain: spec.chain, transport: fallback((rpc ?? spec.chain.rpcUrls.default.http).map((u) => http(u, { timeout: 15_000 }))) });
      return wallet.sendTransaction({ to: spec.token, data: encodeFunctionData({ abi: TRANSFER, functionName: "transfer", args: [to, amount] }), chain: spec.chain });
    };
  }
  if (opts.core) {
    const { spec, api } = opts.core;
    senders.core = async (to, amount) => {
      const action = {
        type: "spotSend" as const,
        signatureChainId: "0x66eee" as const,
        hyperliquidChain: spec.hyperliquidChain,
        destination: to.toLowerCase(),
        token: spec.token,
        amount: formatDecimal(amount, spec.decimals),
        time: Date.now(),
      };
      const sig = await account.signTypedData(spotSendTypedData(action));
      let v = parseInt(sig.slice(130, 132), 16);
      if (v < 27) v += 27;
      const signature = { r: `0x${sig.slice(2, 66)}` as Hex, s: `0x${sig.slice(66, 130)}` as Hex, v };
      const answer = (await api.exchange({ action, nonce: action.time, signature, vaultAddress: null, expiresAfter: null })) as { status?: string; response?: unknown };
      if (answer?.status !== "ok") throw new Error(`Hyperliquid refused the refund: ${typeof answer?.response === "string" ? answer.response : "rejected"}`);
      return "";
    };
  }
  return senders;
}

"use client";

import { createWalletClient, custom, numberToHex, type Address, type EIP1193Provider, type Hex } from "viem";
import {
  decodeHeader,
  encodeHeader,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  MAINNET_RAILS,
  TESTNET_RAILS,
  pickRequirement,
  sendNativeTxPayment,
  signSpotSendPayment,
  type PaymentPayload,
  type PaymentRequired,
  type RailId,
  type SettleResult,
} from "@kolyagent/pay";

// Paying a skill from a browser wallet. EVM rails: the wallet sends the transfer itself (HYPE with the quote id as
// calldata, or $KOLY's transfer(payTo, amount) with the quote id after it) and the hash is the proof. HyperCore: the
// wallet signs a spotSend, which the server submits. The first request names the paying address (KOLY-PAYER), so a
// $KOLY holder is quoted with their discount.

/** The wallet connected from the masthead (see lib/wagmi.ts): its EIP-1193 provider and the account that pays. */
export interface ConnectedWallet {
  provider: EIP1193Provider;
  address: Address;
}

export type PayStage = "quote" | "switch-chain" | "confirm-in-wallet" | "settling" | "running" | "done";

export interface PaidResult {
  status: number;
  body: unknown;
  settle: SettleResult | null;
}

export class WalletError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The chain a requirement is for, mainnet or testnet, from its network id (eip155:<chainId>). */
function chainOf(network: string) {
  const spec = [MAINNET_RAILS.elysium, MAINNET_RAILS.hyperevm, TESTNET_RAILS.elysium, TESTNET_RAILS.hyperevm].find((s) => s.network === network);
  if (!spec) throw new WalletError("rail_unavailable", `Unknown network ${network}.`);
  return spec.chain;
}

async function ensureChain(p: EIP1193Provider, chain: ReturnType<typeof chainOf>): Promise<void> {
  const current = Number(await p.request({ method: "eth_chainId" }));
  if (current === chain.id) return;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: numberToHex(chain.id) }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await p.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: numberToHex(chain.id),
          chainName: chain.name,
          nativeCurrency: chain.nativeCurrency,
          rpcUrls: [...chain.rpcUrls.default.http],
          blockExplorerUrls: chain.blockExplorers ? [chain.blockExplorers.default.url] : [],
        },
      ],
    });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Calls a paid skill and pays from the connected wallet on the chosen rail. */
export async function payAndCall(endpoint: string, input: unknown, rail: RailId, connected: ConnectedWallet, onStage: (s: PayStage) => void = () => {}): Promise<PaidResult> {
  const body = JSON.stringify(input);
  const call = (headers: Record<string, string> = {}) => fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

  onStage("quote");
  const first = await call({ "KOLY-PAYER": connected.address });
  if (first.status !== 402) return { status: first.status, body: await first.json().catch(() => null), settle: null };
  const required = (await first.json()) as PaymentRequired;
  const req = pickRequirement(required, [rail]);
  if (!req) throw new WalletError("rail_unavailable", `This server does not accept ${rail} right now.`);

  const { provider, address: account } = connected;
  const wallet = createWalletClient({ account, transport: custom(provider) });
  let payload: PaymentPayload;
  if (rail === "hypercore") {
    // Wallets sign typed data only for their current chain; Hyperliquid accepts any signatureChainId.
    const chainId = Number(await provider.request({ method: "eth_chainId" }));
    onStage("confirm-in-wallet");
    payload = await signSpotSendPayment(req, { address: account, signTypedData: (args) => wallet.signTypedData({ account, ...args }) }, { signatureChainId: chainId });
  } else {
    onStage("switch-chain");
    const chain = chainOf(req.network);
    await ensureChain(provider, chain);
    onStage("confirm-in-wallet");
    payload = await sendNativeTxPayment(req, (tx) => wallet.sendTransaction({ account, chain, to: tx.to, value: tx.value, data: tx.data as Hex }));
  }

  onStage("settling");
  const header = { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(payload) };
  for (let attempt = 0; attempt < 20; attempt++) {
    const r = await call(header);
    const settle = decodeHeader<SettleResult>(r.headers.get(HEADER_PAYMENT_RESPONSE));
    const json = await r.json().catch(() => null);
    if (r.status === 402 && (json as { error?: string } | null)?.error === "settlement_pending") {
      await sleep(Math.min(2_000 + attempt * 1_000, 6_000));
      continue;
    }
    if (r.status === 200 || r.status === 502) onStage("done");
    return { status: r.status, body: json, settle };
  }
  throw new WalletError("pending", "Your payment was sent but is not confirmed yet. Keep this page open and try again in a minute: the same payment will be used, you will not pay twice.");
}

/** Free trial: rules only, no payment. */
export async function tryFree(agent: string, skill: string, input: unknown): Promise<{ status: number; body: unknown }> {
  const r = await fetch(`/api/v1/try/${agent}/${skill}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  return { status: r.status, body: await r.json().catch(() => null) };
}

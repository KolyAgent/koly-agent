import type { LocalAccount, PublicClient } from "viem";
import { formatDecimal } from "./amounts.ts";
import { spotSendTypedData } from "./hypercore.ts";
import { MAX_PAYMENT_GAS } from "./evm.ts";
import type { RailId } from "./networks.ts";
import { X402_VERSION, type Hex, type PaymentPayload, type PaymentRequired, type PaymentRequirements, type SpotSendAction } from "./types.ts";

const RAIL_OF: Record<string, RailId> = {
  "eip155:99901": "elysium",
  "eip155:99801": "elysium",
  "eip155:999": "hyperevm",
  "eip155:998": "hyperevm",
  "hypercore:mainnet": "hypercore",
  "hypercore:testnet": "hypercore",
};

export function railOf(req: PaymentRequirements): RailId | null {
  return RAIL_OF[req.network] ?? null;
}

/** The first requirement on a preferred rail, in the order given. */
export function pickRequirement(required: PaymentRequired, prefer: RailId[]): PaymentRequirements | null {
  for (const rail of prefer) {
    const hit = required.accepts.find((a) => railOf(a) === rail);
    if (hit) return hit;
  }
  return null;
}

export type PayerClient = Pick<PublicClient, "getTransactionCount" | "estimateFeesPerGas" | "estimateGas" | "getChainId">;

/**
 * Signs (but does not broadcast) a HYPE transfer that pays `req`. The seller's facilitator broadcasts it after
 * checking it. Needs an account that can sign raw transactions: a local key, not a browser wallet.
 */
export async function signNativeTxPayment(req: PaymentRequirements, account: Pick<LocalAccount, "address" | "signTransaction">, client: PayerClient): Promise<PaymentPayload> {
  if (req.extra.assetTransferMethod !== "native-tx") throw new Error(`Requirement on ${req.network} is not a native HYPE transfer`);
  const chainId = Number(req.network.split(":")[1]);
  const actual = await client.getChainId();
  if (actual !== chainId) throw new Error(`RPC is on chain ${actual}, the requirement is for ${chainId}`);
  const value = BigInt(req.amount);
  const [nonce, fees, estimated] = await Promise.all([
    client.getTransactionCount({ address: account.address, blockTag: "pending" }),
    client.estimateFeesPerGas(),
    client.estimateGas({ account: account.address, to: req.payTo, value }).catch(() => 21_000n),
  ]);
  const gas = estimated > MAX_PAYMENT_GAS ? MAX_PAYMENT_GAS : estimated < 21_000n ? 21_000n : estimated;
  const transaction = await account.signTransaction({
    type: "eip1559",
    chainId,
    to: req.payTo,
    value,
    nonce,
    gas,
    // Twice the suggested cap leaves room for the base fee to rise before the seller broadcasts.
    maxFeePerGas: fees.maxFeePerGas * 2n,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  });
  return { x402Version: X402_VERSION, accepted: req, payload: { transaction } };
}

export interface TypedDataSigner {
  address: `0x${string}`;
  signTypedData(args: ReturnType<typeof spotSendTypedData>): Promise<Hex>;
}

/**
 * Signs a HyperCore spotSend of HYPE that pays `req`. `signatureChainId` is the chain the wallet signs on; browser
 * wallets insist it is their current chain, so pass the wallet's chain id there. Any value is valid for Hyperliquid.
 */
export async function signSpotSendPayment(req: PaymentRequirements, signer: TypedDataSigner, options: { signatureChainId?: number; now?: () => number } = {}): Promise<PaymentPayload> {
  if (req.extra.assetTransferMethod !== "hypercore-spot-send") throw new Error(`Requirement on ${req.network} is not a HyperCore spot send`);
  const action: SpotSendAction = {
    type: "spotSend",
    signatureChainId: `0x${(options.signatureChainId ?? 0x66eee).toString(16)}`,
    hyperliquidChain: req.network === "hypercore:mainnet" ? "Mainnet" : "Testnet",
    destination: req.payTo.toLowerCase(),
    token: req.asset,
    amount: formatDecimal(BigInt(req.amount), req.extra.decimals),
    time: (options.now ?? Date.now)(),
  };
  const sig = await signer.signTypedData(spotSendTypedData(action));
  const r = `0x${sig.slice(2, 66)}` as Hex;
  const s = `0x${sig.slice(66, 130)}` as Hex;
  let v = parseInt(sig.slice(130, 132), 16);
  if (v < 27) v += 27;
  return { x402Version: X402_VERSION, accepted: req, payload: { action, signature: { r, s, v } } };
}

/** What a browser wallet can do: send a transaction and return its hash (viem's walletClient.sendTransaction, wagmi's sendTransactionAsync). */
export type SendTransaction = (tx: { to: `0x${string}`; value: bigint; data: Hex; chainId: number }) => Promise<Hex>;

/**
 * Pays `req` from a wallet that can only send: broadcasts the HYPE transfer with the quote id as calldata and
 * returns the hash proof to put in the payment header. The recipient must accept calldata (an ordinary address does).
 */
export async function sendNativeTxPayment(req: PaymentRequirements, send: SendTransaction): Promise<PaymentPayload> {
  if (req.extra.assetTransferMethod !== "native-tx") throw new Error(`Requirement on ${req.network} is not a native HYPE transfer`);
  const chainId = Number(req.network.split(":")[1]);
  const transactionHash = await send({ to: req.payTo, value: BigInt(req.amount), data: req.extra.quote.id, chainId });
  return { x402Version: X402_VERSION, accepted: req, payload: { transactionHash } };
}

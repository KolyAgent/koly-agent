import {
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  type PublicClient,
  type TransactionSerializedEIP1559,
  type TransactionSerializedLegacy,
} from "viem";
import type { EvmRailSpec, TokenRailSpec } from "./networks.ts";
import type { PaymentRecord, PaymentStore } from "./store.ts";
import { holderMismatch, type Address, type ErrorCode, type Hex, type NativeTxHashPayload, type NativeTxPayload, type PaymentRequirements, type SettleResult, type VerifyResult } from "./types.ts";

// Rail "native-tx": the buyer signs an ordinary HYPE transfer (to = payTo, value = amount, no calldata) and hands
// over the raw transaction. The facilitator checks it against chain state, claims it, broadcasts it and serves the
// call only after the receipt shows success. The buyer pays their own gas, in HYPE they already hold.
//
// Rail "erc20-tx" works the same way for a token ($KOLY): the transaction calls transfer(payTo, amount) on the token
// contract, with no value. Everything after the shape check (claim, broadcast, receipt) is shared.

export type EvmClient = Pick<PublicClient, "getTransactionCount" | "getBalance" | "getBlock" | "call" | "sendRawTransaction" | "waitForTransactionReceipt" | "getTransaction">;

/** Highest gas limit accepted for a payment, so a payer can never be charged much more than a transfer costs. */
export const MAX_PAYMENT_GAS = 200_000n;

export interface CheckedNativeTx {
  payer: Address;
  hash: Hex;
  serialized: Hex;
}

type Checked = { ok: true; tx: CheckedNativeTx } | { ok: false; reason: ErrorCode; detail?: string; payer?: Address };

const fail = (reason: ErrorCode, detail?: string, payer?: Address): Checked => ({ ok: false, reason, detail, payer });

/** A rail paid with an EVM transaction: native HYPE or a token. */
export type EvmTransferSpec = EvmRailSpec | TokenRailSpec;

export const ERC20_ABI = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/** The call a payment must make: where it goes, the value it carries and its calldata. */
export function expectedTransfer(req: PaymentRequirements, spec: EvmTransferSpec): { to: Address; value: bigint; data: Hex } {
  if (spec.method === "native-tx") return { to: getAddress(req.payTo), value: BigInt(req.amount), data: "0x" };
  return { to: getAddress(spec.token), value: 0n, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [getAddress(req.payTo), BigInt(req.amount)] }) };
}

async function tokenBalance(client: EvmClient, token: Address, owner: Address): Promise<bigint> {
  const r = await client.call({ to: token, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [owner] }) });
  return decodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", data: r.data ?? "0x" });
}

/** True when the receipt holds the token's Transfer event for exactly this payment. */
function receiptHasTransfer(logs: readonly { address: string; topics: readonly Hex[]; data: Hex }[], token: Address, from: Address, to: Address, amount: bigint): boolean {
  return logs.some((log) => {
    if (log.address.toLowerCase() !== token.toLowerCase()) return false;
    try {
      const ev = decodeEventLog({ abi: ERC20_ABI, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      return ev.eventName === "Transfer" && ev.args.from.toLowerCase() === from.toLowerCase() && ev.args.to.toLowerCase() === to.toLowerCase() && ev.args.value === amount;
    } catch {
      return false;
    }
  });
}

export function isNativeTxPayload(p: unknown): p is NativeTxPayload {
  const t = (p as { transaction?: unknown } | null)?.transaction;
  return typeof t === "string" && /^0x[0-9a-fA-F]+$/.test(t) && t.length <= 2 + 2 * 4096;
}

export async function checkNativeTx(payload: unknown, req: PaymentRequirements, spec: EvmTransferSpec, client: EvmClient): Promise<Checked> {
  if (!isNativeTxPayload(payload)) return fail("invalid_payload");
  const serialized = payload.transaction;

  let tx: ReturnType<typeof parseTransaction>;
  let payer: Address;
  try {
    tx = parseTransaction(serialized);
    if (tx.type !== "eip1559" && tx.type !== "legacy") return fail("invalid_transaction", `transaction type ${tx.type} is not accepted; send an EIP-1559 or legacy transfer`);
    payer = getAddress(await recoverTransactionAddress({ serializedTransaction: serialized as TransactionSerializedEIP1559 | TransactionSerializedLegacy }));
  } catch {
    return fail("invalid_signature", "the transaction could not be parsed or its signature recovered");
  }

  if (tx.chainId !== spec.chain.id) return fail("invalid_network", `transaction is for chain ${tx.chainId ?? "none"}, expected ${spec.chain.id}`, payer);
  if (holderMismatch(req, payer)) return fail("discount_not_eligible", "the discounted quote was issued to another address", payer);
  const want = expectedTransfer(req, spec);
  if (!tx.to || tx.to.toLowerCase() !== want.to.toLowerCase()) return fail("recipient_mismatch", undefined, payer);
  if (spec.method === "native-tx") {
    if ((tx.value ?? 0n) !== want.value) return fail("value_mismatch", `value must be exactly ${req.amount} wei`, payer);
    if (tx.data && tx.data !== "0x") return fail("invalid_transaction", "a payment carries no calldata", payer);
  } else {
    if ((tx.value ?? 0n) !== 0n) return fail("invalid_transaction", "a token payment carries no HYPE", payer);
    if ((tx.data ?? "0x").toLowerCase() !== want.data.toLowerCase()) return fail("value_mismatch", `calldata must be transfer(${req.payTo}, ${req.amount})`, payer);
  }
  if (tx.type === "eip1559" && tx.accessList && tx.accessList.length > 0) return fail("invalid_transaction", "a payment carries no access list", payer);
  const gas = tx.gas ?? 0n;
  if (gas < 21_000n || gas > MAX_PAYMENT_GAS) return fail("invalid_transaction", `gas limit must be between 21000 and ${MAX_PAYMENT_GAS}`, payer);
  const feeCap = tx.type === "eip1559" ? (tx.maxFeePerGas ?? 0n) : (tx.gasPrice ?? 0n);
  if (tx.nonce === undefined) return fail("invalid_nonce", undefined, payer);

  try {
    const [pendingNonce, balance, block] = await Promise.all([
      client.getTransactionCount({ address: payer, blockTag: "pending" }),
      client.getBalance({ address: payer }),
      client.getBlock({ blockTag: "latest" }),
    ]);
    if (tx.nonce !== pendingNonce) return fail("invalid_nonce", `nonce is ${tx.nonce}, the account's next nonce is ${pendingNonce}`, payer);
    const baseFee = block.baseFeePerGas ?? 0n;
    if (feeCap < baseFee) return fail("fee_too_low", `fee cap ${feeCap} is below the current base fee ${baseFee}`, payer);
    if (balance < (tx.value ?? 0n) + gas * feeCap) return fail("insufficient_funds", undefined, payer);
    if (spec.method === "erc20-tx" && (await tokenBalance(client, want.to, payer)) < BigInt(req.amount)) return fail("insufficient_funds", `not enough ${spec.symbol}`, payer);
  } catch (e) {
    return fail("unexpected_error", `chain read failed: ${(e as Error).message?.slice(0, 120)}`, payer);
  }

  // A contract recipient may refuse plain HYPE; find out before anything is broadcast.
  try {
    await client.call({ account: payer, to: tx.to, value: tx.value, data: spec.method === "erc20-tx" ? want.data : undefined, gas });
  } catch {
    return fail("recipient_rejects_payment", undefined, payer);
  }

  return { ok: true, tx: { payer, hash: keccak256(serialized), serialized } };
}

export async function verifyNativeTx(payload: unknown, req: PaymentRequirements, spec: EvmTransferSpec, client: EvmClient): Promise<VerifyResult> {
  const c = await checkNativeTx(payload, req, spec, client);
  return c.ok ? { isValid: true, payer: c.tx.payer } : { isValid: false, invalidReason: c.reason, detail: c.detail, payer: c.payer };
}

export interface SettleNativeOptions {
  store: PaymentStore;
  /** Extra keys to claim with the payment, such as the quote id. */
  claimKeys: string[];
  resource?: string;
  receiptTimeoutMs?: number;
  now?: () => number;
}

export async function settleNativeTx(payload: unknown, req: PaymentRequirements, spec: EvmTransferSpec, client: EvmClient, opts: SettleNativeOptions): Promise<SettleResult> {
  const now = opts.now ?? Date.now;
  const c = await checkNativeTx(payload, req, spec, client);
  if (!c.ok) return { success: false, network: req.network, transaction: "", errorReason: c.reason, detail: c.detail, ...(c.payer ? { payer: c.payer } : {}) };
  const { payer, hash, serialized } = c.tx;

  const keys = [`tx:${spec.network}:${hash}`, ...opts.claimKeys];
  const base = { network: req.network, asset: req.asset, payer, transaction: hash, amount: req.amount, resource: opts.resource, quoteId: req.extra.quote.id };
  if (!(await opts.store.claim(keys, { ...base, status: "claimed", at: now() }))) {
    return { success: false, network: req.network, payer, transaction: "", errorReason: "payment_already_used" };
  }

  try {
    await client.sendRawTransaction({ serializedTransaction: serialized });
  } catch (e) {
    const msg = (e as Error).message ?? "";
    // The same bytes broadcast earlier (by the buyer or a retry) are fine: the receipt decides.
    if (!/already known|known transaction|already imported/i.test(msg)) {
      await opts.store.update(keys, { ...base, status: "failed", at: now(), detail: msg.slice(0, 200) });
      return { success: false, network: req.network, payer, transaction: "", errorReason: "settlement_failed", detail: "the network refused the transaction" };
    }
  }

  try {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: opts.receiptTimeoutMs ?? 60_000 });
    if (receipt.status !== "success") {
      await opts.store.update(keys, { ...base, status: "failed", at: now(), detail: "reverted" });
      return { success: false, network: req.network, payer, transaction: hash, errorReason: "settlement_failed", detail: "the transaction reverted" };
    }
  } catch {
    await opts.store.update(keys, { ...base, status: "pending", at: now() });
    return { success: false, network: req.network, payer, transaction: hash, errorReason: "settlement_pending", detail: "broadcast, but no receipt yet" };
  }

  await opts.store.update(keys, { ...base, status: "settled", at: now() });
  return { success: true, network: req.network, payer, transaction: hash, amount: req.amount };
}

// ---------------------------------------------------------------------------------------------------------------
// Hash proof: the buyer already broadcast the transfer (browser wallets cannot sign without sending). The transfer
// must carry the quote id as calldata, so it can pay this quote and no other. A token transfer carries the quote id
// after the transfer arguments; the token ignores the extra bytes.

export function isNativeTxHashPayload(p: unknown): p is NativeTxHashPayload {
  const h = (p as { transactionHash?: unknown } | null)?.transactionHash;
  return typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);
}

/** How long after a quote's expiry a browser-sent transfer may still be mined and count. */
export const HASH_PROOF_GRACE_SECONDS = 15 * 60;

export interface SettleHashOptions extends SettleNativeOptions {
  /** How long to wait for a broadcast transfer to be mined. Default 60 seconds. */
  receiptTimeoutMs?: number;
}

/** Calldata of a browser-sent payment: the transfer (none for HYPE) followed by the quote id. */
export function hashProofCalldata(req: PaymentRequirements, spec: EvmTransferSpec): Hex {
  const quoteId = req.extra.quote.id.toLowerCase().replace(/^0x/, "");
  return `${expectedTransfer(req, spec).data}${quoteId}` as Hex;
}

export async function settleNativeTxHash(payload: unknown, req: PaymentRequirements, spec: EvmTransferSpec, client: EvmClient, opts: SettleHashOptions): Promise<SettleResult> {
  const now = opts.now ?? Date.now;
  const failed = (reason: ErrorCode, detail?: string, payer?: Address, transaction = ""): SettleResult => ({ success: false, network: req.network, transaction, errorReason: reason, detail, ...(payer ? { payer } : {}) });
  if (!isNativeTxHashPayload(payload)) return failed("invalid_payload");
  const hash = payload.transactionHash.toLowerCase() as Hex;

  // Check first, claim second. The calldata must be this quote's id, so only the holder of the quote can claim the
  // transfer; claiming before the check would let anyone burn a stranger's payment by sending its hash first.
  let receipt: Awaited<ReturnType<EvmClient["waitForTransactionReceipt"]>>;
  try {
    receipt = await client.waitForTransactionReceipt({ hash, timeout: opts.receiptTimeoutMs ?? 60_000 });
  } catch {
    return failed("settlement_pending", "the transfer is not mined yet; send the same hash again shortly", undefined, hash);
  }
  let tx: Awaited<ReturnType<EvmClient["getTransaction"]>>;
  try {
    tx = await client.getTransaction({ hash });
  } catch {
    return failed("unexpected_error", "transaction lookup failed");
  }
  const payer = getAddress(tx.from);
  if (tx.chainId !== undefined && tx.chainId !== spec.chain.id) return failed("invalid_network", undefined, payer);
  if (holderMismatch(req, payer)) return failed("discount_not_eligible", "the discounted quote was issued to another address", payer);
  const want = expectedTransfer(req, spec);
  if (!tx.to || tx.to.toLowerCase() !== want.to.toLowerCase()) return failed("recipient_mismatch", undefined, payer);
  if (tx.value !== want.value) return failed("value_mismatch", spec.method === "native-tx" ? `value must be exactly ${req.amount} wei` : "a token payment carries no HYPE", payer);
  if (tx.input.toLowerCase() !== hashProofCalldata(req, spec)) {
    return failed("invalid_transaction", spec.method === "native-tx" ? "calldata must be the quote id" : "calldata must be transfer(payTo, amount) followed by the quote id", payer);
  }
  if (receipt.status !== "success") return failed("settlement_failed", "the transfer reverted", payer);
  if (spec.method === "erc20-tx" && !receiptHasTransfer(receipt.logs, want.to, payer, getAddress(req.payTo), BigInt(req.amount))) {
    return failed("settlement_failed", "the token reported no matching transfer", payer);
  }
  // The quote must have been live when the transfer was mined (a slow wallet approval gets some grace); when the
  // proof arrives later does not matter, because the calldata ties the transfer to this single-use quote.
  try {
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    if (Number(block.timestamp) > req.extra.quote.expiresAt + HASH_PROOF_GRACE_SECONDS) return failed("quote_expired", "the transfer was mined after the quote expired", payer);
  } catch {
    return failed("unexpected_error", "block lookup failed", payer);
  }

  // One transfer pays one call, even if the same proof arrives twice at once.
  const keys = [`tx:${spec.network}:${hash}`, ...opts.claimKeys];
  const record = { network: req.network, asset: req.asset, payer, transaction: hash, amount: req.amount, resource: opts.resource, quoteId: req.extra.quote.id, status: "settled" as const, at: now() };
  if (!(await opts.store.claim(keys, record))) return failed("payment_already_used", undefined, payer);
  return { success: true, network: req.network, payer, transaction: hash, amount: req.amount };
}

/**
 * Picks up a raw-transaction payment that was broadcast earlier but had no receipt yet ("settlement_pending"). Only
 * the exact bytes recorded for this quote are accepted; they are re-broadcast (harmless if already known or mined)
 * and the receipt decides.
 */
export async function resumeNativeTx(payload: unknown, req: PaymentRequirements, spec: EvmTransferSpec, client: EvmClient, record: PaymentRecord, opts: SettleNativeOptions): Promise<SettleResult> {
  const now = opts.now ?? Date.now;
  if (!isNativeTxPayload(payload)) return { success: false, network: req.network, transaction: "", errorReason: "invalid_payload" };
  const hash = keccak256(payload.transaction);
  if (!record.transaction || record.transaction.toLowerCase() !== hash.toLowerCase()) {
    return { success: false, network: req.network, transaction: "", errorReason: "quote_already_used", detail: "this quote was paid by another transaction" };
  }
  const payer = (record.payer ?? "") as Address;
  const keys = [`tx:${spec.network}:${hash}`, ...opts.claimKeys];
  const base = { network: req.network, asset: req.asset, payer, transaction: hash, amount: req.amount, resource: opts.resource, quoteId: req.extra.quote.id };
  try {
    await client.sendRawTransaction({ serializedTransaction: payload.transaction });
  } catch {
    // Already known, already mined (nonce too low) or refused: the receipt below tells which.
  }
  try {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: opts.receiptTimeoutMs ?? 60_000 });
    if (receipt.status !== "success") {
      await opts.store.update(keys, { ...base, status: "failed", at: now(), detail: "reverted" });
      return { success: false, network: req.network, payer, transaction: hash, errorReason: "settlement_failed", detail: "the transaction reverted" };
    }
  } catch {
    return { success: false, network: req.network, payer, transaction: hash, errorReason: "settlement_pending", detail: "still no receipt; send the same header again shortly" };
  }
  await opts.store.update(keys, { ...base, status: "settled", at: now() });
  return { success: true, network: req.network, payer, transaction: hash, amount: req.amount };
}

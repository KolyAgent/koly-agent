import { getAddress, recoverTypedDataAddress, serializeSignature, zeroAddress } from "viem";
import { parseDecimal, parseDecimalLenient } from "./amounts.ts";
import type { HyperCoreRailSpec } from "./networks.ts";
import type { PaymentRecord, PaymentStore } from "./store.ts";
import { holderMismatch, type Address, type ErrorCode, type Hex, type PaymentRequirements, type SettleResult, type SpotSendAction, type SpotSendPayload, type VerifyResult } from "./types.ts";

// Rail "hypercore-spot-send": the buyer signs a HyperCore spotSend of HYPE to payTo. The signing format is the one
// in Hyperliquid's own SDK (hyperliquid-python-sdk, utils/signing.py: SPOT_TRANSFER_SIGN_TYPES and
// user_signed_payload). The facilitator checks it, claims it, submits it to /exchange, and serves the call only
// after Hyperliquid answers "ok".

export const SPOT_SEND_PRIMARY_TYPE = "HyperliquidTransaction:SpotSend" as const;

export const SPOT_SEND_TYPES = {
  [SPOT_SEND_PRIMARY_TYPE]: [
    { name: "hyperliquidChain", type: "string" },
    { name: "destination", type: "string" },
    { name: "token", type: "string" },
    { name: "amount", type: "string" },
    { name: "time", type: "uint64" },
  ],
} as const;

/** EIP-712 domain of every Hyperliquid user-signed action (user_signed_payload in the official SDK). */
export function hyperliquidSignDomain(signatureChainId: Hex) {
  return { name: "HyperliquidSignTransaction", version: "1", chainId: Number(BigInt(signatureChainId)), verifyingContract: zeroAddress } as const;
}

export function spotSendTypedData(action: SpotSendAction) {
  return {
    domain: hyperliquidSignDomain(action.signatureChainId),
    types: SPOT_SEND_TYPES,
    primaryType: SPOT_SEND_PRIMARY_TYPE,
    message: { hyperliquidChain: action.hyperliquidChain, destination: action.destination, token: action.token, amount: action.amount, time: BigInt(action.time) },
  } as const;
}

export interface HyperCoreApi {
  info(body: Record<string, unknown>): Promise<unknown>;
  exchange(body: Record<string, unknown>): Promise<unknown>;
}

export function hyperliquidApi(apiUrl: string, fetchImpl: typeof fetch = fetch): HyperCoreApi {
  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetchImpl(`${apiUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`Hyperliquid ${path} returned non-JSON (HTTP ${res.status}): ${text.slice(0, 120)}`);
    }
  };
  return { info: (b) => post("/info", b), exchange: (b) => post("/exchange", b) };
}

const ACTION_KEYS = ["amount", "destination", "hyperliquidChain", "signatureChainId", "time", "token", "type"];

export function isSpotSendPayload(p: unknown): p is SpotSendPayload {
  const x = p as SpotSendPayload | null;
  const a = x?.action;
  const s = x?.signature;
  return (
    !!a &&
    !!s &&
    Object.keys(a).sort().join() === ACTION_KEYS.join() &&
    a.type === "spotSend" &&
    typeof a.signatureChainId === "string" &&
    /^0x[0-9a-fA-F]{1,16}$/.test(a.signatureChainId) &&
    (a.hyperliquidChain === "Mainnet" || a.hyperliquidChain === "Testnet") &&
    typeof a.destination === "string" &&
    typeof a.token === "string" &&
    typeof a.amount === "string" &&
    Number.isSafeInteger(a.time) &&
    typeof s.r === "string" &&
    /^0x[0-9a-fA-F]{1,64}$/.test(s.r) &&
    typeof s.s === "string" &&
    /^0x[0-9a-fA-F]{1,64}$/.test(s.s) &&
    (s.v === 27 || s.v === 28)
  );
}

/** How far a spotSend's time may sit before the quote was issued (clock skew) or ahead of the server's clock. */
export const TIME_SKEW_MS = 30_000;

type Checked = { ok: true; payer: Address } | { ok: false; reason: ErrorCode; detail?: string; payer?: Address };

export async function checkSpotSend(payload: unknown, req: PaymentRequirements, spec: HyperCoreRailSpec, api: HyperCoreApi, nowMs: number): Promise<Checked> {
  if (!isSpotSendPayload(payload)) return { ok: false, reason: "invalid_payload" };
  const { action, signature } = payload;

  let payer: Address;
  try {
    payer = getAddress(await recoverTypedDataAddress({ ...spotSendTypedData(action), signature: serializeSignature({ r: pad32(signature.r), s: pad32(signature.s), v: BigInt(signature.v) }) }));
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }
  const fail = (reason: ErrorCode, detail?: string): Checked => ({ ok: false, reason, detail, payer });

  if (action.hyperliquidChain !== spec.hyperliquidChain) return fail("invalid_network", `hyperliquidChain must be ${spec.hyperliquidChain}`);
  if (holderMismatch(req, payer)) return fail("discount_not_eligible", "the discounted quote was issued to another address");
  if (action.token !== spec.token) return fail("invalid_payload", `token must be ${spec.token}`);
  if (action.destination.toLowerCase() !== req.payTo.toLowerCase()) return fail("recipient_mismatch");
  let amount: bigint;
  try {
    amount = parseDecimal(action.amount, spec.decimals);
  } catch {
    return fail("invalid_payload", "amount is not a valid HYPE amount");
  }
  if (amount !== BigInt(req.amount)) return fail("value_mismatch", `amount must be exactly ${req.amount} base units (8 decimals)`);
  const issuedMs = req.extra.quote.issuedAt * 1000;
  if (action.time < issuedMs - TIME_SKEW_MS || action.time > nowMs + TIME_SKEW_MS) return fail("invalid_time", "time must be the moment of signing, after the quote was issued");
  if (payer.toLowerCase() === req.payTo.toLowerCase()) return fail("invalid_payload", "the payer cannot pay itself");

  try {
    const state = (await api.info({ type: "spotClearinghouseState", user: payer })) as { balances?: { token?: number; total?: string; hold?: string }[] };
    const bal = state.balances?.find((b) => b.token === spec.tokenIndex);
    const available = bal?.total ? parseDecimalLenient(bal.total, spec.decimals) - parseDecimalLenient(bal.hold ?? "0", spec.decimals) : 0n;
    if (available < amount) return fail("insufficient_funds");
  } catch (e) {
    return fail("unexpected_error", `Hyperliquid balance read failed: ${(e as Error).message?.slice(0, 120)}`);
  }
  return { ok: true, payer };
}

export async function verifySpotSend(payload: unknown, req: PaymentRequirements, spec: HyperCoreRailSpec, api: HyperCoreApi, nowMs: number): Promise<VerifyResult> {
  const c = await checkSpotSend(payload, req, spec, api, nowMs);
  return c.ok ? { isValid: true, payer: c.payer } : { isValid: false, invalidReason: c.reason, detail: c.detail, payer: c.payer };
}

export interface SettleSpotSendOptions {
  store: PaymentStore;
  claimKeys: string[];
  resource?: string;
  now?: () => number;
  /** Attempts to find the ledger hash after Hyperliquid accepted the send. */
  ledgerAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

export async function settleSpotSend(payload: unknown, req: PaymentRequirements, spec: HyperCoreRailSpec, api: HyperCoreApi, opts: SettleSpotSendOptions): Promise<SettleResult> {
  const now = opts.now ?? Date.now;
  const c = await checkSpotSend(payload, req, spec, api, now());
  if (!c.ok) return { success: false, network: req.network, transaction: "", errorReason: c.reason, detail: c.detail, ...(c.payer ? { payer: c.payer } : {}) };
  const { action, signature } = payload as SpotSendPayload;
  const payer = c.payer;

  // Hyperliquid keeps one nonce (the time) per signer, so signer + time names this send uniquely.
  const keys = [`core:${spec.network}:${payer.toLowerCase()}:${action.time}`, ...opts.claimKeys];
  const base = { network: req.network, payer, amount: req.amount, resource: opts.resource, quoteId: req.extra.quote.id };
  if (!(await opts.store.claim(keys, { ...base, status: "claimed", at: now() }))) {
    return { success: false, network: req.network, payer, transaction: "", errorReason: "payment_already_used" };
  }

  let answer: { status?: string; response?: unknown };
  try {
    // Same body as the official SDK's _post_action for spotSend.
    answer = (await api.exchange({ action, nonce: action.time, signature, vaultAddress: null, expiresAfter: null })) as typeof answer;
  } catch (e) {
    // Unknown outcome: Hyperliquid may have applied it. Keep the claim, mark it pending for reconciliation.
    await opts.store.update(keys, { ...base, status: "pending", at: now(), detail: (e as Error).message?.slice(0, 200) });
    return { success: false, network: req.network, payer, transaction: "", errorReason: "settlement_pending", detail: "no answer from Hyperliquid" };
  }
  if (answer?.status !== "ok") {
    const why = typeof answer?.response === "string" ? answer.response.slice(0, 200) : "rejected";
    await opts.store.update(keys, { ...base, status: "failed", at: now(), detail: why });
    return { success: false, network: req.network, payer, transaction: "", errorReason: "settlement_failed", detail: `Hyperliquid: ${why}` };
  }

  const hash = await findLedgerHash(api, payer, req.payTo, action, opts).catch(() => "");
  await opts.store.update(keys, { ...base, status: "settled", transaction: hash, at: now() });
  return { success: true, network: req.network, payer, transaction: hash, amount: req.amount };
}

async function findLedgerHash(api: HyperCoreApi, payer: Address, payTo: Address, action: SpotSendAction, opts: SettleSpotSendOptions): Promise<string> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = opts.ledgerAttempts ?? 4;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(1_000);
    const updates = (await api.info({ type: "userNonFundingLedgerUpdates", user: payer, startTime: action.time - 60_000 })) as {
      hash?: string;
      delta?: { type?: string; token?: string; amount?: string; destination?: string; nonce?: number };
    }[];
    const hit = Array.isArray(updates)
      ? updates.find(
          (u) =>
            u.delta?.type === "spotTransfer" &&
            u.delta.destination?.toLowerCase() === payTo.toLowerCase() &&
            (u.delta.nonce === action.time || (u.delta.nonce === undefined && u.delta.amount === action.amount)),
        )
      : undefined;
    if (hit?.hash) return hit.hash;
  }
  return "";
}

function pad32(h: Hex): Hex {
  return `0x${h.slice(2).padStart(64, "0")}`;
}

/**
 * Picks up a spotSend whose first submission got no answer ("settlement_pending"). Hyperliquid accepts a signer's
 * nonce (the action time) once, so the same signed action can be submitted again without paying twice: if the first
 * one landed, the ledger already shows it; otherwise this submission applies it.
 */
export async function resumeSpotSend(payload: unknown, req: PaymentRequirements, spec: HyperCoreRailSpec, api: HyperCoreApi, record: PaymentRecord, opts: SettleSpotSendOptions): Promise<SettleResult> {
  const now = opts.now ?? Date.now;
  if (!isSpotSendPayload(payload)) return { success: false, network: req.network, transaction: "", errorReason: "invalid_payload" };
  const { action, signature } = payload;
  let payer: Address;
  try {
    payer = getAddress(await recoverTypedDataAddress({ ...spotSendTypedData(action), signature: serializeSignature({ r: pad32(signature.r), s: pad32(signature.s), v: BigInt(signature.v) }) }));
  } catch {
    return { success: false, network: req.network, transaction: "", errorReason: "invalid_signature" };
  }
  if (!record.payer || record.payer.toLowerCase() !== payer.toLowerCase()) {
    return { success: false, network: req.network, transaction: "", errorReason: "quote_already_used", detail: "this quote was paid by another signer" };
  }
  // The same signer could sign a different action with the same time; only the one that was checked may resume.
  let amount: bigint | null = null;
  try {
    amount = parseDecimal(action.amount, spec.decimals);
  } catch {
    /* rejected below */
  }
  if (action.hyperliquidChain !== spec.hyperliquidChain || action.token !== spec.token || action.destination.toLowerCase() !== req.payTo.toLowerCase() || amount !== BigInt(req.amount)) {
    return { success: false, network: req.network, payer, transaction: "", errorReason: "quote_already_used", detail: "this is not the action that paid the quote" };
  }
  const keys = [`core:${spec.network}:${payer.toLowerCase()}:${action.time}`, ...opts.claimKeys];
  if (!(await opts.store.get(keys[0]!))) return { success: false, network: req.network, transaction: "", errorReason: "quote_already_used", detail: "this quote was paid by another action" };
  const base = { network: req.network, payer, amount: req.amount, resource: opts.resource, quoteId: req.extra.quote.id };
  const settled = async (hash: string): Promise<SettleResult> => {
    await opts.store.update(keys, { ...base, status: "settled", transaction: hash, at: now() });
    return { success: true, network: req.network, payer, transaction: hash, amount: req.amount };
  };

  const landed = await findLedgerHash(api, payer, req.payTo, action, { ...opts, ledgerAttempts: 1 }).catch(() => "");
  if (landed) return settled(landed);

  let answer: { status?: string; response?: unknown };
  try {
    answer = (await api.exchange({ action, nonce: action.time, signature, vaultAddress: null, expiresAfter: null })) as typeof answer;
  } catch {
    return { success: false, network: req.network, payer, transaction: "", errorReason: "settlement_pending", detail: "still no answer from Hyperliquid; send the same header again shortly" };
  }
  const hash = await findLedgerHash(api, payer, req.payTo, action, opts).catch(() => "");
  if (answer?.status === "ok" || hash) return settled(hash);
  const why = typeof answer?.response === "string" ? answer.response.slice(0, 200) : "rejected";
  await opts.store.update(keys, { ...base, status: "failed", at: now(), detail: why });
  return { success: false, network: req.network, payer, transaction: "", errorReason: "settlement_failed", detail: `Hyperliquid: ${why}` };
}

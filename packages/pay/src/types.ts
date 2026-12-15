// Wire types. They follow x402 v2 (https://github.com/coinbase/x402, specs/x402-specification-v2.md) with two
// transfer methods for HYPE, which has no EIP-3009 authorization, and one for the $KOLY token:
//   - "native-tx": the buyer signs a plain HYPE transfer on an EVM chain (Elysium or HyperEVM) and the seller's
//     facilitator broadcasts it. The signature binds the recipient, the amount and the chain.
//   - "hypercore-spot-send": the buyer signs a HyperCore spotSend action for HYPE and the facilitator submits it to
//     the Hyperliquid API. The signature binds the destination, the token, the amount and the time.
//   - "erc20-tx": like "native-tx", but the transaction calls transfer(payTo, amount) on the token contract.

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

export const X402_VERSION = 2 as const;

export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";

export type TransferMethod = "native-tx" | "hypercore-spot-send" | "erc20-tx";

/** The price and its HYPE conversion, fixed when the 402 is issued and sealed with the seller's quote key. */
export interface Quote {
  /** 32 random bytes. One quote is settled at most once. */
  id: Hex;
  /** Path of the resource the quote is for, e.g. /api/skills/phylax/recipient-check. */
  resource: string;
  /** Price in US dollars as a decimal string, e.g. "0.02". */
  priceUsd: string;
  /** HYPE price in US dollars used for the conversion, as a decimal string. */
  hypeUsd: string;
  /** For a token rail: the token's price in US dollars used for the conversion. */
  assetUsd?: string;
  /** Holder discount in basis points (1000 = 10%), granted to `holder` only. The amount is already reduced. */
  discountBps?: number;
  /** The address that qualified for the discount. Only a payment from this address may use the quote. */
  holder?: Address;
  /** Unix seconds. */
  issuedAt: number;
  /** Unix seconds. A payment arriving later is refused. */
  expiresAt: number;
  /** HMAC-SHA256 over the quote and the requirement it belongs to (see quote.ts). */
  mac: Hex;
}

/** True when the quote carries a holder discount that `payer` may not use. */
export function holderMismatch(req: PaymentRequirements, payer: string): boolean {
  const holder = req.extra?.quote?.holder;
  return !!holder && holder.toLowerCase() !== payer.toLowerCase();
}

export interface PaymentRequirements {
  scheme: "exact";
  /** CAIP-2 for the EVM rails (eip155:99901, eip155:999), "hypercore:mainnet" or "hypercore:testnet" for HyperCore. */
  network: string;
  /** Base units: wei (18 decimals) on the EVM rails, 8 decimals on HyperCore, the token's decimals for a token. */
  amount: string;
  /** The zero address for native HYPE on the EVM rails; the HyperCore token string (HYPE:0x…) on HyperCore; the token contract for "erc20-tx". */
  asset: string;
  payTo: Address;
  maxTimeoutSeconds: number;
  extra: {
    assetTransferMethod: TransferMethod;
    /** "HYPE", or the token's symbol. */
    name: string;
    decimals: number;
    quote: Quote;
  };
}

export interface ResourceInfo {
  url: string;
  description?: string;
  mimeType?: string;
}

export interface PaymentRequired {
  x402Version: number;
  error?: string;
  resource: ResourceInfo;
  accepts: PaymentRequirements[];
}

export interface NativeTxPayload {
  /** The signed, serialized transaction (EIP-1559 or EIP-155 legacy). */
  transaction: Hex;
}

/**
 * For wallets that can only send (browser wallets): the buyer broadcasts the transfer itself, with the quote id as
 * its calldata, and hands over the hash. The calldata ties the payment to this one quote, so nobody watching the
 * chain can claim someone else's transfer for their own call.
 */
export interface NativeTxHashPayload {
  transactionHash: Hex;
}

export interface SpotSendAction {
  type: "spotSend";
  signatureChainId: Hex;
  hyperliquidChain: "Mainnet" | "Testnet";
  destination: string;
  token: string;
  amount: string;
  time: number;
}

export interface HyperCoreSignature {
  r: Hex;
  s: Hex;
  v: number;
}

export interface SpotSendPayload {
  action: SpotSendAction;
  signature: HyperCoreSignature;
}

export interface PaymentPayload {
  x402Version: number;
  resource?: ResourceInfo;
  accepted: PaymentRequirements;
  payload: NativeTxPayload | NativeTxHashPayload | SpotSendPayload;
}

export type ErrorCode =
  | "invalid_payload"
  | "invalid_x402_version"
  | "invalid_network"
  | "invalid_scheme"
  | "invalid_payment_requirements"
  | "invalid_quote"
  | "quote_expired"
  | "quote_already_used"
  | "payment_already_used"
  | "invalid_signature"
  | "recipient_mismatch"
  | "discount_not_eligible"
  | "value_mismatch"
  | "invalid_transaction"
  | "invalid_nonce"
  | "fee_too_low"
  | "insufficient_funds"
  | "recipient_rejects_payment"
  | "invalid_time"
  | "settlement_failed"
  | "settlement_pending"
  | "unexpected_error";

export type VerifyResult = { isValid: true; payer: Address } | { isValid: false; invalidReason: ErrorCode; detail?: string; payer?: Address };

export interface SettleResult {
  success: boolean;
  network: string;
  payer?: Address;
  /** EVM transaction hash, or the HyperCore ledger hash when it could be found. */
  transaction: string;
  amount?: string;
  errorReason?: ErrorCode;
  detail?: string;
}

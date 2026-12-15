import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Hex, PaymentRequirements, Quote } from "./types.ts";

// A quote is stateless: the seller seals it with an HMAC key, so the buyer can carry it back unchanged but cannot
// alter the price, the HYPE or token rate, the discount and its holder, the recipient, the resource or the expiry.

const QUOTE_DOMAIN = "x402-hype-quote/v1";

function canonical(quote: Omit<Quote, "mac">, req: Pick<PaymentRequirements, "network" | "amount" | "asset" | "payTo" | "extra">): string {
  // Token price and holder discount are sealed too. They are appended only when present, so a plain HYPE quote
  // seals exactly as before.
  const optional: unknown[] = [];
  if (quote.assetUsd !== undefined) optional.push("assetUsd", quote.assetUsd);
  if (quote.discountBps !== undefined || quote.holder !== undefined) optional.push("discount", quote.discountBps ?? 0, (quote.holder ?? "").toLowerCase());
  return JSON.stringify([
    QUOTE_DOMAIN,
    quote.id.toLowerCase(),
    quote.resource,
    quote.priceUsd,
    quote.hypeUsd,
    quote.issuedAt,
    quote.expiresAt,
    req.network,
    req.amount,
    req.asset.toLowerCase(),
    req.payTo.toLowerCase(),
    req.extra.assetTransferMethod,
    req.extra.decimals,
    ...optional,
  ]);
}

export function quoteKeyFrom(material: string | Uint8Array): Buffer {
  const key =
    typeof material === "string" ? Buffer.from(material.replace(/^0x/, ""), /^(0x)?[0-9a-fA-F]+$/.test(material) ? "hex" : "utf8") : Buffer.from(material);
  if (key.length < 32) throw new Error("The quote key must be at least 32 bytes");
  return key;
}

export function newQuoteId(): Hex {
  return `0x${randomBytes(32).toString("hex")}`;
}

export function sealQuote(key: Buffer, quote: Omit<Quote, "mac">, req: Pick<PaymentRequirements, "network" | "amount" | "asset" | "payTo" | "extra">): Hex {
  return `0x${createHmac("sha256", key).update(canonical(quote, req)).digest("hex")}`;
}

/** True when the requirement's quote was sealed with this key for exactly this network, amount, asset and recipient. */
export function quoteIsAuthentic(key: Buffer, req: PaymentRequirements): boolean {
  const q = req.extra?.quote;
  if (!q || typeof q.mac !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(q.mac)) return false;
  const { mac, ...rest } = q;
  let expected: Buffer;
  try {
    expected = Buffer.from(sealQuote(key, rest, req).slice(2), "hex");
  } catch {
    return false;
  }
  return timingSafeEqual(expected, Buffer.from(mac.slice(2), "hex"));
}

import { getAddress } from "viem";
import { discountedUsd, MAX_DISCOUNT_BPS, formatDecimal, usdToBaseUnits } from "./amounts.ts";

export { discountedUsd, MAX_DISCOUNT_BPS };
import { isNativeTxHashPayload, resumeNativeTx, settleNativeTx, settleNativeTxHash, verifyNativeTx, type EvmClient } from "./evm.ts";
import { resumeSpotSend, settleSpotSend, verifySpotSend, type HyperCoreApi } from "./hypercore.ts";
import { NATIVE_ASSET, type EvmRailSpec, type HyperCoreRailSpec, type RailId, type TokenRailSpec } from "./networks.ts";
import type { PriceFeed, TokenPriceFeed } from "./price.ts";
import { newQuoteId, quoteIsAuthentic, quoteKeyFrom, sealQuote } from "./quote.ts";
import type { PaymentRecord, PaymentStore } from "./store.ts";
import { X402_VERSION, type Address, type ErrorCode, type PaymentPayload, type PaymentRequired, type PaymentRequirements, type SettleResult, type VerifyResult } from "./types.ts";

export interface FacilitatorRails {
  elysium?: { spec: EvmRailSpec; client: EvmClient };
  hyperevm?: { spec: EvmRailSpec; client: EvmClient };
  hypercore?: { spec: HyperCoreRailSpec; api: HyperCoreApi };
  /** $KOLY on Elysium, priced by its own feed. */
  koly?: { spec: TokenRailSpec; client: EvmClient; price: TokenPriceFeed };
}


export interface FacilitatorOptions {
  rails: FacilitatorRails;
  /** At least 32 bytes (hex or raw). Seals quotes; keep it secret and stable across restarts. */
  quoteKey: string | Uint8Array;
  store: PaymentStore;
  priceFeed: PriceFeed;
  /** How long a 402 quote stays payable. Default 120 seconds. */
  quoteTtlSeconds?: number;
  /** Rails listed in this order in `accepts`. Default: elysium, hyperevm, hypercore, koly. */
  order?: RailId[];
  /**
   * Holder discount for an address, in basis points (0 = none). Asked when the caller names the address that will
   * pay; the quote is then sealed to that address. A failing lookup means no discount, never a failed quote.
   */
  discount?: (holder: Address) => Promise<number>;
  now?: () => number;
  receiptTimeoutMs?: number;
}

/** What the server expects for the resource being called. A quote is honored only for exactly this. */
export interface Charge {
  /** Path of the resource, e.g. /api/skills/phylax/recipient-check. */
  resource: string;
  /** Full URL, for the 402 body. */
  url: string;
  description?: string;
  /** Price in US dollars, e.g. "0.02". */
  priceUsd: string;
  /** Who is paid. The same address works on all three rails. */
  payTo: Address;
}

export type PaymentCheck = { ok: true; payload: PaymentPayload; requirements: PaymentRequirements; pending?: PaymentRecord } | { ok: false; reason: ErrorCode; detail?: string };

export class HypeFacilitator {
  private readonly key: Buffer;
  private readonly opts: FacilitatorOptions;
  /** Quotes whose pending settlement is being resumed right now, so two retries cannot both succeed. */
  private readonly resuming = new Set<string>();

  constructor(options: FacilitatorOptions) {
    this.opts = options;
    this.key = quoteKeyFrom(options.quoteKey);
    if (!options.rails.elysium && !options.rails.hyperevm && !options.rails.hypercore && !options.rails.koly) throw new Error("At least one payment rail is required");
  }

  private nowMs(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** The rail a requirement is for. Elysium carries two (HYPE and $KOLY), so the asset decides between them. */
  private railFor(network: string, asset: string) {
    const r = this.opts.rails;
    const a = String(asset).toLowerCase();
    if (r.koly && r.koly.spec.network === network && r.koly.spec.token.toLowerCase() === a) return { kind: "evm" as const, spec: r.koly.spec, client: r.koly.client };
    if (a !== NATIVE_ASSET && r.hypercore?.spec.network !== network) return null;
    if (r.elysium?.spec.network === network) return { kind: "evm" as const, ...r.elysium };
    if (r.hyperevm?.spec.network === network) return { kind: "evm" as const, ...r.hyperevm };
    if (r.hypercore?.spec.network === network) return { kind: "core" as const, ...r.hypercore };
    return null;
  }

  private async discountFor(holder: Address | undefined): Promise<number> {
    if (!holder || !this.opts.discount) return 0;
    const bps = await this.opts.discount(holder).catch(() => 0);
    return Number.isInteger(bps) && bps > 0 ? Math.min(bps, MAX_DISCOUNT_BPS) : 0;
  }

  /**
   * The 402 body for a charge: one requirement per configured rail, each with its own sealed quote. Name the
   * `holder` that will pay to get its holder discount; that quote can then be paid by that address only.
   */
  async paymentRequired(charge: Charge, error?: string, opts: { holder?: Address } = {}): Promise<PaymentRequired> {
    const hypeUsd = await this.opts.priceFeed.hypeUsd();
    const issuedAt = Math.floor(this.nowMs() / 1000);
    const ttl = this.opts.quoteTtlSeconds ?? 120;
    const payTo = getAddress(charge.payTo);
    const holder = opts.holder ? getAddress(opts.holder) : undefined;
    const discountBps = await this.discountFor(holder);
    const payUsd = discountedUsd(charge.priceUsd, discountBps);
    const order = this.opts.order ?? ["elysium", "hyperevm", "hypercore", "koly"];
    const accepts: PaymentRequirements[] = [];
    for (const id of order) {
      const rail = this.opts.rails[id];
      if (!rail) continue;
      const spec = rail.spec;
      let rate = hypeUsd;
      let assetUsd: string | undefined;
      if (spec.method === "erc20-tx") {
        // Without a token price the other rails still work: leave this one out of the 402.
        const price = await (rail as NonNullable<FacilitatorRails["koly"]>).price.tokenUsd().catch(() => null);
        if (!price) continue;
        rate = assetUsd = price;
      }
      const amount = usdToBaseUnits(payUsd, rate, spec.decimals).toString();
      const req: Omit<PaymentRequirements, "extra"> & { extra: Omit<PaymentRequirements["extra"], "quote"> } = {
        scheme: "exact",
        network: spec.network,
        amount,
        asset: spec.method === "native-tx" ? NATIVE_ASSET : spec.token,
        payTo,
        maxTimeoutSeconds: ttl,
        extra: { assetTransferMethod: spec.method, name: spec.method === "erc20-tx" ? spec.symbol : "HYPE", decimals: spec.decimals },
      };
      const quote = {
        id: newQuoteId(),
        resource: charge.resource,
        priceUsd: charge.priceUsd,
        hypeUsd,
        ...(assetUsd ? { assetUsd } : {}),
        ...(discountBps && holder ? { discountBps, holder } : {}),
        issuedAt,
        expiresAt: issuedAt + ttl,
      };
      const full = { ...req, extra: { ...req.extra, quote: { ...quote, mac: "0x" as const } } } as PaymentRequirements;
      full.extra.quote.mac = sealQuote(this.key, quote, full);
      accepts.push(full);
    }
    return { x402Version: X402_VERSION, ...(error ? { error } : {}), resource: { url: charge.url, description: charge.description, mimeType: "application/json" }, accepts };
  }

  /** Checks the envelope and the quote: authentic, unexpired, unused, and for exactly this charge. No chain reads. */
  async checkEnvelope(payload: unknown, charge: Charge, opts: { allowPending?: boolean } = {}): Promise<PaymentCheck> {
    const p = payload as PaymentPayload | null;
    if (!p || typeof p !== "object" || !p.accepted || typeof p.accepted !== "object" || !p.payload) return { ok: false, reason: "invalid_payload" };
    if (p.x402Version !== X402_VERSION) return { ok: false, reason: "invalid_x402_version" };
    const req = p.accepted;
    if (req.scheme !== "exact") return { ok: false, reason: "invalid_scheme" };
    const rail = this.railFor(req.network, req.asset);
    if (!rail) return { ok: false, reason: "invalid_network" };
    const expectedMethod = rail.spec.method;
    const expectedAsset = rail.spec.method === "native-tx" ? NATIVE_ASSET : rail.spec.token;
    if (req.extra?.assetTransferMethod !== expectedMethod || req.extra?.decimals !== rail.spec.decimals || String(req.asset).toLowerCase() !== expectedAsset.toLowerCase()) {
      return { ok: false, reason: "invalid_payment_requirements" };
    }
    if (!quoteIsAuthentic(this.key, req)) return { ok: false, reason: "invalid_quote" };
    const q = req.extra.quote;
    if (q.resource !== charge.resource || q.priceUsd !== charge.priceUsd || req.payTo.toLowerCase() !== charge.payTo.toLowerCase()) {
      return { ok: false, reason: "invalid_quote", detail: "the quote is for another resource, price or recipient" };
    }
    // A hash proof is checked against the time its transfer was mined instead (see settleNativeTxHash).
    if (!isNativeTxHashPayload(p.payload) && Math.floor(this.nowMs() / 1000) >= q.expiresAt) return { ok: false, reason: "quote_expired" };
    const used = await this.opts.store.get(`quote:${q.id.toLowerCase()}`);
    if (used && opts.allowPending && used.status === "pending") return { ok: true, payload: p, requirements: req, pending: used };
    if (used) return { ok: false, reason: "quote_already_used" };
    return { ok: true, payload: p, requirements: req };
  }

  async verify(payload: unknown, charge: Charge): Promise<VerifyResult> {
    const env = await this.checkEnvelope(payload, charge);
    if (!env.ok) return { isValid: false, invalidReason: env.reason, detail: env.detail };
    const rail = this.railFor(env.requirements.network, env.requirements.asset)!;
    if (rail.kind === "evm" && isNativeTxHashPayload(env.payload.payload)) return { isValid: false, invalidReason: "invalid_payload", detail: "a transaction hash is checked when it is settled; call settle" };
    if (rail.kind === "evm") return verifyNativeTx(env.payload.payload, env.requirements, rail.spec as EvmRailSpec | TokenRailSpec, rail.client as EvmClient);
    return verifySpotSend(env.payload.payload, env.requirements, rail.spec as HyperCoreRailSpec, rail.api as HyperCoreApi, this.nowMs());
  }

  /** Verifies, claims and settles. Serve the call only when `success` is true. */
  async settle(payload: unknown, charge: Charge): Promise<SettleResult> {
    const env = await this.checkEnvelope(payload, charge, { allowPending: true });
    if (!env.ok) return { success: false, network: (payload as PaymentPayload | null)?.accepted?.network ?? "", transaction: "", errorReason: env.reason, detail: env.detail };
    const req = env.requirements;
    const rail = this.railFor(req.network, req.asset)!;
    const claimKeys = [`quote:${req.extra.quote.id.toLowerCase()}`];
    if (env.pending) return this.resume(env.payload, req, rail, env.pending, claimKeys, charge);
    if (rail.kind === "evm" && isNativeTxHashPayload(env.payload.payload)) {
      return settleNativeTxHash(env.payload.payload, req, rail.spec as EvmRailSpec | TokenRailSpec, rail.client as EvmClient, {
        store: this.opts.store,
        claimKeys,
        resource: charge.resource,
        receiptTimeoutMs: this.opts.receiptTimeoutMs,
        now: () => this.nowMs(),
      });
    }
    if (rail.kind === "evm") {
      return settleNativeTx(env.payload.payload, req, rail.spec as EvmRailSpec | TokenRailSpec, rail.client as EvmClient, {
        store: this.opts.store,
        claimKeys,
        resource: charge.resource,
        receiptTimeoutMs: this.opts.receiptTimeoutMs,
        now: () => this.nowMs(),
      });
    }
    return settleSpotSend(env.payload.payload, req, rail.spec as HyperCoreRailSpec, rail.api as HyperCoreApi, { store: this.opts.store, claimKeys, resource: charge.resource, now: () => this.nowMs() });
  }

  /** The same payment sent again after "settlement_pending": finish that settlement, never start a second one. */
  private async resume(payload: PaymentPayload, req: PaymentRequirements, rail: NonNullable<ReturnType<HypeFacilitator["railFor"]>>, record: PaymentRecord, claimKeys: string[], charge: Charge): Promise<SettleResult> {
    const id = req.extra.quote.id.toLowerCase();
    if (this.resuming.has(id)) return { success: false, network: req.network, transaction: record.transaction ?? "", errorReason: "settlement_pending", detail: "already being checked; try again shortly" };
    this.resuming.add(id);
    try {
      const opts = { store: this.opts.store, claimKeys, resource: charge.resource, receiptTimeoutMs: this.opts.receiptTimeoutMs, now: () => this.nowMs() };
      if (rail.kind === "evm") {
        if (isNativeTxHashPayload(payload.payload)) return { success: false, network: req.network, transaction: "", errorReason: "quote_already_used" };
        return await resumeNativeTx(payload.payload, req, rail.spec as EvmRailSpec | TokenRailSpec, rail.client as EvmClient, record, opts);
      }
      return await resumeSpotSend(payload.payload, req, rail.spec as HyperCoreRailSpec, rail.api as HyperCoreApi, record, opts);
    } finally {
      this.resuming.delete(id);
    }
  }
}

/** Human-readable amount of a requirement, e.g. "0.000322 HYPE" or "1520.4 KOLY". */
export function displayAmount(req: PaymentRequirements): string {
  return `${formatDecimal(BigInt(req.amount), req.extra.decimals)} ${req.extra.name || "HYPE"}`;
}

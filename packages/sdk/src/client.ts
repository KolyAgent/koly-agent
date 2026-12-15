import { createPublicClient, http, isAddress, type LocalAccount } from "viem";
import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  MAINNET_RAILS,
  MAX_DISCOUNT_BPS,
  NATIVE_ASSET,
  TESTNET_RAILS,
  decodeHeader,
  discountedUsd,
  encodeHeader,
  explorerTxUrl,
  formatDecimal,
  parseDecimal,
  parseDecimalLenient,
  pickRequirement,
  railOf,
  signNativeTxPayment,
  signSpotSendPayment,
  usdToBaseUnits,
  type PayerClient,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type HypeRailId,
  type RailSpec,
  type SettleResult,
} from "@kolyagent/pay";
import { hyperliquidPriceFeed, type PriceFeed } from "@kolyagent/pay";
import { memoryLedger, type SpendLedger, type SpendRecord } from "./ledger.ts";

/** The rails this client pays on. Koly also takes $KOLY, which this client does not pay in. */
type RailId = HypeRailId;

/** Header naming the wallet that will pay, so a $KOLY holder is quoted their discount. */
const HEADER_PAYER = "KOLY-PAYER";

/** The string without trailing slashes. A loop rather than /\/+$/, which backtracks on long runs of slashes. */
function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}

// ---------------------------------------------------------------------------------------------------------------
// Public types

export type KolyErrorCode =
  | "policy_exceeded" // the price is above the per-call cap, or today's spend would pass the daily cap
  | "price_deviation" // the quote's HYPE rate is too far from the live Hyperliquid price
  | "price_unavailable" // the live HYPE price could not be read, so the quote could not be checked
  | "quote_mismatch" // the requirement does not add up (amount, asset, decimals or recipient)
  | "payment_failed" // the seller refused the payment; nothing was charged
  | "payment_pending" // a payment was handed over but its outcome is unknown; it counts against the daily cap
  | "invalid_input" // the skill input was rejected (400); nothing was charged
  | "skill_failed" // the skill failed (free trial), or the server answered with an error
  | "no_rail" // no wallet, or no rail the wallet can pay on is offered
  | "not_found" // unknown skill
  | "trial_limit" // the free trial allowance is used up (429)
  | "http_error" // any other unexpected HTTP answer or network failure
  | "invalid_response"; // the server answered with something that is not the documented shape

export class KolyError extends Error {
  readonly code: KolyErrorCode;
  readonly details: Record<string, unknown>;
  readonly status: number | undefined;

  constructor(code: KolyErrorCode, message: string, details: Record<string, unknown> = {}, status?: number) {
    super(message);
    this.name = "KolyError";
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

export interface SkillInfo {
  id: string;
  name: string;
  summary: string;
  description: string;
  priceUsd: string;
  inputSchema?: Record<string, unknown>;
  example?: unknown;
  endpoint?: string;
}

export interface AgentInfo {
  id: string;
  name: string;
  tagline?: string;
  description?: string;
  skills: SkillInfo[];
}

export interface Catalog {
  agents: AgentInfo[];
  rails: { id: RailId; network: string; label: string }[];
  hypeUsd?: string;
}

/** A skill with the agent that offers it. */
export interface SkillEntry extends SkillInfo {
  agent: { id: string; name: string };
}

export interface SearchHit extends SkillEntry {
  score: number;
}

export interface SpendingPolicy {
  /** Largest dollar price accepted for one call. Default "0.10". */
  maxUsdPerCall?: string;
  /** Largest total spend per UTC day. Default "2". */
  maxUsdPerDay?: string;
  /** Largest accepted gap, in percent, between the quote's HYPE rate and the live Hyperliquid price. Default 3. */
  maxPriceDeviationPct?: number;
}

export interface PaymentInfo {
  rail: RailId;
  network: string;
  /** EVM transaction hash or HyperCore ledger hash (may be empty when Hyperliquid did not report it in time). */
  transaction: string;
  /** Base units (wei on the EVM rails, 8 decimals on HyperCore). */
  amount: string;
  payer?: string;
  explorer: string | null;
}

export interface RunInfo {
  skill: string;
  ms?: number;
}

export interface CallSuccess<O = unknown> {
  ok: true;
  output: O;
  run: RunInfo;
  /** Null when the skill answered without asking for payment. */
  payment: PaymentInfo | null;
  paidUsd: string;
  paidHype: string;
}

export interface Refund {
  status: "sent" | "queued" | string;
  transaction?: string;
}

/** The skill failed after the payment settled (502). The same amount goes back to the payer on the same rail. */
export interface CallFailure {
  ok: false;
  error: { code: "skill_failed"; message: string; upstream?: unknown };
  run: RunInfo;
  payment: PaymentInfo | null;
  refund: Refund | null;
  paidUsd: string;
  paidHype: string;
}

export type CallResult<O = unknown> = CallSuccess<O> | CallFailure;

export interface CallOptions {
  /** Lower per-call cap for this call only. The policy's cap still applies. */
  maxUsd?: string;
  /** Pay on this rail only. */
  rail?: RailId;
}

export interface TryResult<O = unknown> {
  ok: true;
  output: O;
  run: RunInfo;
}

export interface PaymentEvent {
  skill: string;
  status: "settled" | "unconfirmed";
  rail: RailId;
  network: string;
  transaction: string;
  amount: string;
  paidHype: string;
  paidUsd: string;
  payer?: string;
  explorer: string | null;
  /** Set when the skill failed after the payment settled. */
  refund?: Refund | null;
}

export interface SpendingSummary {
  /** UTC day the totals are for, YYYY-MM-DD. */
  day: string;
  spentTodayUsd: string;
  remainingTodayUsd: string;
  maxUsdPerCall: string;
  maxUsdPerDay: string;
  maxPriceDeviationPct: number;
  /** Payments made today (settled or unconfirmed). */
  paymentsToday: number;
  wallet: string | null;
  rails: RailId[];
}

export interface KolyOptions {
  /** Default "https://kolyagent.com". */
  baseUrl?: string;
  /** The agent's wallet. Without one only free endpoints work. Use a dedicated wallet with a small balance. */
  account?: LocalAccount;
  /** Rails in order of preference. Default hypercore, elysium, hyperevm (those the account can pay on). */
  rails?: RailId[];
  /** JSON-RPC URLs for the EVM rails. Default: the chains' public RPCs. */
  rpc?: { elysium?: string; hyperevm?: string };
  /** Mainnet (default) or testnet rails. Requirements for the other set are ignored. */
  network?: "mainnet" | "testnet";
  policy?: SpendingPolicy;
  fetch?: typeof fetch;
  /** Live HYPE price used to check quotes. Default: Hyperliquid's own order books. */
  priceFeed?: PriceFeed;
  /** Ready-made chain clients for the EVM rails (tests, custom transports). Take precedence over `rpc`. */
  clients?: { elysium?: PayerClient; hyperevm?: PayerClient };
  /** Where spending is recorded. Default: in memory. */
  ledger?: SpendLedger;
  onPayment?: (event: PaymentEvent) => void;
  /** Retries of the same payment header while a settlement is pending. Default 5 attempts in all, from 1 s, doubling, up to 8 s. */
  retry?: { attempts?: number; baseDelayMs?: number; maxDelayMs?: number };
  /** Per-request timeout. Default 180 seconds (a settlement can wait for a block). */
  timeoutMs?: number;
  /**
   * Send the wallet address with each paid call (KOLY-PAYER header) so a wallet holding $KOLY is quoted its holder
   * discount. The payment shows the address anyway. Default true.
   */
  holderDiscount?: boolean;
  now?: () => number;
}

// ---------------------------------------------------------------------------------------------------------------

const USD_DECIMALS = 18;
const DAY_MS = 86_400_000;
const DEFAULT_RAILS: RailId[] = ["hypercore", "elysium", "hyperevm"];
const ALL_RAILS: readonly RailId[] = ["elysium", "hyperevm", "hypercore"];
const SKILL_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

interface HttpAnswer {
  status: number;
  headers: Headers;
  body: unknown;
  text: string;
}

type Submitted =
  | { kind: "ok"; answer: HttpAnswer }
  | { kind: "skill_failed"; answer: HttpAnswer }
  | { kind: "refused"; reason: string; detail?: string; required: PaymentRequired | null; answer: HttpAnswer }
  | { kind: "invalid_input"; answer: HttpAnswer }
  | { kind: "unknown"; reason: string; detail?: string; transaction?: string };

function usd(value: string, what: string): bigint {
  try {
    return parseDecimal(value, USD_DECIMALS);
  } catch {
    throw new KolyError("invalid_response", `${what} is not a dollar amount: ${JSON.stringify(value)}`);
  }
}

function fmtUsd(units: bigint): string {
  return formatDecimal(units < 0n ? 0n : units, USD_DECIMALS);
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function errorOf(body: unknown): { code?: string; message?: string; issues?: unknown } {
  if (isObject(body) && isObject(body.error)) return body.error as { code?: string; message?: string; issues?: unknown };
  if (isObject(body) && typeof body.error === "string") return { code: body.error, message: typeof body.message === "string" ? body.message : undefined };
  return {};
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

export class Koly {
  readonly baseUrl: string;
  readonly network: "mainnet" | "testnet";
  private readonly account: LocalAccount | undefined;
  private readonly specs: Record<RailId, RailSpec>;
  private readonly preferred: RailId[];
  private readonly rpc: { elysium?: string; hyperevm?: string };
  private readonly chainClients: Partial<Record<"elysium" | "hyperevm", PayerClient>>;
  private readonly fetchImpl: typeof fetch;
  private readonly priceFeed: PriceFeed;
  private readonly ledger: SpendLedger;
  private readonly records: SpendRecord[];
  private readonly listeners = new Set<(e: PaymentEvent) => void>();
  private readonly maxPerCall: bigint;
  private readonly maxPerDay: bigint;
  private readonly maxDeviationPct: number;
  private readonly retryAttempts: number;
  private readonly retryBase: number;
  private readonly retryMax: number;
  private readonly timeoutMs: number;
  private readonly payerHeader: Record<string, string>;
  private readonly now: () => number;
  private reserved = 0n;
  private catalogCache: { at: number; value: Catalog } | null = null;

  constructor(options: KolyOptions = {}) {
    this.baseUrl = trimTrailingSlashes(options.baseUrl ?? "https://kolyagent.com");
    this.network = options.network ?? "mainnet";
    this.account = options.account;
    this.specs = this.network === "mainnet" ? MAINNET_RAILS : TESTNET_RAILS;
    this.rpc = options.rpc ?? {};
    this.chainClients = { ...options.clients };
    const f = options.fetch ?? globalThis.fetch;
    this.fetchImpl = ((input: string | URL | Request, init?: RequestInit) => f(input, init)) as typeof fetch;
    this.priceFeed = options.priceFeed ?? hyperliquidPriceFeed({ apiUrl: this.network === "mainnet" ? "https://api.hyperliquid.xyz" : "https://api.hyperliquid-testnet.xyz", fetch: this.fetchImpl });
    this.ledger = options.ledger ?? memoryLedger();
    this.records = this.ledger.load();
    this.now = options.now ?? Date.now;
    if (options.onPayment) this.listeners.add(options.onPayment);

    const policy = options.policy ?? {};
    const perCall = policy.maxUsdPerCall ?? "0.10";
    const perDay = policy.maxUsdPerDay ?? "2";
    try {
      this.maxPerCall = parseDecimal(perCall, USD_DECIMALS);
      this.maxPerDay = parseDecimal(perDay, USD_DECIMALS);
    } catch {
      throw new KolyError("invalid_input", `Spending limits must be decimal dollar amounts, got ${JSON.stringify(perCall)} and ${JSON.stringify(perDay)}`);
    }
    this.maxDeviationPct = policy.maxPriceDeviationPct ?? 3;
    if (!Number.isFinite(this.maxDeviationPct) || this.maxDeviationPct < 0) throw new KolyError("invalid_input", "maxPriceDeviationPct must be a non-negative number");

    const usable = (r: RailId) => this.canPayOn(r);
    const order = options.rails ?? DEFAULT_RAILS;
    for (const r of order) if (!ALL_RAILS.includes(r)) throw new KolyError("invalid_input", `Unknown rail ${JSON.stringify(r)}; use elysium, hyperevm or hypercore`);
    this.preferred = [...new Set(order)].filter(usable);

    this.retryAttempts = Math.max(1, options.retry?.attempts ?? 5);
    this.retryBase = options.retry?.baseDelayMs ?? 1_000;
    this.retryMax = options.retry?.maxDelayMs ?? 8_000;
    this.timeoutMs = options.timeoutMs ?? 180_000;
    this.payerHeader = this.account && options.holderDiscount !== false ? { [HEADER_PAYER]: this.account.address } : {};
  }

  /** The wallet address, or null without a wallet. */
  get address(): string | null {
    return this.account?.address ?? null;
  }

  /** Rails this client pays on, in order of preference. Empty without a wallet. */
  get rails(): RailId[] {
    return this.preferred.slice();
  }

  get policy(): Required<SpendingPolicy> {
    return { maxUsdPerCall: fmtUsd(this.maxPerCall), maxUsdPerDay: fmtUsd(this.maxPerDay), maxPriceDeviationPct: this.maxDeviationPct };
  }

  private canPayOn(rail: RailId): boolean {
    const a = this.account;
    if (!a) return false;
    if (rail === "hypercore") return typeof a.signTypedData === "function";
    return typeof a.signTransaction === "function";
  }

  /** Subscribes to payments. Returns a function that unsubscribes. */
  on(event: "payment", listener: (e: PaymentEvent) => void): () => void {
    if (event !== "payment") throw new KolyError("invalid_input", `Unknown event ${JSON.stringify(event)}`);
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // -------------------------------------------------------------------------------------------------------------
  // Spending

  private todayUnits(): { units: bigint; count: number } {
    const day = Math.floor(this.now() / DAY_MS);
    let units = 0n;
    let count = 0;
    for (const r of this.records) {
      if (Math.floor(r.at / DAY_MS) !== day) continue;
      try {
        units += parseDecimal(r.usd, USD_DECIMALS);
        count++;
      } catch {
        // A malformed record cannot be counted; it is ignored.
      }
    }
    return { units, count };
  }

  /** Dollars spent today (UTC), as a decimal string. Counts settled payments and payments whose outcome is unknown. */
  spentToday(): string {
    return fmtUsd(this.todayUnits().units);
  }

  spending(): SpendingSummary {
    const { units, count } = this.todayUnits();
    return {
      day: utcDay(this.now()),
      spentTodayUsd: fmtUsd(units),
      remainingTodayUsd: fmtUsd(this.maxPerDay - units - this.reserved),
      maxUsdPerCall: fmtUsd(this.maxPerCall),
      maxUsdPerDay: fmtUsd(this.maxPerDay),
      maxPriceDeviationPct: this.maxDeviationPct,
      paymentsToday: count,
      wallet: this.address,
      rails: this.rails,
    };
  }

  private record(r: SpendRecord): void {
    this.records.push(r);
    try {
      this.ledger.append(r);
    } catch {
      // The in-memory record still counts against today's cap.
    }
  }

  private emit(e: PaymentEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        // A listener's failure never changes the outcome of a call.
      }
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // HTTP

  private async request(method: "GET" | "POST", path: string, body?: string, headers: Record<string, string> = {}): Promise<HttpAnswer> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: { accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new KolyError("http_error", `Request to ${path} failed: ${(e as Error).message}`, { path, cause: (e as Error).message });
    }
    const text = await res.text().catch(() => "");
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, headers: res.headers, body: parsed, text };
  }

  private httpError(answer: HttpAnswer, path: string): KolyError {
    const err = errorOf(answer.body);
    if (answer.status === 404) return new KolyError("not_found", err.message ?? `Not found: ${path}`, { path, error: err }, 404);
    return new KolyError("http_error", err.message ?? `Unexpected HTTP ${answer.status} from ${path}`, { path, error: err, body: answer.body ?? answer.text.slice(0, 500) }, answer.status);
  }

  private invalidInput(answer: HttpAnswer, skillId: string): KolyError {
    const err = errorOf(answer.body);
    return new KolyError("invalid_input", err.message ?? `Invalid input for ${skillId}`, { skill: skillId, issues: Array.isArray(err.issues) ? err.issues : [], charged: false }, 400);
  }

  private static skillPath(kind: "skills" | "try", skillId: string): string {
    const parts = typeof skillId === "string" ? skillId.split("/") : [];
    if (parts.length !== 2 || !parts.every((p) => SKILL_SEGMENT.test(p))) {
      throw new KolyError("invalid_input", `A skill id looks like "agent/skill", got ${JSON.stringify(skillId)}`);
    }
    return `/api/v1/${kind}/${parts.map(encodeURIComponent).join("/")}`;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Discovery

  /** The full catalog, fetched fresh. */
  async catalog(): Promise<Catalog> {
    const path = "/api/v1/catalog";
    const answer = await this.request("GET", path);
    if (answer.status !== 200) throw this.httpError(answer, path);
    const body = answer.body as Catalog | null;
    if (!isObject(body) || !Array.isArray(body.agents)) throw new KolyError("invalid_response", "The catalog has no agents list", { body: answer.text.slice(0, 500) });
    this.catalogCache = { at: this.now(), value: body };
    return body;
  }

  private async cachedCatalog(): Promise<Catalog> {
    if (this.catalogCache && this.now() - this.catalogCache.at < 60_000) return this.catalogCache.value;
    return this.catalog();
  }

  /** Every skill, with its agent. */
  async skills(): Promise<SkillEntry[]> {
    const cat = await this.cachedCatalog();
    const out: SkillEntry[] = [];
    for (const a of cat.agents) for (const s of a.skills ?? []) out.push({ ...s, agent: { id: a.id, name: a.name } });
    return out;
  }

  /** One skill by id ("agent/skill"). Throws not_found. */
  async skill(id: string): Promise<SkillEntry> {
    const hit = (await this.skills()).find((s) => s.id === id);
    if (!hit) throw new KolyError("not_found", `No skill ${JSON.stringify(id)} in the catalog`, { skill: id });
    return hit;
  }

  /**
   * Skills matching a free-text query, best first. Words in the id and name weigh most, then the summary, then the
   * description and the agent. An empty query lists every skill, cheapest first.
   */
  async search(query: string, options: { maxUsd?: string; limit?: number } = {}): Promise<SearchHit[]> {
    const cap = options.maxUsd !== undefined ? usd(options.maxUsd, "maxUsd") : null;
    const terms = [...new Set(words(query ?? ""))];
    const phrase = (query ?? "").trim().toLowerCase();
    const hits: SearchHit[] = [];
    for (const s of await this.skills()) {
      let price: bigint;
      try {
        price = parseDecimal(s.priceUsd, USD_DECIMALS);
      } catch {
        continue;
      }
      if (cap !== null && price > cap) continue;
      let score = 0;
      if (terms.length > 0) {
        const fields: [string[], number][] = [
          [words(s.id), 4],
          [words(s.name), 4],
          [words(s.summary ?? ""), 2],
          [words(s.description ?? ""), 1],
          [words(`${s.agent.id} ${s.agent.name}`), 1],
        ];
        for (const t of terms) {
          for (const [ws, weight] of fields) {
            if (ws.includes(t)) score += weight;
            else if (t.length >= 3 && ws.some((w) => w.startsWith(t))) score += weight / 2;
          }
        }
        if (phrase.length > 2 && `${s.name} ${s.summary}`.toLowerCase().includes(phrase)) score += 3;
        if (score === 0) continue;
      }
      hits.push({ ...s, score });
    }
    hits.sort((a, b) => b.score - a.score || Number(parseDecimal(a.priceUsd, USD_DECIMALS) - parseDecimal(b.priceUsd, USD_DECIMALS)) || a.id.localeCompare(b.id));
    return options.limit !== undefined ? hits.slice(0, Math.max(0, options.limit)) : hits;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Free trial

  /** Runs a skill on the free trial endpoint: the same rules as a paid call, a few runs per day. Nothing is paid. */
  async try<O = unknown>(skillId: string, input: unknown): Promise<TryResult<O>> {
    const path = Koly.skillPath("try", skillId);
    const answer = await this.request("POST", path, JSON.stringify(input ?? {}));
    if (answer.status === 400) throw this.invalidInput(answer, skillId);
    if (answer.status === 429) throw new KolyError("trial_limit", errorOf(answer.body).message ?? "The free trial allowance for today is used up", { skill: skillId }, 429);
    if (answer.status === 200 && isObject(answer.body) && answer.body.ok === true) {
      return { ok: true, output: answer.body.output as O, run: this.runInfo(skillId, answer.body) };
    }
    if (answer.status >= 500 || (isObject(answer.body) && answer.body.ok === false)) {
      const err = errorOf(answer.body);
      throw new KolyError("skill_failed", err.message ?? `The skill ${skillId} failed`, { skill: skillId, error: err }, answer.status);
    }
    throw this.httpError(answer, path);
  }

  private runInfo(skillId: string, body: Record<string, unknown>): RunInfo {
    const run: RunInfo = { skill: typeof body.skill === "string" ? body.skill : skillId };
    if (typeof body.ms === "number") run.ms = body.ms;
    return run;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Paid calls

  private decodeRequired(answer: HttpAnswer): PaymentRequired | null {
    const fromBody = answer.body as PaymentRequired | null;
    const candidate = isObject(fromBody) && Array.isArray(fromBody.accepts) ? fromBody : decodeHeader<PaymentRequired>(answer.headers.get(HEADER_PAYMENT_REQUIRED));
    if (!isObject(candidate) || !Array.isArray(candidate.accepts)) return null;
    return candidate;
  }

  private specFor(req: PaymentRequirements): RailSpec | null {
    const rail = railOf(req);
    if (!rail || rail === "koly") return null;
    const spec = this.specs[rail];
    return spec.network === req.network ? spec : null;
  }

  /** Requirements on this client's network set and on the given rails only. */
  private offered(required: PaymentRequired, rails: RailId[]): PaymentRequired {
    return { ...required, accepts: required.accepts.filter((a) => isObject(a) && this.specFor(a) !== null && rails.includes(railOf(a) as RailId)) };
  }

  /**
   * The spending policy, checked before anything is signed: (a) the dollar price against the per-call and daily caps,
   * (b) the quote's HYPE rate against the live Hyperliquid price, (c) the HYPE amount against the dollar price at the
   * quoted rate. A quote with a holder discount must name this wallet; the caps and the amount then use the
   * discounted price. Returns that price as a decimal string and in 18-decimal dollar units.
   */
  private async checkQuote(req: PaymentRequirements, spec: RailSpec, skillId: string, maxUsd: bigint | null): Promise<{ payUsd: string; price: bigint }> {
    const quote = req.extra?.quote;
    if (!isObject(quote) || typeof quote.priceUsd !== "string" || typeof quote.hypeUsd !== "string") {
      throw new KolyError("quote_mismatch", "The payment requirement carries no readable quote", { skill: skillId, network: req.network });
    }
    let payUsd = quote.priceUsd;
    if (quote.discountBps !== undefined || quote.holder !== undefined) {
      const bps = quote.discountBps;
      if (typeof bps !== "number" || !Number.isInteger(bps) || bps <= 0 || bps > MAX_DISCOUNT_BPS) {
        throw new KolyError("quote_mismatch", `The quoted holder discount ${JSON.stringify(bps)} is not a valid number of basis points`, { skill: skillId });
      }
      if (typeof quote.holder !== "string" || quote.holder.toLowerCase() !== this.account?.address.toLowerCase()) {
        throw new KolyError("quote_mismatch", "The quote's holder discount is for another wallet", { skill: skillId, holder: quote.holder });
      }
      payUsd = discountedUsd(quote.priceUsd, bps);
    }
    let price: bigint;
    try {
      price = parseDecimal(payUsd, USD_DECIMALS);
    } catch {
      throw new KolyError("quote_mismatch", `The quoted price ${JSON.stringify(quote.priceUsd)} is not a dollar amount`, { skill: skillId });
    }

    // (a) caps
    const perCall = maxUsd !== null && maxUsd < this.maxPerCall ? maxUsd : this.maxPerCall;
    if (price > perCall) {
      throw new KolyError("policy_exceeded", `${skillId} costs $${payUsd}, above the per-call limit of $${fmtUsd(perCall)}`, {
        limit: "per_call",
        skill: skillId,
        priceUsd: payUsd,
        maxUsdPerCall: fmtUsd(perCall),
      });
    }
    const today = this.todayUnits().units;
    if (today + this.reserved + price > this.maxPerDay) {
      throw new KolyError("policy_exceeded", `${skillId} costs $${payUsd}; with $${fmtUsd(today + this.reserved)} spent today that passes the daily limit of $${fmtUsd(this.maxPerDay)}`, {
        limit: "per_day",
        skill: skillId,
        priceUsd: payUsd,
        spentTodayUsd: fmtUsd(today),
        inFlightUsd: fmtUsd(this.reserved),
        maxUsdPerDay: fmtUsd(this.maxPerDay),
      });
    }

    // (b) the quoted HYPE rate against our own live price
    let quoted: number;
    try {
      quoted = Number(formatDecimal(parseDecimalLenient(quote.hypeUsd, 18), 18));
    } catch {
      throw new KolyError("quote_mismatch", `The quoted HYPE rate ${JSON.stringify(quote.hypeUsd)} is not a number`, { skill: skillId });
    }
    let live: number;
    try {
      live = Number(await this.priceFeed.hypeUsd());
    } catch (e) {
      throw new KolyError("price_unavailable", `Could not read the live HYPE price to check the quote: ${(e as Error).message}`, { skill: skillId });
    }
    if (!(live > 0) || !(quoted > 0)) throw new KolyError("price_unavailable", "No usable HYPE price to check the quote against", { skill: skillId, live, quoted });
    const deviationPct = (Math.abs(quoted - live) / live) * 100;
    if (!(deviationPct <= this.maxDeviationPct)) {
      throw new KolyError("price_deviation", `The quote values HYPE at $${quote.hypeUsd}, ${deviationPct.toFixed(2)}% away from the live price of $${live}; the limit is ${this.maxDeviationPct}%`, {
        skill: skillId,
        quotedHypeUsd: quote.hypeUsd,
        liveHypeUsd: String(live),
        deviationPct: Number(deviationPct.toFixed(4)),
        maxPriceDeviationPct: this.maxDeviationPct,
      });
    }

    // (c) the requirement itself
    const mismatch = (why: string, extra: Record<string, unknown> = {}) => new KolyError("quote_mismatch", `Refusing to pay ${skillId}: ${why}`, { skill: skillId, network: req.network, ...extra });
    if (req.scheme !== "exact") throw mismatch(`unsupported scheme ${JSON.stringify(req.scheme)}`);
    if (req.extra.assetTransferMethod !== spec.method) throw mismatch(`transfer method ${JSON.stringify(req.extra.assetTransferMethod)} does not match the rail`);
    if (req.extra.decimals !== spec.decimals) throw mismatch(`decimals ${req.extra.decimals} do not match the rail (${spec.decimals})`);
    const asset = spec.method === "native-tx" ? NATIVE_ASSET : spec.token;
    if (typeof req.asset !== "string" || req.asset.toLowerCase() !== asset.toLowerCase()) throw mismatch(`asset ${JSON.stringify(req.asset)} is not HYPE`);
    if (typeof req.payTo !== "string" || !isAddress(req.payTo, { strict: false })) throw mismatch("the recipient is not an address");
    let amount: bigint;
    try {
      amount = BigInt(req.amount);
    } catch {
      throw mismatch(`amount ${JSON.stringify(req.amount)} is not an integer`);
    }
    const expected = usdToBaseUnits(payUsd, quote.hypeUsd, spec.decimals);
    if (amount !== expected) {
      throw mismatch(`the amount ${amount} is not $${payUsd} at $${quote.hypeUsd} per HYPE (expected ${expected})`, { amount: String(amount), expected: String(expected) });
    }
    return { payUsd, price };
  }

  private chainClient(rail: "elysium" | "hyperevm"): PayerClient {
    const existing = this.chainClients[rail];
    if (existing) return existing;
    const spec = this.specs[rail];
    if (spec.method !== "native-tx") throw new KolyError("no_rail", `${rail} is not an EVM rail`);
    const client = createPublicClient({ chain: spec.chain, transport: http(this.rpc[rail]) }) as unknown as PayerClient;
    this.chainClients[rail] = client;
    return client;
  }

  private async sign(req: PaymentRequirements, rail: RailId, skillId: string): Promise<PaymentPayload> {
    const account = this.account!;
    try {
      // Hyperliquid uses the signing time as the nonce: always the real clock.
      if (rail === "hypercore") return await signSpotSendPayment(req, account);
      return await signNativeTxPayment(req, account, this.chainClient(rail));
    } catch (e) {
      if (e instanceof KolyError) throw e;
      throw new KolyError("payment_failed", `Could not sign the payment on ${rail}: ${(e as Error).message}`, { skill: skillId, rail, charged: false });
    }
  }

  private sleep(attempt: number): Promise<void> {
    const ms = Math.min(this.retryMax, this.retryBase * 2 ** (attempt - 1));
    return new Promise((r) => setTimeout(r, ms));
  }

  /** Sends the paid request, resending the same header while the settlement is pending or the network fails. */
  private async submit(path: string, body: string, payload: PaymentPayload): Promise<Submitted> {
    const header = encodeHeader(payload);
    let last: { reason: string; detail?: string; transaction?: string } = { reason: "no_answer" };
    for (let attempt = 0; attempt < this.retryAttempts; attempt++) {
      if (attempt > 0) await this.sleep(attempt);
      let answer: HttpAnswer;
      try {
        answer = await this.request("POST", path, body, { ...this.payerHeader, [HEADER_PAYMENT_SIGNATURE]: header });
      } catch (e) {
        last = { reason: "network_error", detail: (e as Error).message };
        continue;
      }
      if (answer.status === 200) return { kind: "ok", answer };
      if (answer.status === 502) return { kind: "skill_failed", answer };
      if (answer.status === 400) return { kind: "invalid_input", answer };
      if (answer.status === 402) {
        const required = this.decodeRequired(answer);
        const settle = decodeHeader<SettleResult>(answer.headers.get(HEADER_PAYMENT_RESPONSE));
        const reason = (isObject(answer.body) && typeof answer.body.error === "string" ? answer.body.error : undefined) ?? required?.error ?? settle?.errorReason ?? "payment_required";
        const detail = settle?.detail;
        if (reason === "settlement_pending") {
          last = { reason, detail, transaction: settle?.transaction || last.transaction };
          continue;
        }
        // After an earlier attempt that may have gone through, "already used" means the outcome is unknown, not refused.
        if (attempt > 0 && (reason === "quote_already_used" || reason === "payment_already_used")) return { kind: "unknown", reason, detail, transaction: last.transaction };
        return { kind: "refused", reason, detail, required, answer };
      }
      // Any other answer (a 5xx, a proxy error): the payment may or may not have been settled; resending the same
      // single-use header is safe.
      last = { reason: `http_${answer.status}`, detail: errorOf(answer.body).message };
    }
    return { kind: "unknown", ...last };
  }

  private paymentInfo(rail: RailId, req: PaymentRequirements, answer: HttpAnswer): PaymentInfo {
    const spec = this.specs[rail];
    const fromBody = isObject(answer.body) && isObject(answer.body.payment) ? (answer.body.payment as Record<string, unknown>) : {};
    const settle = decodeHeader<SettleResult>(answer.headers.get(HEADER_PAYMENT_RESPONSE));
    const transaction = String(fromBody.transaction ?? settle?.transaction ?? "");
    const explorer = typeof fromBody.explorer === "string" ? fromBody.explorer : explorerTxUrl(spec, transaction);
    const payer = (typeof fromBody.payer === "string" ? fromBody.payer : settle?.payer) ?? this.account?.address;
    return { rail, network: req.network, transaction, amount: req.amount, ...(payer ? { payer } : {}), explorer };
  }

  /**
   * Calls a paid skill. Pays on the preferred rail after the spending policy accepts the quote; refusals happen
   * before anything is signed. Returns `ok: false` with the refund when the skill fails after the payment settled.
   */
  async call<O = unknown>(skillId: string, input: unknown, options: CallOptions = {}): Promise<CallResult<O>> {
    const path = Koly.skillPath("skills", skillId);
    const maxUsd = options.maxUsd !== undefined ? usd(options.maxUsd, "maxUsd") : null;
    const body = JSON.stringify(input ?? {});

    const first = await this.request("POST", path, body, this.payerHeader);
    if (first.status === 400) throw this.invalidInput(first, skillId);
    if (first.status === 200 && isObject(first.body)) {
      return { ok: true, output: first.body.output as O, run: this.runInfo(skillId, first.body), payment: null, paidUsd: "0", paidHype: "0" };
    }
    if (first.status !== 402) throw this.httpError(first, path);
    let required = this.decodeRequired(first);
    if (!required) throw new KolyError("invalid_response", "The 402 answer carries no payment requirements", { skill: skillId });

    let rails: RailId[];
    if (options.rail) {
      if (!this.preferred.includes(options.rail)) {
        throw new KolyError("no_rail", this.account ? `This wallet cannot pay on ${options.rail} with the current configuration` : "No wallet configured: only free endpoints work", { rail: options.rail, rails: this.rails });
      }
      rails = [options.rail];
    } else {
      rails = this.preferred.slice();
    }
    if (rails.length === 0) throw new KolyError("no_rail", "No wallet configured: only free endpoints work (set an account to pay for calls)", { skill: skillId });

    const tried = new Set<RailId>();
    let refreshed = false;
    for (;;) {
      const remaining = rails.filter((r) => !tried.has(r));
      const req = pickRequirement(this.offered(required, remaining), remaining);
      if (!req) {
        throw new KolyError("no_rail", `${skillId} offers no payment on the rails this wallet uses (${remaining.join(", ") || rails.join(", ")})`, {
          skill: skillId,
          offered: required.accepts.map((a) => a?.network),
          rails,
        });
      }
      const rail = railOf(req) as RailId;
      const { payUsd: paidUsd, price } = await this.checkQuote(req, this.specs[rail], skillId, maxUsd);
      const paidHype = formatDecimal(BigInt(req.amount), req.extra.decimals);

      this.reserved += price;
      let outcome: Submitted;
      try {
        const payload = await this.sign(req, rail, skillId);
        outcome = await this.submit(path, body, payload);
      } finally {
        this.reserved -= price;
      }

      if (outcome.kind === "ok" || outcome.kind === "skill_failed") {
        const payment = this.paymentInfo(rail, req, outcome.answer);
        const resBody = isObject(outcome.answer.body) ? outcome.answer.body : {};
        const refund = outcome.kind === "skill_failed" && isObject(resBody.refund) ? (resBody.refund as unknown as Refund) : null;
        this.record({ at: this.now(), skill: skillId, usd: paidUsd, hype: paidHype, network: req.network, transaction: payment.transaction, status: "settled" });
        this.emit({ skill: skillId, status: "settled", rail, network: req.network, transaction: payment.transaction, amount: req.amount, paidHype, paidUsd, payer: payment.payer, explorer: payment.explorer, ...(outcome.kind === "skill_failed" ? { refund } : {}) });
        if (outcome.kind === "ok") return { ok: true, output: resBody.output as O, run: this.runInfo(skillId, resBody), payment, paidUsd, paidHype };
        const err = errorOf(resBody);
        return { ok: false, error: { code: "skill_failed", message: err.message ?? `The skill ${skillId} failed after the payment settled`, upstream: resBody.error }, run: this.runInfo(skillId, resBody), payment, refund, paidUsd, paidHype };
      }

      if (outcome.kind === "invalid_input") throw this.invalidInput(outcome.answer, skillId);

      if (outcome.kind === "unknown") {
        const spec = this.specs[rail];
        this.record({ at: this.now(), skill: skillId, usd: paidUsd, hype: paidHype, network: req.network, transaction: outcome.transaction ?? "", status: "unconfirmed" });
        this.emit({ skill: skillId, status: "unconfirmed", rail, network: req.network, transaction: outcome.transaction ?? "", amount: req.amount, paidHype, paidUsd, payer: this.account?.address, explorer: outcome.transaction ? explorerTxUrl(spec, outcome.transaction) : null });
        throw new KolyError("payment_pending", `The payment for ${skillId} was handed over but not confirmed (${outcome.reason}); it counts against today's limit. Check the transaction before paying again.`, {
          skill: skillId,
          rail,
          network: req.network,
          reason: outcome.reason,
          detail: outcome.detail,
          transaction: outcome.transaction,
          paidUsd,
          paidHype,
        });
      }

      // Refused: nothing was charged.
      if (outcome.required) required = outcome.required;
      if (outcome.reason === "quote_expired" && !refreshed) {
        refreshed = true;
        continue;
      }
      if (outcome.reason === "insufficient_funds" && !options.rail) {
        tried.add(rail);
        if (rails.some((r) => !tried.has(r))) continue;
      }
      throw new KolyError("payment_failed", `The payment for ${skillId} on ${rail} was refused: ${outcome.reason}${outcome.detail ? ` (${outcome.detail})` : ""}`, {
        skill: skillId,
        rail,
        network: req.network,
        reason: outcome.reason,
        detail: outcome.detail,
        charged: false,
        triedRails: [...tried, rail].filter((r, i, a) => a.indexOf(r) === i),
      }, 402);
    }
  }
}

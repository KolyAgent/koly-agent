import { createHash } from "node:crypto";
import { getAddress, isAddress, type Address } from "viem";
import {
  decodeHeader,
  encodeHeader,
  explorerTxUrl,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  MAINNET_RAILS,
  NATIVE_ASSET,
  TESTNET_RAILS,
  type PaymentPayload,
  type RailId,
  type RailSpec,
  type SettleResult,
} from "@kolyagent/pay";
import type { Charge, HypeFacilitator, MemoryStore, PriceFeed } from "@kolyagent/pay/server";
import { inputJsonSchema, runSkill, type AgentDef, type RuntimeDeps, type SkillDef } from "@kolyagent/skills";
import type { ServerConfig } from "./config.ts";
import type { GovernanceStore } from "./governance.ts";
import type { TokenService } from "./token.ts";
import type { Refunder, RefundResult } from "./refunds.ts";
import { clientIp, type FailureLimiter, type ResultCache, type TrialLimiter } from "./limits.ts";

// The HTTP API of docs/API.md, on web-standard Request/Response so the same code runs under Next route handlers and
// in plain Node tests.

export interface App {
  config: ServerConfig;
  agents: readonly AgentDef[];
  facilitator: HypeFacilitator | null;
  priceFeed: PriceFeed;
  deps: AppDeps;
  refunder: Refunder;
  trial: TrialLimiter;
  results: ResultCache;
  /** Identical paid requests arriving together share one settlement and one run. */
  inFlight: Map<string, Promise<Stored>>;
  /** The payment record the facilitator writes to; read by the owner's summary. Null when nothing records payments. */
  payments: MemoryStore | null;
  /** Failed owner-token attempts per client. */
  ownerGuard: FailureLimiter;
  /** $KOLY: balances, holder tiers, buybacks. Null while no token is set. */
  token: TokenService | null;
  governance: GovernanceStore;
}

/** Header naming the address that will pay, so the 402 can carry its $KOLY holder discount. */
export const HEADER_PAYER = "KOLY-PAYER";

/** What a skill run needs from the server: the network, the chain clients and any third-party keys. */
export type AppDeps = RuntimeDeps;

/** Runs a skill. Free runs get no third-party keys, so sources that need one are skipped. */
function run(app: App, skill: SkillDef, input: unknown, opts: { free?: boolean } = {}) {
  const deps = opts.free ? { ...app.deps, keys: {} } : app.deps;
  return runSkill(skill, input, deps);
}

interface Stored {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

const MAX_BODY = 64 * 1024;
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": `content-type, ${HEADER_PAYMENT_SIGNATURE}, KOLY-PAYER`,
  "access-control-expose-headers": `${HEADER_PAYMENT_REQUIRED}, ${HEADER_PAYMENT_RESPONSE}`,
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS, ...headers } });
}

function errorBody(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { error: { code, message, ...extra } };
}

export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

/** The spec of a rail on this server's network; null for $KOLY while no token is set. */
export function railSpec(app: App, id: RailId): RailSpec | null {
  if (id === "koly") return app.token?.spec ?? null;
  return (app.config.network === "mainnet" ? MAINNET_RAILS : TESTNET_RAILS)[id];
}

/** The rails this server takes payment on (KOLY_RAILS, then $KOLY when a token is set), in its order of preference. */
export function offeredRails(app: App): { id: RailId; network: string; label: string }[] {
  const ids: RailId[] = [...app.config.rails, ...(app.token ? (["koly"] as const) : [])];
  return ids.flatMap((id) => {
    const spec = railSpec(app, id);
    return spec ? [{ id, network: spec.network, label: spec.label }] : [];
  });
}

function findSkill(app: App, agent: string, skill: string): SkillDef | null {
  if (!/^[a-z0-9-]{1,40}$/.test(agent) || !/^[a-z0-9-]{1,60}$/.test(skill)) return null;
  return app.agents.find((a) => a.id === agent)?.skills.find((s) => s.id === `${agent}/${skill}`) ?? null;
}

async function readInput(req: Request): Promise<{ ok: true; value: unknown; raw: string } | { ok: false; response: Response }> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY) return { ok: false, response: json(413, errorBody("too_large", "The body is larger than 64 KB.")) };
  const raw = await req.text();
  if (raw.length > MAX_BODY) return { ok: false, response: json(413, errorBody("too_large", "The body is larger than 64 KB.")) };
  if (!raw.trim()) return { ok: true, value: {}, raw: "{}" };
  try {
    return { ok: true, value: JSON.parse(raw), raw };
  } catch {
    return { ok: false, response: json(400, errorBody("invalid_json", "The body is not valid JSON.")) };
  }
}

function validate(skill: SkillDef, value: unknown): Response | null {
  const parsed = skill.input.safeParse(value);
  if (parsed.success) return null;
  return json(400, errorBody("invalid_input", "The input does not match this skill's schema. Nothing was charged.", { issues: parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join("."), message: i.message })) }));
}

export async function handleCatalog(app: App): Promise<Response> {
  const hypeUsd = await app.priceFeed.hypeUsd().catch(() => null);
  return json(200, {
    agents: app.agents.map((a) => ({
      id: a.id,
      name: a.name,
      tagline: a.tagline,
      description: a.description,
      skills: a.skills.map((s) => ({
        id: s.id,
        name: s.name,
        summary: s.summary,
        description: s.description,
        priceUsd: s.priceUsd,
        inputSchema: inputJsonSchema(s),
        example: s.example,
        endpoint: `/api/v1/skills/${s.id}`,
      })),
    })),
    rails: offeredRails(app),
    payTo: app.config.payTo,
    hypeUsd,
  }, { "cache-control": "public, max-age=30" });
}

export async function handleStatus(app: App): Promise<Response> {
  const block = async (c: "elysium" | "hyperevm") => {
    try {
      return { block: Number(await app.deps.chains.evm(c).getBlockNumber()) };
    } catch {
      return { block: null, error: "unreachable" };
    }
  };
  const [elysium, hyperevm, hypeUsd] = await Promise.all([block("elysium"), block("hyperevm"), app.priceFeed.hypeUsd().catch(() => null)]);
  return json(200, {
    ok: elysium.block !== null && hyperevm.block !== null && hypeUsd !== null,
    network: app.config.network,
    rails: { elysium, hyperevm, hypercore: { ok: hypeUsd !== null } },
    hypeUsd,
    payments: app.facilitator !== null,
    freeRunsPerDay: app.config.trialPerDay,
    refundsQueued: app.refunder.queued().length,
  });
}

/** The rail of a payment. Elysium carries HYPE and $KOLY, so the asset tells them apart. */
export function railOfPayment(app: App, network: string, asset: string | undefined): RailId | null {
  if (app.token && asset && asset.toLowerCase() === app.token.spec.token.toLowerCase() && network === app.token.spec.network) return "koly";
  if (asset && asset.toLowerCase() !== NATIVE_ASSET && !asset.startsWith("HYPE:")) return null;
  const specs = app.config.network === "mainnet" ? MAINNET_RAILS : TESTNET_RAILS;
  return (Object.keys(specs) as (keyof typeof specs)[]).find((r) => specs[r].network === network) ?? null;
}

function paymentInfo(app: App, s: SettleResult, asset: string | undefined) {
  const rail = railOfPayment(app, s.network, asset);
  const spec = rail ? railSpec(app, rail) : null;
  return {
    network: s.network,
    rail,
    transaction: s.transaction,
    amount: s.amount ?? null,
    asset: asset ?? null,
    payer: s.payer ?? null,
    explorer: spec && s.transaction ? explorerTxUrl(spec, s.transaction) : null,
  };
}

/** The payer named in KOLY-PAYER, when it is an address. */
function namedPayer(req: Request): Address | undefined {
  const v = req.headers.get(HEADER_PAYER)?.trim();
  return v && isAddress(v, { strict: false }) ? getAddress(v) : undefined;
}

export async function handleSkill(app: App, req: Request, agent: string, skillName: string): Promise<Response> {
  const skill = findSkill(app, agent, skillName);
  if (!skill) return json(404, errorBody("not_found", "No such skill. See GET /api/v1/catalog."));
  const body = await readInput(req);
  if (!body.ok) return body.response;
  const invalid = validate(skill, body.value);
  if (invalid) return invalid;
  if (!app.facilitator || !app.config.payTo) return json(503, errorBody("payments_unavailable", "Paid calls are not enabled on this server. The free trial still works: POST /api/v1/try/…"));

  const resource = `/api/v1/skills/${skill.id}`;
  const charge: Charge = { resource, url: `${app.config.publicUrl}${resource}`, description: `${skill.name}: ${skill.summary}`, priceUsd: skill.priceUsd, payTo: app.config.payTo };
  const header = req.headers.get(HEADER_PAYMENT_SIGNATURE);
  const facilitator = app.facilitator;
  const holder = namedPayer(req);

  const required = async (error?: string, settle?: SettleResult): Promise<Response> => {
    const pr = await facilitator.paymentRequired(charge, error, { holder });
    const headers: Record<string, string> = { [HEADER_PAYMENT_REQUIRED]: encodeHeader(pr) };
    if (settle) headers[HEADER_PAYMENT_RESPONSE] = encodeHeader(settle);
    return json(402, pr, headers);
  };

  if (!header) {
    try {
      return await required();
    } catch {
      return json(503, errorBody("price_unavailable", "The HYPE price could not be read; try again in a moment."));
    }
  }
  const payload = decodeHeader<PaymentPayload>(header);
  if (!payload) return required("invalid_payload");

  // The same paid request again (a lost response, a client retry): answer what was answered, never charge twice.
  const digest = createHash("sha256").update(header).update("\n").update(body.raw).digest("hex");
  const cached = app.results.get(digest);
  if (cached) return json(cached.status, cached.body, { ...cached.headers, "x-koly-replay": "1" });
  const running = app.inFlight.get(digest);
  if (running) {
    const r = await running;
    return json(r.status, r.body, r.headers);
  }

  const work = (async (): Promise<Stored | Response> => {
    let settled: SettleResult;
    try {
      settled = await facilitator.settle(payload, charge);
    } catch {
      return json(502, errorBody("settlement_error", "The payment could not be checked right now. Nothing was taken unless your transfer was already sent; send the same request again."));
    }
    if (!settled.success) return required(settled.errorReason ?? "settlement_failed", settled);

    const result = await run(app, skill, body.value);
    const payment = paymentInfo(app, settled, payload.accepted?.asset);
    const headers = { [HEADER_PAYMENT_RESPONSE]: encodeHeader(settled) };
    if (result.ok) return { status: 200, body: { ok: true, skill: skill.id, output: result.output, ms: result.ms, payment }, headers };

    let refund: RefundResult = { status: "queued" };
    const rail = payment.rail;
    if (rail && settled.payer && settled.amount) {
      refund = await app.refunder.refund({
        rail,
        network: settled.network,
        payer: settled.payer,
        amount: settled.amount,
        paymentTx: settled.transaction,
        quoteId: payload.accepted?.extra?.quote?.id ?? "",
        skill: skill.id,
        reason: result.error.code,
      });
    }
    return { status: 502, body: { ok: false, skill: skill.id, error: result.error, ms: result.ms, payment, refund }, headers };
  })();

  const shared = work.then((r) => (r instanceof Response ? null : r));
  app.inFlight.set(digest, shared.then((r) => r ?? { status: 409, body: errorBody("retry", "Send the request again."), headers: {} }));
  try {
    const r = await work;
    if (r instanceof Response) return r;
    app.results.set(digest, r);
    return json(r.status, r.body, r.headers);
  } finally {
    app.inFlight.delete(digest);
  }
}

export async function handleTry(app: App, req: Request, agent: string, skillName: string): Promise<Response> {
  const skill = findSkill(app, agent, skillName);
  if (!skill) return json(404, errorBody("not_found", "No such skill. See GET /api/v1/catalog."));
  const body = await readInput(req);
  if (!body.ok) return body.response;
  const invalid = validate(skill, body.value);
  if (invalid) return invalid;

  const ip = clientIp(req, app.config.trustProxyHops);
  const left = app.trial.take(ip);
  if (left < 0) return json(429, errorBody("trial_limit", `The free trial allows ${app.config.trialPerDay} runs per day. Paid calls have no limit.`), { "retry-after": String(app.trial.secondsToReset()) });

  const result = await run(app, skill, body.value, { free: true });
  if (result.ok) return json(200, { ok: true, skill: skill.id, output: result.output, ms: result.ms, trial: { remaining: left } });
  if (result.error.code !== "invalid_input") app.trial.giveBack(ip);
  return json(result.error.code === "invalid_input" ? 400 : 502, { ok: false, skill: skill.id, error: result.error, ms: result.ms, trial: { remaining: app.trial.remaining(ip) } });
}

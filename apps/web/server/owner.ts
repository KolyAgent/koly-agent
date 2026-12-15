import { createHash, timingSafeEqual } from "node:crypto";
import { explorerTxUrl, formatDecimal, MAINNET_RAILS, parseDecimalLenient, TESTNET_RAILS, type RailId, type RailSpec } from "@kolyagent/pay";
import type { PaymentRecord } from "@kolyagent/pay/server";
import type { App } from "./handlers.ts";
import { clientIp } from "./limits.ts";
import type { RefundLine } from "./refunds.ts";

// GET /api/v1/owner/summary: takings, refunds and recent payments for the holder of KOLY_OWNER_TOKEN. Not part of
// the public API: no CORS, never cached, and 404 when no token is configured. Reads only what the server already
// keeps (payments.jsonl, refunds.jsonl, in-memory free-run counts) and never returns a key.

const HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" };
const RAILS: RailId[] = ["elysium", "hyperevm", "hypercore"];
const DAY_MS = 86_400_000;
const DAYS = 30;
const RECENT = 50;
const WEI = 18;

function answer(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...headers } });
}

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

/** Constant-time comparison: both sides are hashed first, so lengths always match. */
export function tokenMatches(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected));
}

/** The bearer token, "" when the header is there but malformed, null when there is no header. */
function bearer(req: Request): string | null {
  const h = req.headers.get("authorization");
  if (h === null) return null;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(h.trim());
  return m ? m[1]! : "";
}

export async function handleOwnerSummary(app: App, req: Request): Promise<Response> {
  const expected = app.config.ownerToken;
  if (!expected) return answer(404, errorBody("not_found", "Not found."));

  const ip = clientIp(req, app.config.trustProxyHops);
  const wait = app.ownerGuard.blockedFor(ip);
  if (wait > 0) return answer(429, errorBody("too_many_attempts", "Too many wrong tokens from this address. Try again later."), { "retry-after": String(wait) });

  const given = bearer(req);
  if (given === null || !tokenMatches(given, expected)) {
    // Only a presented token counts as an attempt; a request without one guesses nothing.
    if (given !== null) app.ownerGuard.fail(ip);
    return answer(401, errorBody("unauthorized", "Send the owner token as Authorization: Bearer <token>."), { "www-authenticate": 'Bearer realm="koly-owner"' });
  }

  const hypeUsd = await app.priceFeed.hypeUsd().catch(() => null);
  return answer(200, ownerSummary(app, hypeUsd, Date.now()));
}

/* ---------- aggregation ---------- */

interface RailRef {
  id: RailId;
  spec: RailSpec;
}

/** Only rails of the network this server runs on: testnet HYPE in an old record never counts as takings. */
export function railOf(app: App, network: string): RailRef | null {
  const set = app.config.network === "mainnet" ? MAINNET_RAILS : TESTNET_RAILS;
  for (const id of RAILS) if (set[id].network === network) return { id, spec: set[id] };
  return null;
}

export function baseUnits(amount: string | undefined): bigint {
  return amount && /^\d{1,78}$/.test(amount) ? BigInt(amount) : 0n;
}

/** Base units of a rail as wei (18 decimals), so amounts from all rails can be added. */
function toWei(units: bigint, decimals: number): bigint {
  return units * 10n ** BigInt(WEI - decimals);
}

function hype(wei: bigint): string {
  return formatDecimal(wei, WEI);
}

/** Dollars at the given HYPE price, rounded to 4 decimals. */
function usd(wei: bigint, hypeUsd: string | null): string | null {
  if (!hypeUsd) return null;
  let price: bigint;
  try {
    price = parseDecimalLenient(hypeUsd, WEI);
  } catch {
    return null;
  }
  const scaled = (wei * price) / 10n ** BigInt(WEI); // dollars, 18 decimals
  return formatDecimal((scaled + 5n * 10n ** 13n) / 10n ** 14n, 4);
}

export function skillOf(resource: string | undefined): string {
  const m = /^\/api\/v1\/skills\/([a-z0-9-]{1,40})\/([a-z0-9-]{1,60})$/.exec(resource ?? "");
  return m ? `${m[1]}/${m[2]}` : (resource ?? "unknown");
}

function addressUrl(spec: RailSpec, address: string | undefined): string | null {
  if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
  if (spec.method === "native-tx") return spec.chain.blockExplorers ? `${spec.chain.blockExplorers.default.url}/address/${address}` : null;
  return `${spec.hyperliquidChain === "Mainnet" ? "https://app.hyperliquid.xyz" : "https://app.hyperliquid-testnet.xyz"}/explorer/address/${address}`;
}

/** Error text from RPCs can carry the RPC URL, and RPC URLs can carry API keys: drop every URL. */
function redact(s: string | undefined): string | null {
  if (!s) return null;
  return s.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]").slice(0, 200);
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

interface Sum {
  count: number;
  wei: bigint;
}

const sum = (): Sum => ({ count: 0, wei: 0n });

export function ownerSummary(app: App, hypeUsd: string | null, now: number) {
  const records = app.payments?.list() ?? [];
  const specs = app.config.network === "mainnet" ? MAINNET_RAILS : TESTNET_RAILS;

  const statuses: Record<PaymentRecord["status"], number> = { settled: 0, pending: 0, failed: 0, claimed: 0 };
  const byRail = new Map<RailId, Sum & { units: bigint }>(RAILS.map((r) => [r, { ...sum(), units: 0n }]));
  const all = sum();
  const skills = new Map<string, { total: Sum; rails: Map<RailId, Sum & { units: bigint }> }>();
  const today = utcDay(now);
  const days = new Map<string, Sum>();
  for (let i = 0; i < DAYS; i++) days.set(utcDay(now - i * DAY_MS), sum());
  const weekStart = utcDay(now - 6 * DAY_MS);
  const week = sum();
  const todaySum = sum();

  for (const r of records) {
    statuses[r.status] = (statuses[r.status] ?? 0) + 1;
    if (r.status !== "settled") continue;
    const rail = railOf(app, r.network);
    const units = baseUnits(r.amount);
    const wei = rail ? toWei(units, rail.spec.decimals) : 0n;
    all.count++;
    all.wei += wei;
    if (rail) {
      const t = byRail.get(rail.id)!;
      t.count++;
      t.units += units;
      t.wei += wei;
    }
    const name = skillOf(r.resource);
    let s = skills.get(name);
    if (!s) skills.set(name, (s = { total: sum(), rails: new Map() }));
    s.total.count++;
    s.total.wei += wei;
    if (rail) {
      const sr = s.rails.get(rail.id) ?? { ...sum(), units: 0n };
      sr.count++;
      sr.units += units;
      sr.wei += wei;
      s.rails.set(rail.id, sr);
    }
    const day = utcDay(r.at);
    const d = days.get(day);
    if (d) {
      d.count++;
      d.wei += wei;
    }
    if (day === today) {
      todaySum.count++;
      todaySum.wei += wei;
    }
    if (day >= weekStart && day <= today) {
      week.count++;
      week.wei += wei;
    }
  }

  const figure = (s: Sum) => ({ count: s.count, hype: hype(s.wei), usdEstimate: usd(s.wei, hypeUsd) });

  const refundLines = app.refunder.all();
  const refundAmount = (l: RefundLine) => {
    const rail = railOf(app, l.network);
    const units = baseUnits(l.amount);
    return { rail, units, wei: rail ? toWei(units, rail.spec.decimals) : 0n };
  };
  const queued = refundLines.filter((l) => l.status === "queued").sort((a, b) => a.at - b.at);
  const queuedSum = sum();
  const sentSum = sum();
  for (const l of refundLines) {
    const target = l.status === "queued" ? queuedSum : sentSum;
    target.count++;
    target.wei += refundAmount(l).wei;
  }

  return {
    asOf: new Date(now).toISOString(),
    network: app.config.network,
    payTo: app.config.payTo,
    paymentsOpen: app.facilitator !== null,
    hypeUsd,
    usdNote: "Dollar figures are estimates at the current HYPE price, not the price on the day of each payment.",
    totals: {
      rails: RAILS.map((id) => {
        const t = byRail.get(id)!;
        return { rail: id, label: specs[id].label, network: specs[id].network, decimals: specs[id].decimals, settled: t.count, baseUnits: t.units.toString(), hype: hype(t.wei), usdEstimate: usd(t.wei, hypeUsd) };
      }),
      all: figure(all),
      today: figure(todaySum),
      last7Days: figure(week),
    },
    statuses,
    skills: [...skills.entries()]
      .sort(([, a], [, b]) => (b.total.wei > a.total.wei ? 1 : b.total.wei < a.total.wei ? -1 : b.total.count - a.total.count))
      .map(([skill, s]) => ({
        skill,
        count: s.total.count,
        hype: hype(s.total.wei),
        rails: Object.fromEntries(RAILS.map((id) => {
          const sr = s.rails.get(id);
          return [id, { count: sr?.count ?? 0, baseUnits: (sr?.units ?? 0n).toString(), hype: hype(sr?.wei ?? 0n) }];
        })) as Record<RailId, { count: number; baseUnits: string; hype: string }>,
      })),
    days: [...days.entries()].map(([day, d]) => ({ day, count: d.count, hype: hype(d.wei) })),
    recent: records
      .slice(-RECENT)
      .reverse()
      .map((r) => {
        const rail = railOf(app, r.network);
        const units = baseUnits(r.amount);
        return {
          at: new Date(r.at).toISOString(),
          rail: rail?.id ?? null,
          network: r.network,
          skill: skillOf(r.resource),
          payer: r.payer ?? null,
          payerUrl: rail ? addressUrl(rail.spec, r.payer) : null,
          hype: rail ? formatDecimal(units, rail.spec.decimals) : null,
          baseUnits: units.toString(),
          status: r.status,
          transaction: r.transaction || null,
          explorer: rail && r.transaction ? explorerTxUrl(rail.spec, r.transaction) : null,
          detail: r.status === "settled" ? null : redact(r.detail),
        };
      }),
    refunds: {
      queued: queued.map((l) => {
        const { rail, units } = refundAmount(l);
        return {
          at: new Date(l.at).toISOString(),
          rail: l.rail,
          network: l.network,
          payer: l.payer,
          payerUrl: rail ? addressUrl(rail.spec, l.payer) : null,
          hype: rail ? formatDecimal(units, rail.spec.decimals) : null,
          baseUnits: units.toString(),
          decimals: rail?.spec.decimals ?? null,
          paymentTx: l.paymentTx || null,
          paymentUrl: rail && l.paymentTx ? explorerTxUrl(rail.spec, l.paymentTx) : null,
          quoteId: l.quoteId || null,
          skill: l.skill,
          reason: l.reason,
          sendError: redact(l.error),
        };
      }),
      queuedTotal: { count: queuedSum.count, hype: hype(queuedSum.wei) },
      sent: { count: sentSum.count, hype: hype(sentSum.wei) },
    },
    freeRuns: { perDay: app.config.trialPerDay, ...app.trial.today() },
  };
}

export type OwnerSummary = ReturnType<typeof ownerSummary>;

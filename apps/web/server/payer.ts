import { explorerTxUrl, formatDecimal } from "@kolyagent/pay";
import { getAddress, isAddress, isHex, verifyMessage } from "viem";
import { PAYER_AUTH_TTL_MS, payerAuthMessage } from "../lib/payer-auth.ts";
import type { App } from "./handlers.ts";
import { baseUnits, railOf, skillOf } from "./owner.ts";

// POST /api/v1/payments: the payments one wallet made, for the holder of that wallet. The caller signs
// payerAuthMessage (free, no transaction); the server checks the signature and returns that address's payments and
// refunds from its own record. Same origin only: no CORS headers, never cached.

const HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" };
const MAX_BODY = 4 * 1024;
const LIMIT = 200;
const CLOCK_SKEW_MS = 2 * 60_000;

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS });
}

function fail(status: number, code: string, message: string): Response {
  return answer(status, { error: { code, message } });
}

export async function handlePayerHistory(app: App, req: Request, now = Date.now()): Promise<Response> {
  const raw = await req.text();
  if (raw.length > MAX_BODY) return fail(413, "too_large", "The body is larger than 4 KB.");
  let body: { address?: unknown; issuedAt?: unknown; signature?: unknown };
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    return fail(400, "bad_json", "Send JSON: { address, issuedAt, signature }.");
  }
  const { address, issuedAt, signature } = body;
  if (typeof address !== "string" || !isAddress(address, { strict: false })) return fail(400, "bad_address", "address must be a 0x address.");
  if (typeof issuedAt !== "string" || Number.isNaN(Date.parse(issuedAt))) return fail(400, "bad_time", "issuedAt must be an ISO time.");
  if (typeof signature !== "string" || !isHex(signature) || signature.length < 132) return fail(400, "bad_signature", "signature must be a hex signature.");

  const issued = Date.parse(issuedAt);
  if (issued > now + CLOCK_SKEW_MS || now - issued > PAYER_AUTH_TTL_MS) return fail(401, "expired", "This signature has expired. Sign again.");

  const payer = getAddress(address);
  const valid = await verifyMessage({ address: payer, message: payerAuthMessage(payer, issuedAt), signature }).catch(() => false);
  if (!valid) return fail(401, "unauthorized", "The signature does not belong to this wallet.");

  return answer(200, payerHistory(app, payer));
}

export function payerHistory(app: App, payer: string) {
  const me = payer.toLowerCase();
  const refunds = new Map(app.refunder.all().filter((l) => l.payer.toLowerCase() === me).map((l) => [l.paymentTx.toLowerCase(), l]));
  const records = (app.payments?.list() ?? []).filter((r) => r.payer?.toLowerCase() === me && r.status !== "claimed");

  let wei = 0n;
  let settled = 0;
  const payments = records
    .slice(-LIMIT)
    .reverse()
    .map((r) => {
      const rail = railOf(app, r.network);
      const units = baseUnits(r.amount);
      if (rail && r.status === "settled") {
        settled++;
        wei += units * 10n ** BigInt(18 - rail.spec.decimals);
      }
      const refund = r.transaction ? refunds.get(r.transaction.toLowerCase()) : undefined;
      return {
        at: new Date(r.at).toISOString(),
        rail: rail?.id ?? null,
        railLabel: rail?.spec.label ?? r.network,
        skill: skillOf(r.resource),
        hype: rail ? formatDecimal(units, rail.spec.decimals) : null,
        status: r.status,
        transaction: r.transaction || null,
        explorer: rail && r.transaction ? explorerTxUrl(rail.spec, r.transaction) : null,
        refund: refund
          ? {
              status: refund.status,
              reason: refund.reason,
              transaction: refund.transaction ?? null,
              explorer: rail && refund.transaction ? explorerTxUrl(rail.spec, refund.transaction) : null,
            }
          : null,
      };
    });

  return {
    address: payer,
    network: app.config.network,
    total: { settled, hype: formatDecimal(wei, 18) },
    payments,
  };
}

export type PayerHistory = ReturnType<typeof payerHistory>;

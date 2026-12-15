import { getAddress, isAddress } from "viem";
import { PROPOSALS, findProposal, proposalState } from "../lib/proposals.ts";
import { BUYBACK, GOVERNANCE, HOLDER_TIERS, KOLY_TOKEN, VOTE_TYPES } from "../lib/token.ts";
import type { App } from "./handlers.ts";
import type { VoteRequest } from "./governance.ts";

// The public $KOLY endpoints: the program and its live numbers, an address's holder tier, and votes. While no token
// is set they say so (live: false) instead of inventing figures.

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type" };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS, ...headers } });
}

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

export function tokenPreflight(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

const offline = () => json(200, { live: false, symbol: KOLY_TOKEN.symbol, message: "The $KOLY contract is not set on this server yet." }, { "cache-control": "public, max-age=60" });

/** GET /api/v1/token: the contract, its price, the holder tiers and the buyback ledger. */
export async function handleToken(app: App): Promise<Response> {
  const token = app.token;
  if (!token) return offline();
  const [priceUsd, ledger] = await Promise.all([
    token.priceUsd().catch(() => null),
    token.buybacks().then(
      (value) => ({ value, error: null as string | null }),
      () => ({ value: null, error: "The explorer could not be read; try again later." }),
    ),
  ]);
  const address = token.spec.token;
  return json(
    200,
    {
      live: true,
      token: {
        address,
        symbol: token.spec.symbol,
        decimals: token.spec.decimals,
        chainId: token.spec.chain.id,
        network: token.spec.network,
        marketUrl: KOLY_TOKEN.marketUrl(address),
        explorerUrl: KOLY_TOKEN.explorerUrl(address),
      },
      priceUsd,
      payments: { rail: "koly", acceptedFor: "every paid call", enabled: app.facilitator !== null },
      holderTiers: HOLDER_TIERS,
      buyback: { shareBps: BUYBACK.shareBps, cadence: BUYBACK.cadence, wallet: token.buybackWallet, ledger: ledger.value, error: ledger.error },
    },
    { "cache-control": "public, max-age=30" },
  );
}

/** GET /api/v1/token/holding?address=0x…: balance, dollar value, tier and discount of one address. */
export async function handleHolding(app: App, req: Request): Promise<Response> {
  if (!app.token) return offline();
  const a = new URL(req.url).searchParams.get("address")?.trim() ?? "";
  if (!isAddress(a, { strict: false })) return json(400, errorBody("invalid_address", "Pass ?address= with an EVM address."));
  try {
    return json(200, { live: true, ...(await app.token.holding(getAddress(a))) });
  } catch {
    return json(503, errorBody("chain_unavailable", "The balance could not be read from Elysium; try again in a moment."));
  }
}

let tallyCache: { at: number; body: unknown } | null = null;
const TALLY_TTL_MS = 30_000;

/** GET /api/v1/governance: every proposal, its state and its count. */
export async function handleGovernance(app: App, nowMs = Date.now()): Promise<Response> {
  const token = app.token;
  if (!token) return offline();
  if (tallyCache && nowMs - tallyCache.at < TALLY_TTL_MS) return json(200, tallyCache.body, { "cache-control": "public, max-age=15" });
  const proposals = await Promise.all(
    PROPOSALS.map(async (p) => {
      const state = proposalState(p, nowMs);
      // A running count may use the 30-second balance cache; the final count, written once, reads the chain.
      const fresh = state === "closed";
      const balanceOf = (a: `0x${string}`) => token.balanceOf(a, fresh);
      return { ...p, state, tally: await app.governance.tally(p, balanceOf, token.spec.decimals, nowMs) };
    }),
  );
  const body = { live: true, symbol: token.spec.symbol, signing: { domain: GOVERNANCE.domain, types: VOTE_TYPES, primaryType: "Vote", ttlSeconds: GOVERNANCE.signatureTtlSeconds }, proposals };
  tallyCache = { at: nowMs, body };
  return json(200, body, { "cache-control": "public, max-age=15" });
}

/** POST /api/v1/governance/vote { proposal, choice, voter, issuedAt, signature }. */
export async function handleVote(app: App, req: Request, nowMs = Date.now()): Promise<Response> {
  const token = app.token;
  if (!token) return offline();
  const raw = await req.text();
  if (raw.length > 4096) return json(413, errorBody("too_large", "A vote is a few hundred bytes."));
  let v: VoteRequest;
  try {
    v = JSON.parse(raw) as VoteRequest;
  } catch {
    return json(400, errorBody("invalid_json", "The body is not valid JSON."));
  }
  const p = typeof v?.proposal === "string" ? findProposal(v.proposal) : null;
  if (!p) return json(404, errorBody("not_found", "No such proposal."));
  const r = await app.governance.cast(p, v, (a) => token.balanceOf(a, true), nowMs).catch(() => null);
  if (!r) return json(503, errorBody("chain_unavailable", "Your balance could not be read from Elysium; sign and send again in a moment."));
  if (!r.ok) return json(r.error === "not_open" ? 409 : 400, errorBody(r.error, r.message));
  tallyCache = null;
  return json(200, { ok: true, vote: { proposal: r.vote.proposal, voter: r.vote.voter, choice: r.vote.choice, weight: r.vote.weight, issuedAt: r.vote.issuedAt } });
}

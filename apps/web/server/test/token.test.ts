import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { elysium, encodeHeader, MAINNET_RAILS, pickRequirement, signNativeTxPayment, tokenRail, type PaymentRequired } from "@kolyagent/pay";
import { fixedPriceFeed, fixedTokenPriceFeed, HypeFacilitator, MemoryStore } from "@kolyagent/pay/server";
import type { AgentDef, Chains, Net, SkillDef } from "@kolyagent/skills";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { buyer, fakeChain, fakeEvmClient, seller, QUOTE_KEY, type FakeChain } from "../../../../packages/pay/test/helpers.ts";
import type { Proposal } from "../../lib/proposals.ts";
import { GOVERNANCE, VOTE_TYPES } from "../../lib/token.ts";
import { loadConfig } from "../config.ts";
import { GovernanceStore } from "../governance.ts";
import { handleSkill, offeredRails, railOfPayment, type App } from "../handlers.ts";
import { FailureLimiter, ResultCache, TrialLimiter } from "../limits.ts";
import { ownerSummary } from "../owner.ts";
import { Refunder } from "../refunds.ts";
import { buybackLedgerFrom, tierFor, TokenService, valueUsd } from "../token.ts";

const TOKEN = "0x00000000000000000000000000000000000c0170" as const;
const SPEC = tokenRail(elysium, TOKEN);
const WALLET = "0x00000000000000000000000000000000000b0b0b" as const;
const E18 = 10n ** 18n;

/* ---------- tiers and values ---------- */

test("tiers: the highest threshold reached applies, with the dollars to the next one", () => {
  assert.deepEqual(tierFor("10"), { tier: null, next: { tier: { name: "Holder", minUsd: "50", discountBps: 1000 }, usdToGo: "40" } });
  assert.equal(tierFor("50")!.tier!.name, "Holder");
  assert.equal(tierFor("499.99")!.next!.usdToGo, "0.01");
  assert.deepEqual(tierFor("5000"), { tier: { name: "Backer", minUsd: "500", discountBps: 2500 }, next: null });
  assert.deepEqual(tierFor(null), { tier: null, next: null }, "no price, no tier");
  assert.equal(valueUsd(1_000_000n * E18, 18, "0.0001"), "100");
});

test("token service: holding reads the balance once per 30 s and prices it", async () => {
  const chain = fakeChain({ tokenBalance: 600_000n * E18 });
  let reads = 0;
  const client = fakeEvmClient(chain);
  const counting = { call: async (args: Parameters<typeof client.call>[0]) => (reads++, client.call(args)) };
  let now = 1_000;
  const t = new TokenService({ spec: SPEC, client: counting, price: fixedTokenPriceFeed("0.001"), explorerApi: "https://x.test/api", buybackWallet: null, now: () => now });
  const h = await t.holding(buyer.address);
  assert.equal(h.amount, "600000");
  assert.equal(h.usd, "600");
  assert.equal(h.tier?.name, "Backer");
  assert.equal(h.discountBps, 2500);
  await t.discountBps(buyer.address);
  assert.equal(reads, 1, "cached");
  now += 31_000;
  await t.discountBps(buyer.address);
  assert.equal(reads, 2);
  assert.equal(await t.buybacks(), null, "no wallet, no ledger");
});

test("buyback ledger: only $KOLY into the wallet counts, once, latest first", async () => {
  const rows = [
    { hash: "0x1", from: "0xpool", to: WALLET, value: "5000000000000000000", contractAddress: TOKEN, timeStamp: "100", logIndex: "1" },
    { hash: "0x1", from: "0xpool", to: WALLET, value: "5000000000000000000", contractAddress: TOKEN, timeStamp: "100", logIndex: "1" },
    { hash: "0x2", from: "0xpool", to: WALLET.toUpperCase().replace("0X", "0x"), value: "2500000000000000000", contractAddress: TOKEN, timeStamp: "200", logIndex: "4" },
    { hash: "0x3", from: WALLET, to: "0xelse", value: "1", contractAddress: TOKEN, timeStamp: "300" },
    { hash: "0x4", from: "0xpool", to: WALLET, value: "9", contractAddress: "0xother", timeStamp: "400" },
    { hash: "0x5", from: "0xpool", to: WALLET, value: "-1", contractAddress: TOKEN, timeStamp: "500" },
  ];
  const l = buybackLedgerFrom(rows, WALLET, TOKEN, 18);
  assert.equal(l.count, 2);
  assert.equal(l.total, "7.5");
  assert.deepEqual(l.transfers.map((x) => x.hash), ["0x2", "0x1"]);

  const t = new TokenService({
    spec: SPEC,
    client: fakeEvmClient(fakeChain()),
    price: fixedTokenPriceFeed("0.001"),
    explorerApi: "https://x.test/api",
    buybackWallet: WALLET,
    fetch: (async (url: URL) => {
      assert.equal(url.searchParams.get("action"), "tokentx");
      assert.equal(url.searchParams.get("address"), WALLET);
      return new Response(JSON.stringify({ status: "0", message: "No transactions found", result: [] }));
    }) as unknown as typeof fetch,
  });
  const empty = await t.buybacks();
  assert.equal(empty?.wallet.toLowerCase(), WALLET);
  assert.deepEqual({ ...empty, wallet: WALLET }, { wallet: WALLET, total: "0", count: 0, transfers: [] });
});

/* ---------- votes ---------- */

const P: Proposal = {
  id: "test-vote",
  title: "Test",
  summary: "s",
  options: [
    { id: "a", label: "A" },
    { id: "b", label: "B" },
  ],
  opensAt: "2027-01-01T00:00:00Z",
  closesAt: "2027-01-10T00:00:00Z",
};
const OPEN = Date.parse("2027-01-02T00:00:00Z");
const CLOSED = Date.parse("2027-01-11T00:00:00Z");

async function signVote(account: typeof buyer, choice: string, issuedAt: number) {
  const signature = await account.signTypedData({ domain: GOVERNANCE.domain, types: VOTE_TYPES, primaryType: "Vote", message: { proposal: P.id, choice, voter: account.address, issuedAt: BigInt(issuedAt) } });
  return { proposal: P.id, choice, voter: account.address, issuedAt, signature };
}

test("votes: a signed vote counts its $KOLY; a forged, stale, early or empty one does not", async () => {
  const g = new GovernanceStore(null);
  const bal = new Map<string, bigint>([[buyer.address.toLowerCase(), 100n * E18]]);
  const balanceOf = async (a: string) => bal.get(a.toLowerCase()) ?? 0n;
  const s = Math.floor(OPEN / 1000);

  const ok = await g.cast(P, await signVote(buyer, "a", s), balanceOf, OPEN);
  assert.equal(ok.ok, true);

  const forged = { ...(await signVote(buyer, "a", s + 1)), choice: "b" };
  assert.equal((await g.cast(P, forged, balanceOf, OPEN) as { error?: string }).error, "bad_signature");
  assert.equal((await g.cast(P, await signVote(buyer, "a", s - 3600), balanceOf, OPEN) as { error?: string }).error, "stale_signature");
  assert.equal((await g.cast(P, await signVote(buyer, "a", s), balanceOf, Date.parse("2026-12-31T00:00:00Z")) as { error?: string }).error, "not_open");
  assert.equal((await g.cast(P, await signVote(buyer, "c", s), balanceOf, OPEN) as { error?: string }).error, "invalid_vote");
  const empty = privateKeyToAccount(generatePrivateKey());
  assert.equal((await g.cast(P, await signVote(empty, "a", s), balanceOf, OPEN) as { error?: string }).error, "no_balance");

  // Changing the vote: the newer signature replaces the older one.
  assert.equal((await g.cast(P, await signVote(buyer, "b", s + 5), balanceOf, OPEN)).ok, true);
  const t = await g.tally(P, balanceOf, 18, OPEN);
  assert.deepEqual(t.options, { a: "0", b: "100" });
  assert.equal(t.voters, 1);
});

test("votes: tokens moved to a second wallet do not vote twice", async () => {
  const g = new GovernanceStore(null);
  const second = privateKeyToAccount(generatePrivateKey());
  const bal = new Map<string, bigint>([[buyer.address.toLowerCase(), 100n * E18]]);
  const balanceOf = async (a: string) => bal.get(a.toLowerCase()) ?? 0n;
  const s = Math.floor(OPEN / 1000);
  await g.cast(P, await signVote(buyer, "a", s), balanceOf, OPEN);
  bal.set(buyer.address.toLowerCase(), 0n);
  bal.set(second.address.toLowerCase(), 100n * E18);
  await g.cast(P, await signVote(second, "a", s), balanceOf, OPEN);
  const t = await g.tally(P, balanceOf, 18, OPEN);
  assert.equal(t.options.a, "100", "the first vote lost its weight when the tokens left");
});

test("votes: the first count after closing is final, survives a restart, and is never written from a failed read", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "koly-votes-")), "votes.jsonl");
  const g = new GovernanceStore(file);
  const bal = new Map<string, bigint>([[buyer.address.toLowerCase(), 40n * E18]]);
  const balanceOf = async (a: string) => bal.get(a.toLowerCase()) ?? 0n;
  await g.cast(P, await signVote(buyer, "b", Math.floor(OPEN / 1000)), balanceOf, OPEN);

  const failing = async () => Promise.reject(new Error("rpc down"));
  const provisional = await g.tally(P, failing, 18, CLOSED);
  assert.equal(provisional.final, false, "a failed read never fixes the result");

  const first = await g.tally(P, balanceOf, 18, CLOSED);
  assert.equal(first.final, true);
  assert.equal(first.options.b, "40");
  bal.set(buyer.address.toLowerCase(), 0n);
  const later = await new GovernanceStore(file).tally(P, balanceOf, 18, CLOSED + 86_400_000);
  assert.equal(later.options.b, "40", "selling after the close changes nothing");
});

/* ---------- paid calls with $KOLY ---------- */

const echo = { id: "phylax/echo", agent: "phylax", name: "Echo", summary: "Echoes x.", description: "Test skill.", priceUsd: "0.01", input: z.object({ x: z.number() }).strict(), example: { x: 1 }, run: async (i: unknown) => i } as SkillDef;
const AGENTS: AgentDef[] = [{ id: "phylax", name: "Phylax", tagline: "t", description: "d", skills: [echo] }];

function tokenApp(over: Partial<FakeChain> = {}) {
  const ely = fakeChain({ chainId: 99901, ...over });
  const client = fakeEvmClient(ely);
  const config = loadConfig({ KOLY_PAY_TO: seller.address, KOLY_QUOTE_KEY: QUOTE_KEY, KOLY_PUBLIC_URL: "https://koly.test", KOLY_RAILS: "elysium", KOLY_TOKEN: TOKEN });
  const token = new TokenService({ spec: SPEC, client, price: fixedTokenPriceFeed("0.001"), explorerApi: "https://x.test/api", buybackWallet: null });
  const payments = new MemoryStore();
  const facilitator = new HypeFacilitator({
    rails: { elysium: { spec: MAINNET_RAILS.elysium, client }, koly: { spec: SPEC, client, price: fixedTokenPriceFeed("0.001") } },
    quoteKey: QUOTE_KEY,
    store: payments,
    priceFeed: fixedPriceFeed("62.5"),
    discount: (h) => token.discountBps(h),
  });
  const chains = { evm: () => ({ getBlockNumber: async () => 1n }) } as unknown as Chains;
  const app: App = {
    config,
    agents: AGENTS,
    facilitator,
    priceFeed: fixedPriceFeed("62.5"),
    deps: { net: {} as Net, chains, keys: {} },
    refunder: new Refunder({}, null),
    trial: new TrialLimiter(5),
    results: new ResultCache(),
    inFlight: new Map(),
    payments,
    ownerGuard: new FailureLimiter(),
    token,
    governance: new GovernanceStore(null),
  };
  return { app, ely, client };
}

const post = (body: unknown, headers: Record<string, string> = {}) => new Request("https://koly.test/api/v1/skills/phylax/echo", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("paid call: the 402 offers $KOLY, and KOLY-PAYER brings the holder's discount", async () => {
  const { app } = tokenApp({ tokenBalance: 100_000n * E18 }); // $100 at $0.001: Holder, 10%
  assert.deepEqual(offeredRails(app).map((r) => r.id), ["elysium", "koly"]);
  const plain = (await (await handleSkill(app, post({ x: 1 }), "phylax", "echo")).json()) as PaymentRequired;
  assert.equal(pickRequirement(plain, ["koly"])!.amount, (10n * E18).toString(), "$0.01 at $0.001 is 10 KOLY");
  const named = (await (await handleSkill(app, post({ x: 1 }, { "KOLY-PAYER": buyer.address }), "phylax", "echo")).json()) as PaymentRequired;
  const k = pickRequirement(named, ["koly"])!;
  assert.equal(k.amount, (9n * E18).toString(), "10% off");
  assert.equal(k.extra.quote.holder, buyer.address);
  const junk = (await (await handleSkill(app, post({ x: 1 }, { "KOLY-PAYER": "not-an-address" }), "phylax", "echo")).json()) as PaymentRequired;
  assert.equal(pickRequirement(junk, ["koly"])!.extra.quote.discountBps, undefined);
});

test("paid call in $KOLY: served, reported as the koly rail, and kept out of HYPE takings", async () => {
  const s = tokenApp({ tokenBalance: 0n + 50n * E18 });
  const pr = (await (await handleSkill(s.app, post({ x: 2 }), "phylax", "echo")).json()) as PaymentRequired;
  const req = pickRequirement(pr, ["koly"])!;
  const payload = await signNativeTxPayment(req, buyer, s.client);
  const r = await handleSkill(s.app, post({ x: 2 }, { "PAYMENT-SIGNATURE": encodeHeader(payload) }), "phylax", "echo");
  const body = (await r.json()) as { ok: boolean; payment: { rail: string; asset: string } };
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.payment.rail, "koly");
  assert.equal(railOfPayment(s.app, "eip155:99901", TOKEN), "koly");
  assert.equal(railOfPayment(s.app, "eip155:99901", "0x0000000000000000000000000000000000000000"), "elysium");

  const sum = ownerSummary(s.app, "62.5", Date.now(), "0.001");
  assert.equal(sum.totals.all.count, 0, "no HYPE was taken");
  assert.equal(sum.totals.token?.settled, 1);
  assert.equal(sum.totals.token?.amount, "10");
  assert.equal(sum.totals.token?.usdEstimate, "0.01");
  assert.equal(sum.recent[0]?.unit, "KOLY");
  assert.equal(sum.recent[0]?.hype, null);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { fixedPriceFeed, MemoryStore, type PaymentRecord } from "@kolyagent/pay/server";
import type { Chains, Net } from "@kolyagent/skills";
import { buyer, QUOTE_KEY, SELLER_KEY, seller } from "../../../../packages/pay/test/helpers.ts";
import { loadConfig } from "../config.ts";
import type { App } from "../handlers.ts";
import { GovernanceStore } from "../governance.ts";
import { FailureLimiter, ResultCache, TrialLimiter } from "../limits.ts";
import { handleOwnerSummary, type OwnerSummary } from "../owner.ts";
import { Refunder } from "../refunds.ts";

const TOKEN = "owner-test-token-0123456789abcdef0123456789";
const SECRETS = { xai: "xai-secret-for-tests", rpcKey: "RPCKEY123SECRET" };
const DAY = 86_400_000;

async function setup(opts: { token?: string | null; hops?: number } = {}) {
  const config = loadConfig({
    KOLY_PAY_TO: seller.address,
    KOLY_QUOTE_KEY: QUOTE_KEY,
    KOLY_REFUND_KEY: SELLER_KEY,
    XAI_API_KEY: SECRETS.xai,
    KOLY_RPC_ELYSIUM: `https://rpc.example/${SECRETS.rpcKey}`,
    KOLY_TRUST_PROXY_HOPS: String(opts.hops ?? 1),
    ...(opts.token === null ? {} : { KOLY_OWNER_TOKEN: opts.token ?? TOKEN }),
  });
  const payments = new MemoryStore();
  const now = Date.now();
  const rec = (over: Partial<PaymentRecord> & Pick<PaymentRecord, "network" | "status" | "at">): PaymentRecord => ({ payer: buyer.address, resource: "/api/v1/skills/phylax/echo", ...over });

  // Elysium, settled today: claimed, then updated under the same two keys (one payment, two keys, two versions).
  const k1 = ["tx:eip155:99901:0x11", "quote:q1"];
  await payments.claim(k1, rec({ network: "eip155:99901", transaction: "0x11", quoteId: "q1", amount: "2000000000000000", status: "claimed", at: now - 2000 }));
  await payments.update(k1, rec({ network: "eip155:99901", transaction: "0x11", quoteId: "q1", amount: "2000000000000000", status: "settled", at: now - 1000 }));
  // HyperEVM, settled two days ago, another skill.
  await payments.claim(["tx:eip155:999:0x22", "quote:q2"], rec({ network: "eip155:999", transaction: "0x22", quoteId: "q2", amount: "1000000000000000", status: "settled", at: now - 2 * DAY, resource: "/api/v1/skills/pheme/coin-brief" }));
  // HyperCore, settled ten days ago: 8 decimals, a core key as well as the quote key.
  await payments.claim([`core:hypercore:mainnet:${buyer.address.toLowerCase()}:1`, "quote:q3"], rec({ network: "hypercore:mainnet", transaction: "0xcore3", quoteId: "q3", amount: "50000", status: "settled", at: now - 10 * DAY }));
  // Elysium, settled 40 days ago: in the totals, outside the 30-day table.
  await payments.claim(["tx:eip155:99901:0x77", "quote:q7"], rec({ network: "eip155:99901", transaction: "0x77", quoteId: "q7", amount: "1000000000000000", status: "settled", at: now - 40 * DAY }));
  // Not takings: failed (with an RPC URL in its detail), pending, claimed.
  await payments.claim(["tx:eip155:99901:0x44", "quote:q4"], rec({ network: "eip155:99901", transaction: "0x44", quoteId: "q4", amount: "9000000000000000", status: "failed", at: now - 500, detail: `fetch failed at https://rpc.example/${SECRETS.rpcKey}` }));
  await payments.claim([`core:hypercore:mainnet:${buyer.address.toLowerCase()}:5`, "quote:q5"], rec({ network: "hypercore:mainnet", quoteId: "q5", amount: "70000", status: "pending", at: now - 400 }));
  await payments.claim(["tx:eip155:99901:0x66", "quote:q6"], rec({ network: "eip155:99901", transaction: "0x66", quoteId: "q6", amount: "3000000000000000", status: "claimed", at: now - 300 }));

  // One refund sent on Elysium, one queued on HyperCore (no HyperCore signer).
  const refunder = new Refunder({ evm: async () => "0xrefunded" }, null);
  await refunder.refund({ rail: "elysium", network: "eip155:99901", payer: buyer.address, amount: "2000000000000000", paymentTx: "0x11", quoteId: "q1", skill: "phylax/echo", reason: "upstream_unavailable" });
  await refunder.refund({ rail: "hypercore", network: "hypercore:mainnet", payer: buyer.address, amount: "50000", paymentTx: "0xcore3", quoteId: "q3", skill: "phylax/echo", reason: "timeout" });

  const chains = { evm: () => ({ getBlockNumber: async () => 1n }) } as unknown as Chains;
  const app: App = {
    config,
    agents: [],
    facilitator: null,
    priceFeed: fixedPriceFeed("62.5"),
    deps: { net: {} as Net, chains },
    refunder,
    trial: new TrialLimiter(config.trialPerDay),
    results: new ResultCache(),
    inFlight: new Map(),
    payments,
    ownerGuard: new FailureLimiter(10, 15 * 60_000), token: null, governance: new GovernanceStore(null),
  };
  return { app, now };
}

const get = (headers: Record<string, string> = {}) => new Request("https://koly.test/api/v1/owner/summary", { headers });
const as = (ip: string, token?: string) => ({ "x-forwarded-for": `9.9.9.9, ${ip}`, ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}) });

function plainHeaders(r: Response) {
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("access-control-allow-origin"), null, "no CORS on the owner route");
}

test("no owner token configured: 404 as if the route did not exist, even with a token", async () => {
  const { app } = await setup({ token: null });
  const r = await handleOwnerSummary(app, get(as("1.1.1.1", TOKEN)));
  assert.equal(r.status, 404);
  plainHeaders(r);
});

test("missing, malformed or wrong token: 401", async () => {
  const { app } = await setup();
  for (const h of [as("1.1.1.1"), as("1.1.1.1", "wrong"), as("1.1.1.1", `${TOKEN}x`), { ...as("1.1.1.1"), authorization: TOKEN }, { ...as("1.1.1.1"), authorization: `Basic ${TOKEN}` }]) {
    const r = await handleOwnerSummary(app, get(h));
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate") ?? "", /^Bearer/);
    plainHeaders(r);
  }
});

test("ten wrong tokens from one address: then 429 for that address only, even with the right token", async () => {
  const { app } = await setup();
  for (let i = 0; i < 10; i++) assert.equal((await handleOwnerSummary(app, get(as("2.2.2.2", `guess-${i}`)))).status, 401);
  const blocked = await handleOwnerSummary(app, get(as("2.2.2.2", "guess-10")));
  assert.equal(blocked.status, 429);
  plainHeaders(blocked);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.equal((await handleOwnerSummary(app, get(as("2.2.2.2", TOKEN)))).status, 429);
  assert.equal((await handleOwnerSummary(app, get(as("3.3.3.3", TOKEN)))).status, 200);
  // Requests without any token guess nothing and do not count.
  for (let i = 0; i < 15; i++) assert.equal((await handleOwnerSummary(app, get(as("4.4.4.4")))).status, 401);
  assert.equal((await handleOwnerSummary(app, get(as("4.4.4.4", TOKEN)))).status, 200);
});

test("the failure window slides: attempts older than 15 minutes stop counting", () => {
  let t = 0;
  const g = new FailureLimiter(10, 15 * 60_000, () => t);
  for (let i = 0; i < 10; i++) g.fail("ip");
  assert.equal(g.blockedFor("ip"), 15 * 60);
  t = 15 * 60_000 + 1;
  assert.equal(g.blockedFor("ip"), 0);
});

test("the right token: 200 with totals per rail, statuses, skills, days, recent payments and refunds", async () => {
  const { app, now } = await setup();
  const r = await handleOwnerSummary(app, get(as("5.5.5.5", TOKEN)));
  assert.equal(r.status, 200);
  plainHeaders(r);
  const text = await r.text();
  const s = JSON.parse(text) as OwnerSummary;

  assert.equal(s.hypeUsd, "62.5");
  assert.equal(s.payTo, seller.address);
  assert.equal(s.network, "mainnet");
  assert.ok(Math.abs(Date.parse(s.asOf) - now) < 60_000);

  const rail = Object.fromEntries(s.totals.rails.map((x) => [x.rail, x]));
  assert.deepEqual([rail.elysium!.settled, rail.elysium!.hype, rail.elysium!.baseUnits, rail.elysium!.usdEstimate], [2, "0.003", "3000000000000000", "0.1875"]);
  assert.deepEqual([rail.hyperevm!.settled, rail.hyperevm!.hype], [1, "0.001"]);
  assert.deepEqual([rail.hypercore!.settled, rail.hypercore!.hype, rail.hypercore!.baseUnits, rail.hypercore!.decimals], [1, "0.0005", "50000", 8]);
  assert.deepEqual(s.totals.all, { count: 4, hype: "0.0045", usdEstimate: "0.2813" });
  assert.deepEqual(s.totals.today, { count: 1, hype: "0.002", usdEstimate: "0.125" });
  assert.equal(s.totals.last7Days.count, 2);
  assert.equal(s.totals.last7Days.hype, "0.003");
  assert.match(s.usdNote, /estimate/i);

  assert.deepEqual(s.statuses, { settled: 4, pending: 1, failed: 1, claimed: 1 });

  assert.deepEqual(s.skills.map((k) => [k.skill, k.count, k.hype]), [["phylax/echo", 3, "0.0035"], ["pheme/coin-brief", 1, "0.001"]]);
  assert.deepEqual(s.skills[0]!.rails.elysium, { count: 2, baseUnits: "3000000000000000", hype: "0.003" });
  assert.deepEqual(s.skills[0]!.rails.hypercore, { count: 1, baseUnits: "50000", hype: "0.0005" });
  assert.equal(s.skills[0]!.rails.hyperevm.count, 0);

  assert.equal(s.days.length, 30);
  assert.equal(s.days[0]!.day, new Date(now).toISOString().slice(0, 10));
  assert.deepEqual([s.days[0]!.count, s.days[2]!.count, s.days[10]!.count, s.days[10]!.hype], [1, 1, 1, "0.0005"]);
  assert.equal(s.days.reduce((n, d) => n + d.count, 0), 3, "the payment 40 days ago is outside the table");

  // Seven distinct payments, newest first, although most sit under two keys and one was stored twice.
  assert.equal(s.recent.length, 7);
  assert.deepEqual(s.recent.map((x) => x.status), ["claimed", "pending", "failed", "settled", "settled", "settled", "settled"]);
  const settled = s.recent[3]!;
  assert.deepEqual([settled.rail, settled.skill, settled.hype, settled.payer, settled.explorer], ["elysium", "phylax/echo", "0.002", buyer.address, "https://elysium.kinetiq.xyz/explorer/tx/0x11"]);
  const core = s.recent.find((x) => x.transaction === "0xcore3")!;
  assert.equal(core.hype, "0.0005");
  assert.equal(core.payerUrl, `https://app.hyperliquid.xyz/explorer/address/${buyer.address}`);
  const pending = s.recent[1]!;
  assert.deepEqual([pending.rail, pending.transaction, pending.explorer], ["hypercore", null, null]);
  assert.equal(s.recent[2]!.detail, "fetch failed at [url]");

  // Queued refunds carry everything needed to send them by hand; the sent one is only counted.
  assert.equal(s.refunds.queued.length, 1);
  const q = s.refunds.queued[0]!;
  assert.deepEqual(
    { rail: q.rail, payer: q.payer, hype: q.hype, baseUnits: q.baseUnits, decimals: q.decimals, paymentTx: q.paymentTx, skill: q.skill, reason: q.reason },
    { rail: "hypercore", payer: buyer.address, hype: "0.0005", baseUnits: "50000", decimals: 8, paymentTx: "0xcore3", skill: "phylax/echo", reason: "timeout" },
  );
  assert.ok(Date.parse(q.at) > 0);
  assert.match(q.sendError ?? "", /HyperCore/);
  assert.deepEqual(s.refunds.queuedTotal, { count: 1, hype: "0.0005" });
  assert.deepEqual(s.refunds.sent, { count: 1, hype: "0.002" });

  // Nothing secret leaves the server.
  for (const secret of [QUOTE_KEY, SELLER_KEY, SELLER_KEY.slice(2), SECRETS.xai, SECRETS.rpcKey, TOKEN]) assert.ok(!text.includes(secret), `body leaks ${secret.slice(0, 8)}…`);
  assert.ok(!/quoteKey|refundKey|apiKey/i.test(text));
});

test("free runs today are counted per address and reported with the daily allowance", async () => {
  const { app } = await setup();
  app.trial.take("1.1.1.1");
  app.trial.take("1.1.1.1");
  app.trial.take("2.2.2.2");
  app.trial.take("3.3.3.3");
  app.trial.giveBack("3.3.3.3");
  const s = (await (await handleOwnerSummary(app, get(as("6.6.6.6", TOKEN)))).json()) as OwnerSummary;
  assert.deepEqual(s.freeRuns, { perDay: 5, runs: 3, addresses: 2 });
});

test("config: the owner token is optional but at least 32 characters", () => {
  assert.equal(loadConfig({}).ownerToken, null);
  assert.equal(loadConfig({ KOLY_OWNER_TOKEN: TOKEN }).ownerToken, TOKEN);
  assert.throws(() => loadConfig({ KOLY_OWNER_TOKEN: "too-short" }), /at least 32 characters/);
});

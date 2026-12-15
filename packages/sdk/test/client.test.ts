import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTransaction } from "viem";
import { decodeHeader, fixedPriceFeed, usdToBaseUnits, type PaymentPayload } from "@kolyagent/pay/server";
import { Koly, KolyError, fileSpendLedger, type KolyOptions, type PaymentEvent } from "../src/index.ts";
import { SERVER_HYPE_USD, buyer, countingAccount, seller, startServer, type TestServer, type TestServerOptions } from "./helpers.ts";

const servers: TestServer[] = [];
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

const INPUT = { chain: "elysium", address: seller.address };

async function setup(server: TestServerOptions = {}, client: Partial<KolyOptions> = {}) {
  const s = await startServer(server);
  servers.push(s);
  const { account, signs } = countingAccount();
  const k = new Koly({
    baseUrl: s.url,
    account,
    priceFeed: fixedPriceFeed(SERVER_HYPE_USD),
    clients: { elysium: s.clients.elysium, hyperevm: s.clients.hyperevm },
    retry: { baseDelayMs: 2, maxDelayMs: 5 },
    ...client,
  });
  return { s, k, signs };
}

async function rejects(p: Promise<unknown>, code: string): Promise<KolyError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof KolyError, `expected KolyError, got ${String(e)}`);
    assert.equal(e.code, code, `${e.code}: ${e.message}`);
    return e;
  }
  assert.fail(`expected ${code}, the call succeeded`);
}

// ---------------------------------------------------------------------------------------------------------------
// Discovery

test("catalog, skill and search", async () => {
  const { k } = await setup();
  const cat = await k.catalog();
  assert.equal(cat.agents.length, 2);
  assert.equal(cat.hypeUsd, SERVER_HYPE_USD);

  const one = await k.skill("phylax/recipient-check");
  assert.equal(one.priceUsd, "0.01");
  assert.equal(one.agent.id, "phylax");
  await rejects(k.skill("phylax/nope"), "not_found");

  const hits = await k.search("payee lookalikes");
  assert.equal(hits[0]?.id, "phylax/recipient-check");
  assert.ok(hits[0]!.score > 0);

  const report = await k.search("report");
  assert.deepEqual(report.map((h) => h.id), ["metron/deep-report"]);
  assert.deepEqual(await k.search("report", { maxUsd: "0.10" }), []);

  const all = await k.search("");
  assert.equal(all.length, 3);
  assert.equal(all.at(-1)?.id, "metron/deep-report", "an empty query lists cheapest first");
  assert.deepEqual(await k.search("zzzz-nothing"), []);
});

// ---------------------------------------------------------------------------------------------------------------
// Paid calls on each rail

test("hypercore: a full paid call signs a spotSend, settles and returns the output", async () => {
  const { s, k, signs } = await setup();
  const events: PaymentEvent[] = [];
  k.on("payment", (e) => events.push(e));

  const r = await k.call("phylax/recipient-check", INPUT);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.output, { address: seller.address, chain: "elysium", verdict: "no known risks" });
  assert.equal(r.payment?.rail, "hypercore");
  assert.equal(r.payment?.network, "hypercore:mainnet");
  assert.match(r.payment!.transaction, /^0x[0-9a-f]{64}$/);
  assert.match(r.payment!.explorer!, /app\.hyperliquid\.xyz\/explorer\/tx\/0x/);
  assert.equal(r.paidUsd, "0.01");
  assert.equal(r.paidHype, "0.0001613"); // 0.01 / 62 rounded up at 8 decimals
  assert.equal(r.run.skill, "phylax/recipient-check");
  assert.equal(signs.typedData, 1);
  assert.equal(signs.transactions, 0);
  assert.equal(s.core.exchanged.length, 1);
  assert.equal((s.core.exchanged[0]!.action as { amount: string }).amount, "0.0001613");
  assert.equal(k.spentToday(), "0.01");
  assert.equal(events.length, 1);
  assert.equal(events[0]!.status, "settled");
  assert.equal(events[0]!.transaction, r.payment!.transaction);
});

for (const rail of ["elysium", "hyperevm"] as const) {
  test(`${rail}: a full paid call signs a native HYPE transfer that the seller broadcasts`, async () => {
    const { s, k, signs } = await setup({}, { rails: [rail] });
    const r = await k.call("phylax/recipient-check", INPUT);
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    const chain = rail === "elysium" ? s.ely : s.hevm;
    assert.equal(chain.sent.length, 1);
    const tx = parseTransaction(chain.sent[0] as `0x${string}`);
    assert.equal(tx.chainId, rail === "elysium" ? 99901 : 999);
    assert.equal(tx.to?.toLowerCase(), seller.address.toLowerCase());
    assert.equal(tx.value, usdToBaseUnits("0.01", SERVER_HYPE_USD, 18));
    assert.equal(r.payment?.rail, rail);
    assert.equal(r.payment?.network, rail === "elysium" ? "eip155:99901" : "eip155:999");
    assert.equal(r.payment?.payer, buyer.address);
    assert.ok(r.payment?.explorer?.includes(rail === "elysium" ? "elysium.kinetiq.xyz/explorer/tx/" : "hyperevmscan.io/tx/"), r.payment?.explorer ?? "");
    assert.equal(r.paidHype, "0.000161290322580646");
    assert.equal(signs.transactions, 1);
    assert.equal(signs.typedData, 0);
    // The rail can also be chosen per call.
    const { s: s2, k: k2 } = await setup();
    const r2 = await k2.call("phylax/recipient-check", INPUT, { rail });
    assert.equal(r2.payment?.rail, rail);
    assert.equal((rail === "elysium" ? s2.ely : s2.hevm).sent.length, 1);
    assert.equal(s2.core.exchanged.length, 0);
  });
}

test("insufficient funds on one rail falls back to the next rail", async () => {
  const { s, k } = await setup({ core: { balances: {} } });
  const r = await k.call("phylax/recipient-check", INPUT);
  assert.equal(r.payment?.rail, "elysium");
  assert.equal(s.core.exchanged.length, 0);
  assert.equal(s.ely.sent.length, 1);
  assert.equal(k.spentToday(), "0.01");

  const { k: forced } = await setup({ core: { balances: {} } });
  const e = await rejects(forced.call("phylax/recipient-check", INPUT, { rail: "hypercore" }), "payment_failed");
  assert.equal(e.details.reason, "insufficient_funds");
  assert.equal(e.details.charged, false);
  assert.equal(forced.spentToday(), "0");
});

// ---------------------------------------------------------------------------------------------------------------
// Policy: refused before anything is signed

test("per-call cap: refused before signing", async () => {
  const { s, k, signs } = await setup();
  const e = await rejects(k.call("metron/deep-report", INPUT), "policy_exceeded");
  assert.equal(e.details.limit, "per_call");
  assert.equal(e.details.priceUsd, "0.50");
  await rejects(k.call("phylax/recipient-check", INPUT, { maxUsd: "0.005" }), "policy_exceeded");
  // A per-call maxUsd above the policy never raises the policy's cap.
  await rejects(k.call("metron/deep-report", INPUT, { maxUsd: "5" }), "policy_exceeded");
  assert.deepEqual(signs, { transactions: 0, typedData: 0 });
  assert.equal(s.paidAttempts, 0);
  assert.equal(k.spentToday(), "0");
});

test("daily cap: settled spend counts, the next call that would pass the cap is refused before signing", async () => {
  let clock = Date.parse("2026-12-14T10:00:00Z");
  const { s, k, signs } = await setup({}, { rails: ["elysium"], policy: { maxUsdPerDay: "0.025" }, now: () => clock });
  await k.call("phylax/recipient-check", INPUT);
  await k.call("phylax/recipient-check", INPUT);
  assert.equal(k.spentToday(), "0.02");
  const e = await rejects(k.call("phylax/recipient-check", INPUT), "policy_exceeded");
  assert.equal(e.details.limit, "per_day");
  assert.equal(e.details.spentTodayUsd, "0.02");
  assert.equal(signs.transactions, 2);
  assert.equal(s.paidAttempts, 2);
  const sp = k.spending();
  assert.equal(sp.remainingTodayUsd, "0.005");
  assert.equal(sp.paymentsToday, 2);
  assert.equal(sp.day, "2026-12-14");

  // A new UTC day starts from zero.
  clock = Date.parse("2026-12-15T00:00:01Z");
  assert.equal(k.spentToday(), "0");
  await k.call("phylax/recipient-check", INPUT);
  assert.equal(k.spentToday(), "0.01");
});

test("concurrent calls cannot overshoot the daily cap together", async () => {
  const { k, signs } = await setup({}, { rails: ["elysium"], policy: { maxUsdPerDay: "0.015" } });
  const results = await Promise.allSettled([k.call("phylax/recipient-check", INPUT), k.call("phylax/recipient-check", INPUT)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  assert.equal((rejected.reason as KolyError).code, "policy_exceeded");
  assert.equal(signs.transactions, 1);
});

test("price deviation: a quote far from the live Hyperliquid price is refused before signing", async () => {
  const { s, k, signs } = await setup({}, { priceFeed: fixedPriceFeed("70.0") });
  const e = await rejects(k.call("phylax/recipient-check", INPUT), "price_deviation");
  assert.equal(e.details.quotedHypeUsd, SERVER_HYPE_USD);
  assert.equal(e.details.liveHypeUsd, "70");
  assert.ok((e.details.deviationPct as number) > 11);
  assert.deepEqual(signs, { transactions: 0, typedData: 0 });
  assert.equal(s.paidAttempts, 0);

  // Within the limit it pays; a wider limit can be configured.
  const near = await setup({}, { priceFeed: fixedPriceFeed("63.0") });
  assert.equal((await near.k.call("phylax/recipient-check", INPUT)).ok, true);
  const wide = await setup({}, { priceFeed: fixedPriceFeed("70.0"), policy: { maxPriceDeviationPct: 15 } });
  assert.equal((await wide.k.call("phylax/recipient-check", INPUT)).ok, true);

  const down = await setup({}, { priceFeed: { hypeUsd: async () => Promise.reject(new Error("offline")) } });
  await rejects(down.k.call("phylax/recipient-check", INPUT), "price_unavailable");
  assert.deepEqual(down.signs, { transactions: 0, typedData: 0 });
});

test("tampered requirements (amount, asset, decimals, a dishonest rate) are refused before signing", async () => {
  const tampers: [string, NonNullable<TestServerOptions["tamper"]>, string][] = [
    ["amount", (pr) => pr.accepts.forEach((a) => (a.amount = String(BigInt(a.amount) * 3n))), "quote_mismatch"],
    ["asset", (pr) => pr.accepts.forEach((a) => (a.asset = a.extra.assetTransferMethod === "native-tx" ? "0x00000000000000000000000000000000000000aa" : "USDC:0x6d1e7cde53ba9467b783cb7c530ce054")), "quote_mismatch"],
    ["decimals", (pr) => pr.accepts.forEach((a) => (a.extra.decimals = 6)), "quote_mismatch"],
    // A seller that understates the HYPE rate asks for more HYPE: the amount matches its own rate, the rate does not match the market.
    [
      "rate",
      (pr) =>
        pr.accepts.forEach((a) => {
          a.extra.quote.hypeUsd = "31.0";
          a.amount = usdToBaseUnits(a.extra.quote.priceUsd, "31.0", a.extra.decimals).toString();
        }),
      "price_deviation",
    ],
    // A quote whose dollar price was raised above the cap after the fact.
    ["price", (pr) => pr.accepts.forEach((a) => (a.extra.quote.priceUsd = "0.90")), "policy_exceeded"],
  ];
  for (const [name, tamper, code] of tampers) {
    const { s, k, signs } = await setup({ tamper });
    const e = await rejects(k.call("phylax/recipient-check", INPUT), code);
    assert.ok(e.message.length > 0, name);
    assert.deepEqual(signs, { transactions: 0, typedData: 0 }, name);
    assert.equal(s.paidAttempts, 0, name);
  }
});

test("no wallet: free endpoints work, paid calls are refused with no_rail", async () => {
  const s = await startServer();
  servers.push(s);
  const k = new Koly({ baseUrl: s.url, priceFeed: fixedPriceFeed(SERVER_HYPE_USD) });
  assert.deepEqual(k.rails, []);
  assert.equal((await k.search("payee")).length > 0, true);
  assert.equal((await k.try("phylax/recipient-check", INPUT)).ok, true);
  await rejects(k.call("phylax/recipient-check", INPUT), "no_rail");
  assert.equal(s.paidAttempts, 0);
});

// ---------------------------------------------------------------------------------------------------------------
// Settlement, errors, refunds

test("settlement_pending: the same header is sent again until the payment settles", async () => {
  const { s, k, signs } = await setup({ ely: { receiptPlan: ["timeout", "timeout"] } }, { rails: ["elysium"] });
  const original = s.log.length;
  const r = await k.call("phylax/recipient-check", INPUT);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(s.paidAttempts, 3, "first try + two retries");
  assert.equal(signs.transactions, 1, "signed once");
  assert.equal(new Set(s.ely.sent).size, 1, "one transaction: retries only re-broadcast the same bytes");
  assert.equal(s.log.length - original, 4);
  assert.equal(k.spentToday(), "0.01");
});

test("settlement_pending that never resolves: payment_pending, counted against the daily cap", async () => {
  const { s, k } = await setup({ ely: { receiptStatus: "timeout" } }, { rails: ["elysium"], retry: { attempts: 3, baseDelayMs: 1, maxDelayMs: 2 } });
  const events: PaymentEvent[] = [];
  k.on("payment", (e) => events.push(e));
  const e = await rejects(k.call("phylax/recipient-check", INPUT), "payment_pending");
  assert.equal(e.details.reason, "settlement_pending");
  assert.match(String(e.details.transaction), /^0x[0-9a-f]{64}$/);
  assert.equal(s.paidAttempts, 3);
  assert.equal(k.spentToday(), "0.01");
  assert.equal(events[0]?.status, "unconfirmed");
});

test("400 invalid input: typed error with issues, nothing signed or charged", async () => {
  const { s, k, signs } = await setup();
  const e = await rejects(k.call("phylax/recipient-check", { chain: "solana", address: "nope" }), "invalid_input");
  assert.equal(e.status, 400);
  assert.equal(e.details.charged, false);
  const issues = e.details.issues as { path: string }[];
  assert.deepEqual(issues.map((i) => i.path).sort(), ["address", "chain"]);
  assert.deepEqual(signs, { transactions: 0, typedData: 0 });
  assert.equal(s.paidAttempts, 0);
  assert.equal(k.spentToday(), "0");
  await rejects(k.call("../../etc", {}), "invalid_input");
});

test("502 after settlement: the error, the payment and the refund are returned", async () => {
  const { k } = await setup();
  const events: PaymentEvent[] = [];
  k.on("payment", (e) => events.push(e));
  const r = await k.call("phylax/flaky", INPUT);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.error.code, "skill_failed");
  assert.match(r.error.message, /upstream RPC unavailable/);
  assert.deepEqual(r.refund, { status: "queued" });
  assert.match(r.payment!.transaction, /^0x[0-9a-f]{64}$/);
  assert.equal(r.paidUsd, "0.01");
  assert.equal(events[0]?.refund?.status, "queued");
  assert.equal(k.spentToday(), "0.01", "a settled payment counts until the refund arrives");
});

test("unknown skill and server errors are typed", async () => {
  const { k } = await setup();
  await rejects(k.call("phylax/missing", INPUT), "not_found");
  const dead = new Koly({ baseUrl: "http://127.0.0.1:9", account: buyer, priceFeed: fixedPriceFeed(SERVER_HYPE_USD), timeoutMs: 2_000 });
  await rejects(dead.catalog(), "http_error");
});

test("free trial: output without payment, then trial_limit", async () => {
  const { s, k, signs } = await setup({ trialPerDay: 2 });
  const r = await k.try("phylax/recipient-check", INPUT);
  assert.equal(r.ok, true);
  assert.deepEqual(r.output, { address: seller.address, chain: "elysium", verdict: "no known risks" });
  await k.try("phylax/recipient-check", INPUT);
  await rejects(k.try("phylax/recipient-check", INPUT), "trial_limit");
  await rejects(k.try("phylax/recipient-check", { chain: "x" }), "invalid_input");
  assert.deepEqual(signs, { transactions: 0, typedData: 0 });
  assert.equal(s.paidAttempts, 0);
});

test("the payment header carries the requirement exactly as quoted", async () => {
  const s = await startServer();
  servers.push(s);
  const payloads: PaymentPayload[] = [];
  const k = new Koly({
    baseUrl: s.url,
    account: buyer,
    rails: ["hyperevm", "elysium"],
    clients: s.clients,
    priceFeed: fixedPriceFeed(SERVER_HYPE_USD),
    fetch: async (input, init) => {
      const h = new Headers(init?.headers).get("payment-signature");
      if (h) payloads.push(decodeHeader<PaymentPayload>(h)!);
      return fetch(input, init);
    },
  });
  await k.call("phylax/recipient-check", INPUT);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0]!.accepted.network, "eip155:999");
  assert.equal(payloads[0]!.x402Version, 2);
});

test("a file ledger keeps the daily spend across client restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "koly-sdk-"));
  try {
    const file = join(dir, "spend.jsonl");
    const { k } = await setup({}, { rails: ["elysium"], ledger: fileSpendLedger(file), policy: { maxUsdPerDay: "0.015" } });
    await k.call("phylax/recipient-check", INPUT);
    const { k: again, signs } = await setup({}, { rails: ["elysium"], ledger: fileSpendLedger(file), policy: { maxUsdPerDay: "0.015" } });
    assert.equal(again.spentToday(), "0.01");
    await rejects(again.call("phylax/recipient-check", INPUT), "policy_exceeded");
    assert.equal(signs.transactions, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid configuration is rejected", () => {
  assert.throws(() => new Koly({ policy: { maxUsdPerCall: "ten" } }), KolyError);
  assert.throws(() => new Koly({ rails: ["solana" as never] }), KolyError);
  assert.throws(() => new Koly({ policy: { maxPriceDeviationPct: -1 } }), KolyError);
  const k = new Koly({ account: buyer, rails: ["elysium", "hypercore"] });
  assert.deepEqual(k.rails, ["elysium", "hypercore"]);
  assert.deepEqual(k.policy, { maxUsdPerCall: "0.1", maxUsdPerDay: "2", maxPriceDeviationPct: 3 });
});

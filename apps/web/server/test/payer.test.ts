import assert from "node:assert/strict";
import { test } from "node:test";
import { fixedPriceFeed, MemoryStore, type PaymentRecord } from "@kolyagent/pay/server";
import type { Chains, Net } from "@kolyagent/skills";
import { buyer, QUOTE_KEY, seller } from "../../../../packages/pay/test/helpers.ts";
import { payerAuthMessage } from "../../lib/payer-auth.ts";
import { loadConfig } from "../config.ts";
import type { App } from "../handlers.ts";
import { GovernanceStore } from "../governance.ts";
import { FailureLimiter, ResultCache, TrialLimiter } from "../limits.ts";
import { handlePayerHistory, type PayerHistory } from "../payer.ts";
import { Refunder } from "../refunds.ts";

async function setup() {
  const config = loadConfig({ KOLY_PAY_TO: seller.address, KOLY_QUOTE_KEY: QUOTE_KEY });
  const payments = new MemoryStore();
  const now = Date.now();
  const rec = (over: Partial<PaymentRecord> & Pick<PaymentRecord, "network" | "status" | "at">): PaymentRecord => ({ payer: buyer.address, resource: "/api/v1/skills/phylax/recipient-check", ...over });
  await payments.claim(["tx:eip155:99901:0x11", "quote:q1"], rec({ network: "eip155:99901", transaction: "0x11", amount: "2000000000000000", status: "settled", at: now - 3000 }));
  await payments.claim(["core:x:1", "quote:q2"], rec({ network: "hypercore:mainnet", transaction: "0xcore2", amount: "50000", status: "settled", at: now - 2000, resource: "/api/v1/skills/metron/book-depth" }));
  await payments.claim(["tx:eip155:999:0x33", "quote:q3"], rec({ network: "eip155:999", transaction: "0x33", amount: "9000000000000000", status: "failed", at: now - 1000 }));
  await payments.claim(["tx:eip155:999:0x44", "quote:q4"], rec({ network: "eip155:999", transaction: "0x44", amount: "1", status: "claimed", at: now - 500 }));
  // Someone else's payment: never shown to this buyer.
  await payments.claim(["tx:eip155:99901:0x55", "quote:q5"], rec({ network: "eip155:99901", transaction: "0x55", amount: "7", status: "settled", at: now - 100, payer: seller.address }));

  const refunder = new Refunder({ evm: async () => "0xrefund" }, null);
  await refunder.refund({ rail: "elysium", network: "eip155:99901", payer: buyer.address, amount: "2000000000000000", paymentTx: "0x11", quoteId: "q1", skill: "phylax/recipient-check", reason: "timeout" });

  const app: App = {
    config,
    agents: [],
    facilitator: null,
    priceFeed: fixedPriceFeed("62.5"),
    deps: { net: {} as Net, chains: {} as Chains },
    refunder,
    trial: new TrialLimiter(config.trialPerDay),
    results: new ResultCache(),
    inFlight: new Map(),
    payments,
    ownerGuard: new FailureLimiter(), token: null, governance: new GovernanceStore(null),
  };
  return { app, now };
}

const post = (body: unknown) => new Request("https://koly.test/api/v1/payments", { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

async function signed(issuedAt = new Date().toISOString(), signer = buyer, address: string = buyer.address) {
  return { address, issuedAt, signature: await signer.signMessage({ message: payerAuthMessage(address, issuedAt) }) };
}

test("a valid signature returns only that wallet's payments, newest first, with refunds", async () => {
  const { app } = await setup();
  const r = await handlePayerHistory(app, post(await signed()));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("access-control-allow-origin"), null);
  const body = (await r.json()) as PayerHistory;
  assert.equal(body.address, buyer.address);
  assert.deepEqual(
    body.payments.map((p) => [p.rail, p.skill, p.status]),
    [
      ["hyperevm", "phylax/recipient-check", "failed"],
      ["hypercore", "metron/book-depth", "settled"],
      ["elysium", "phylax/recipient-check", "settled"],
    ],
  );
  assert.equal(body.payments[1]!.hype, "0.0005");
  assert.equal(body.payments[2]!.hype, "0.002");
  assert.equal(body.payments[2]!.refund?.status, "sent");
  assert.match(body.payments[2]!.explorer ?? "", /\/tx\/0x11$/);
  assert.deepEqual(body.total, { settled: 2, hype: "0.0025" });
});

test("a lowercase address in the request still matches", async () => {
  const { app } = await setup();
  const lower = buyer.address.toLowerCase();
  const r = await handlePayerHistory(app, post(await signed(undefined, buyer, lower)));
  assert.equal(r.status, 401, "the message names the address exactly as signed, checksummed by the server");
  const ok = await handlePayerHistory(app, post({ ...(await signed()), address: lower }));
  assert.equal(ok.status, 200);
});

test("a signature from another wallet, or for another address, is refused", async () => {
  const { app } = await setup();
  assert.equal((await handlePayerHistory(app, post(await signed(undefined, seller, buyer.address)))).status, 401);
  const mine = await signed();
  assert.equal((await handlePayerHistory(app, post({ ...mine, address: seller.address }))).status, 401);
});

test("old or future-dated signatures are refused", async () => {
  const { app } = await setup();
  const old = new Date(Date.now() - 11 * 60_000).toISOString();
  const future = new Date(Date.now() + 5 * 60_000).toISOString();
  for (const at of [old, future]) {
    const r = await handlePayerHistory(app, post(await signed(at)));
    assert.equal(r.status, 401);
    assert.equal(((await r.json()) as { error: { code: string } }).error.code, "expired");
  }
});

test("malformed requests get 400 or 413", async () => {
  const { app } = await setup();
  assert.equal((await handlePayerHistory(app, post("not json"))).status, 400);
  assert.equal((await handlePayerHistory(app, post({ address: "0x12", issuedAt: new Date().toISOString(), signature: "0x00" }))).status, 400);
  assert.equal((await handlePayerHistory(app, post({ address: buyer.address, issuedAt: "yesterday", signature: "0x00" }))).status, 400);
  assert.equal((await handlePayerHistory(app, post({ address: buyer.address, issuedAt: new Date().toISOString(), signature: "nope" }))).status, 400);
  assert.equal((await handlePayerHistory(app, post("x".repeat(5000)))).status, 413);
});

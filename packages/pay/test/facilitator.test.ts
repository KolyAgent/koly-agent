import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTransaction, serializeTransaction } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { pickRequirement, signNativeTxPayment, signSpotSendPayment } from "../src/buyer.ts";
import { HypeFacilitator, type Charge } from "../src/facilitator.ts";
import { MAINNET_RAILS } from "../src/networks.ts";
import { fixedPriceFeed } from "../src/price.ts";
import { MemoryStore } from "../src/store.ts";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "../src/types.ts";
import { QUOTE_KEY, buyer, fakeChain, fakeCore, fakeCoreApi, fakeEvmClient, seller, type FakeChain, type FakeCore } from "./helpers.ts";

const T0 = 1_797_000_000_000; // fixed clock, ms

function setup(over: { ely?: Partial<FakeChain>; hevm?: Partial<FakeChain>; core?: Partial<FakeCore>; now?: () => number } = {}) {
  const ely = fakeChain({ chainId: 99901, ...over.ely });
  const hevm = fakeChain({ chainId: 999, ...over.hevm });
  const core = fakeCore({ balances: { [buyer.address.toLowerCase()]: { total: "5.0", hold: "0.0" } }, ...over.core });
  let clock = T0;
  const now = over.now ?? (() => clock);
  const store = new MemoryStore();
  const fac = new HypeFacilitator({
    rails: {
      elysium: { spec: MAINNET_RAILS.elysium, client: fakeEvmClient(ely) },
      hyperevm: { spec: MAINNET_RAILS.hyperevm, client: fakeEvmClient(hevm) },
      hypercore: { spec: MAINNET_RAILS.hypercore, api: fakeCoreApi(core) },
    },
    quoteKey: QUOTE_KEY,
    store,
    priceFeed: fixedPriceFeed("62.123"),
    now,
  });
  return { fac, ely, hevm, core, store, tick: (ms: number) => (clock += ms), clients: { ely: fakeEvmClient(ely), hevm: fakeEvmClient(hevm) } };
}

const charge: Charge = { resource: "/api/skills/phylax/recipient-check", url: "https://example.test/api/skills/phylax/recipient-check", priceUsd: "0.02", payTo: seller.address };

test("402 offers all three rails with sealed quotes and correct amounts", async () => {
  const { fac } = setup();
  const pr = await fac.paymentRequired(charge);
  assert.deepEqual(pr.accepts.map((a) => a.network), ["eip155:99901", "eip155:999", "hypercore:mainnet"]);
  const [e, h, c] = pr.accepts as [PaymentRequirements, PaymentRequirements, PaymentRequirements];
  assert.equal(c.amount, "32195");
  assert.equal(c.asset, "HYPE:0x0d01dc56dcaaca66ad901c959b4011ec");
  assert.equal(e.asset, "0x0000000000000000000000000000000000000000");
  assert.equal(e.amount, h.amount);
  assert.equal(BigInt(e.amount) / 10n ** 10n + 1n, 32195n); // the same price at 18 decimals
  assert.notEqual(e.extra.quote.id, c.extra.quote.id);
  for (const a of pr.accepts) assert.match(a.extra.quote.mac, /^0x[0-9a-f]{64}$/);
});

for (const rail of ["elysium", "hyperevm"] as const) {
  test(`${rail}: a signed native HYPE transfer settles once and only once`, async () => {
    const s = setup();
    const state = rail === "elysium" ? s.ely : s.hevm;
    const pr = await s.fac.paymentRequired(charge);
    const req = pickRequirement(pr, [rail])!;
    const payload = await signNativeTxPayment(req, buyer, fakeEvmClient(state));

    const v = await s.fac.verify(payload, charge);
    assert.deepEqual(v, { isValid: true, payer: buyer.address });

    const r = await s.fac.settle(payload, charge);
    assert.equal(r.success, true, JSON.stringify(r));
    assert.equal(r.payer, buyer.address);
    assert.match(r.transaction, /^0x[0-9a-f]{64}$/);
    assert.equal(state.sent.length, 1);

    const again = await s.fac.settle(payload, charge);
    assert.equal(again.success, false);
    assert.equal(again.errorReason, "quote_already_used");
    assert.equal(state.sent.length, 1, "never broadcast twice");
  });
}

test("hypercore: a signed spotSend settles once, with the ledger hash, using the official SDK body", async () => {
  const s = setup({ core: { ledger: [] } });
  const pr = await s.fac.paymentRequired(charge);
  const req = pickRequirement(pr, ["hypercore"])!;
  const payload = await signSpotSendPayment(req, buyer, { now: () => T0 + 1_000 });
  const action = (payload.payload as { action: { time: number } }).action;
  s.core.ledger = [{ time: action.time, hash: "0xabc123", delta: { type: "spotTransfer", token: "HYPE", amount: "0.00032195", destination: seller.address.toLowerCase(), nonce: action.time } }];

  const r = await s.fac.settle(payload, charge);
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.transaction, "0xabc123");
  assert.equal(s.core.exchanged.length, 1);
  const body = s.core.exchanged[0]!;
  assert.deepEqual(Object.keys(body).sort(), ["action", "expiresAfter", "nonce", "signature", "vaultAddress"]);
  assert.equal(body.nonce, action.time);
  assert.equal((body.action as { amount: string }).amount, "0.00032195");

  const again = await s.fac.settle(payload, charge);
  assert.equal(again.success, false);
  assert.equal(s.core.exchanged.length, 1);
});

test("a quote cannot be moved to a dearer resource, another price or another recipient", async () => {
  const s = setup();
  const pr = await s.fac.paymentRequired(charge);
  const payload = await signNativeTxPayment(pickRequirement(pr, ["elysium"])!, buyer, s.clients.ely);
  for (const other of [{ ...charge, resource: "/api/skills/oracle/deep-report" }, { ...charge, priceUsd: "0.5" }, { ...charge, payTo: buyer.address }]) {
    const v = await s.fac.verify(payload, other);
    assert.equal(v.isValid, false);
    if (!v.isValid) assert.equal(v.invalidReason, "invalid_quote");
  }
});

test("any edit to a sealed requirement breaks its quote", async () => {
  const s = setup();
  const pr = await s.fac.paymentRequired(charge);
  const req = pickRequirement(pr, ["hypercore"])!;
  const edits: ((r: PaymentRequirements) => void)[] = [
    (r) => (r.amount = "1"),
    (r) => (r.extra.quote.hypeUsd = "6212.3"),
    (r) => (r.extra.quote.expiresAt += 3600),
    (r) => (r.extra.quote.mac = `0x${"00".repeat(32)}`),
  ];
  for (const edit of edits) {
    const copy = structuredClone(req);
    edit(copy);
    const payload = await signSpotSendPayment(copy, buyer, { now: () => T0 });
    const v = await s.fac.verify(payload, charge);
    assert.equal(v.isValid, false);
    if (!v.isValid) assert.equal(v.invalidReason, "invalid_quote");
  }
});

test("a quote issued under another key is refused", async () => {
  const s = setup();
  const other = new HypeFacilitator({ rails: { hypercore: { spec: MAINNET_RAILS.hypercore, api: fakeCoreApi(fakeCore()) } }, quoteKey: "22".repeat(32), store: new MemoryStore(), priceFeed: fixedPriceFeed("0.01"), now: () => T0 });
  const forged = await other.paymentRequired(charge);
  const payload = await signSpotSendPayment(forged.accepts[0]!, buyer, { now: () => T0 });
  const v = await s.fac.verify(payload, charge);
  assert.equal(v.isValid, false);
});

test("an expired quote is refused", async () => {
  const s = setup();
  const pr = await s.fac.paymentRequired(charge);
  const payload = await signNativeTxPayment(pickRequirement(pr, ["elysium"])!, buyer, s.clients.ely);
  s.tick(121_000);
  const r = await s.fac.settle(payload, charge);
  assert.equal(r.errorReason, "quote_expired");
  assert.equal(s.ely.sent.length, 0);
});

async function tamperedTx(req: PaymentRequirements, edit: Record<string, unknown>, chainId = 99901) {
  const signed = await signNativeTxPayment(req, buyer, fakeEvmClient(fakeChain({ chainId })));
  const tx = parseTransaction((signed.payload as { transaction: `0x${string}` }).transaction);
  const { r: _r, s: _s, v: _v, yParity: _y, ...unsigned } = tx;
  const transaction = await buyer.signTransaction({ ...(unsigned as object), ...edit } as Parameters<typeof buyer.signTransaction>[0]);
  return { ...signed, payload: { transaction } } as PaymentPayload;
}

test("native-tx: wrong recipient, value, chain, calldata, gas or nonce are refused before broadcast", async () => {
  const s = setup();
  const pr = await s.fac.paymentRequired(charge);
  const req = pickRequirement(pr, ["elysium"])!;
  const cases: [Record<string, unknown>, string][] = [
    [{ to: buyer.address }, "recipient_mismatch"],
    [{ value: BigInt(req.amount) - 1n }, "value_mismatch"],
    [{ value: BigInt(req.amount) + 1n }, "value_mismatch"],
    [{ chainId: 999 }, "invalid_network"],
    [{ data: "0xdeadbeef" }, "invalid_transaction"],
    [{ gas: 5_000_000n }, "invalid_transaction"],
    [{ nonce: 2 }, "invalid_nonce"],
    [{ nonce: 9 }, "invalid_nonce"],
    [{ maxFeePerGas: 1n, maxPriorityFeePerGas: 0n }, "fee_too_low"],
  ];
  for (const [edit, reason] of cases) {
    const payload = await tamperedTx(req, edit);
    const r = await s.fac.settle(payload, charge);
    assert.equal(r.success, false, JSON.stringify(edit, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    assert.equal(r.errorReason, reason, JSON.stringify(edit, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  }
  assert.equal(s.ely.sent.length, 0);
});

test("native-tx: a payment signed for another rail's requirement is refused", async () => {
  const s = setup();
  const pr = await s.fac.paymentRequired(charge);
  const elyReq = pickRequirement(pr, ["elysium"])!;
  const hevmReq = pickRequirement(pr, ["hyperevm"])!;
  // A HyperEVM-signed transaction presented as the Elysium payment.
  const onHevm = await signNativeTxPayment(hevmReq, buyer, s.clients.hevm);
  const r = await s.fac.settle({ ...onHevm, accepted: elyReq }, charge);
  assert.equal(r.errorReason, "invalid_network");
});

test("native-tx: unsigned or garbage transactions and contract recipients that refuse HYPE", async () => {
  const s = setup();
  const pr = await s.fac.paymentRequired(charge);
  const req = pickRequirement(pr, ["elysium"])!;
  const unsigned = serializeTransaction({ type: "eip1559", chainId: 99901, to: seller.address, value: BigInt(req.amount), nonce: 3, gas: 21_000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  for (const transaction of [unsigned, "0x1234", "nothex"]) {
    const r = await s.fac.settle({ x402Version: 2, accepted: req, payload: { transaction } } as PaymentPayload, charge);
    assert.equal(r.success, false);
    assert.ok(["invalid_signature", "invalid_payload"].includes(r.errorReason!), r.errorReason);
  }
  const s2 = setup({ ely: { callReverts: true } });
  const pr2 = await s2.fac.paymentRequired(charge);
  const p2 = await signNativeTxPayment(pickRequirement(pr2, ["elysium"])!, buyer, s2.clients.ely);
  assert.equal((await s2.fac.settle(p2, charge)).errorReason, "recipient_rejects_payment");
});

test("native-tx: insufficient balance, refused broadcast, revert and missing receipt", async () => {
  const poor = setup({ ely: { balance: 1000n } });
  const p1 = await signNativeTxPayment(pickRequirement(await poor.fac.paymentRequired(charge), ["elysium"])!, buyer, poor.clients.ely);
  assert.equal((await poor.fac.settle(p1, charge)).errorReason, "insufficient_funds");

  const refused = setup({ ely: { sendError: "nonce too low" } });
  const p2 = await signNativeTxPayment(pickRequirement(await refused.fac.paymentRequired(charge), ["elysium"])!, buyer, refused.clients.ely);
  const r2 = await refused.fac.settle(p2, charge);
  assert.equal(r2.errorReason, "settlement_failed");
  assert.equal((await refused.fac.settle(p2, charge)).success, false, "a failed payment is not retried into a success");

  const known = setup({ ely: { sendError: "already known" } });
  const p3 = await signNativeTxPayment(pickRequirement(await known.fac.paymentRequired(charge), ["elysium"])!, buyer, known.clients.ely);
  assert.equal((await known.fac.settle(p3, charge)).success, true, "the receipt decides when the bytes were already broadcast");

  const reverted = setup({ ely: { receiptStatus: "reverted" } });
  const p4 = await signNativeTxPayment(pickRequirement(await reverted.fac.paymentRequired(charge), ["elysium"])!, buyer, reverted.clients.ely);
  assert.equal((await reverted.fac.settle(p4, charge)).errorReason, "settlement_failed");

  const slow = setup({ ely: { receiptStatus: "timeout" } });
  const p5 = await signNativeTxPayment(pickRequirement(await slow.fac.paymentRequired(charge), ["elysium"])!, buyer, slow.clients.ely);
  const r5 = await slow.fac.settle(p5, charge);
  assert.equal(r5.errorReason, "settlement_pending");
  assert.match(r5.transaction, /^0x[0-9a-f]{64}$/);
});

test("two concurrent settlements of one payment: exactly one broadcast", async () => {
  const s = setup();
  const p = await signNativeTxPayment(pickRequirement(await s.fac.paymentRequired(charge), ["elysium"])!, buyer, s.clients.ely);
  const results = await Promise.all([s.fac.settle(p, charge), s.fac.settle(p, charge), s.fac.settle(p, charge)]);
  assert.equal(results.filter((r) => r.success).length, 1);
  assert.equal(s.ely.sent.length, 1);
});

test("hypercore: wrong destination, token, amount, chain, time, signer or balance are refused before submission", async () => {
  const s = setup();
  const req = pickRequirement(await s.fac.paymentRequired(charge), ["hypercore"])!;
  const good = await signSpotSendPayment(req, buyer, { now: () => T0 });

  // Re-sign an edited action with the buyer's key, so only the edited field is wrong.
  async function edited(edit: Record<string, unknown>, signer = buyer) {
    const a = { ...(good.payload as unknown as { action: Record<string, unknown> }).action, ...edit };
    const { spotSendTypedData } = await import("../src/hypercore.ts");
    const sig = await signer.signTypedData(spotSendTypedData(a as never));
    return { ...good, payload: { action: a, signature: { r: `0x${sig.slice(2, 66)}`, s: `0x${sig.slice(66, 130)}`, v: parseInt(sig.slice(130, 132), 16) } } } as unknown as PaymentPayload;
  }
  const cases: [PaymentPayload, string][] = [
    [await edited({ destination: buyer.address.toLowerCase() }), "recipient_mismatch"],
    [await edited({ token: "PURR:0xc1fb593aeffbeb02f85e0308e9956a90" }), "invalid_payload"],
    [await edited({ amount: "0.00032194" }), "value_mismatch"],
    [await edited({ amount: "0.000321950" }), "invalid_payload"],
    [await edited({ amount: "1e-4" }), "invalid_payload"],
    [await edited({ hyperliquidChain: "Testnet" }), "invalid_network"],
    [await edited({ time: T0 - 10 * 60_000 }), "invalid_time"],
    [await edited({ time: T0 + 10 * 60_000 }), "invalid_time"],
    [await edited({}, privateKeyToAccount(generatePrivateKey())), "insufficient_funds"],
  ];
  // A valid signature over a different message recovers a different address (an empty account).
  const swapped = structuredClone(good) as { payload: { action: { amount: string } } } & PaymentPayload;
  swapped.payload.action.amount = "5";
  cases.push([swapped, "value_mismatch"]);

  for (const [payload, reason] of cases) {
    const r = await s.fac.settle(payload, charge);
    assert.equal(r.success, false);
    assert.equal(r.errorReason, reason, JSON.stringify((payload.payload as { action: unknown }).action));
  }
  assert.equal(s.core.exchanged.length, 0);
});

test("hypercore: balance on hold does not count, and a refusal or a lost answer is never a success", async () => {
  const held = setup({ core: { balances: { [buyer.address.toLowerCase()]: { total: "1.0", hold: "0.99990000" } } } });
  const p1 = await signSpotSendPayment(pickRequirement(await held.fac.paymentRequired(charge), ["hypercore"])!, buyer, { now: () => T0 });
  assert.equal((await held.fac.settle(p1, charge)).errorReason, "insufficient_funds");

  const refused = setup({ core: { exchangeAnswer: { status: "err", response: "Insufficient balance for token transfer" } } });
  const p2 = await signSpotSendPayment(pickRequirement(await refused.fac.paymentRequired(charge), ["hypercore"])!, buyer, { now: () => T0 });
  const r2 = await refused.fac.settle(p2, charge);
  assert.equal(r2.errorReason, "settlement_failed");
  assert.match(r2.detail!, /Insufficient balance/);

  const lost = setup({ core: { exchangeThrows: true } });
  const p3 = await signSpotSendPayment(pickRequirement(await lost.fac.paymentRequired(charge), ["hypercore"])!, buyer, { now: () => T0 });
  assert.equal((await lost.fac.settle(p3, charge)).errorReason, "settlement_pending");
});

test("malformed envelopes", async () => {
  const s = setup();
  const pr: PaymentRequired = await s.fac.paymentRequired(charge);
  const req = pr.accepts[0]!;
  for (const bad of [null, 1, "x", {}, { x402Version: 1, accepted: req, payload: {} }, { x402Version: 2, accepted: { ...req, scheme: "upto" }, payload: {} }, { x402Version: 2, accepted: { ...req, network: "eip155:1" }, payload: {} }]) {
    const v = await s.fac.verify(bad, charge);
    assert.equal(v.isValid, false);
  }
});

test("native-tx: the same header sent again after settlement_pending finishes that payment, once", async () => {
  const s = setup({ ely: { receiptStatus: "timeout" } });
  const req = pickRequirement(await s.fac.paymentRequired(charge), ["elysium"])!;
  const payload = await signNativeTxPayment(req, buyer, fakeEvmClient(s.ely));
  assert.equal((await s.fac.settle(payload, charge)).errorReason, "settlement_pending");
  s.ely.nonce += 1; // the transfer is in the mempool now
  assert.equal((await s.fac.settle(payload, charge)).errorReason, "settlement_pending", "still no receipt");

  // Another transaction for the same quote cannot take over the pending one.
  const other = await signNativeTxPayment(req, buyer, fakeEvmClient(s.ely));
  assert.equal((await s.fac.settle(other, charge)).errorReason, "quote_already_used");

  s.ely.receiptStatus = "success";
  const [a, b] = await Promise.all([s.fac.settle(payload, charge), s.fac.settle(payload, charge)]);
  assert.equal([a, b].filter((r) => r.success).length, 1, JSON.stringify([a, b]));
  assert.equal((await s.fac.settle(payload, charge)).errorReason, "quote_already_used");
});

test("hypercore: after a lost answer, the same action resumes from the ledger without a second submission", async () => {
  const s = setup({ core: { exchangeThrows: true } });
  const req = pickRequirement(await s.fac.paymentRequired(charge), ["hypercore"])!;
  const payload = await signSpotSendPayment(req, buyer, { now: () => T0 + 1_000 });
  const action = (payload.payload as { action: { time: number; amount: string } }).action;
  assert.equal((await s.fac.settle(payload, charge)).errorReason, "settlement_pending");

  // A different action signed with the same time (here: paying the buyer's own address) must not resume it.
  const forged = await signSpotSendPayment({ ...req, payTo: buyer.address }, buyer, { now: () => T0 + 1_000 });
  assert.equal((await s.fac.settle({ ...forged, accepted: req }, charge)).errorReason, "quote_already_used");

  s.core.exchangeThrows = false;
  s.core.ledger = [{ time: action.time, hash: "0xfeed", delta: { type: "spotTransfer", token: "HYPE", amount: action.amount, destination: seller.address.toLowerCase(), nonce: action.time } }];
  const r = await s.fac.settle(payload, charge);
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.transaction, "0xfeed");
  assert.equal(s.core.exchanged.length, 0, "it had landed, so nothing is submitted again");
  assert.equal((await s.fac.settle(payload, charge)).errorReason, "quote_already_used");
});

test("hypercore: a lost send that never landed is submitted again with the same signature", async () => {
  const s = setup({ core: { exchangeThrows: true } });
  const req = pickRequirement(await s.fac.paymentRequired(charge), ["hypercore"])!;
  const payload = await signSpotSendPayment(req, buyer, { now: () => T0 + 1_000 });
  assert.equal((await s.fac.settle(payload, charge)).errorReason, "settlement_pending");
  s.core.exchangeThrows = false;
  const r = await s.fac.settle(payload, charge);
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(s.core.exchanged.length, 1);
  assert.deepEqual(s.core.exchanged[0]!.signature, (payload.payload as { signature: unknown }).signature);
});

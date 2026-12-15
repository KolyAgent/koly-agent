import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, keccak256, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { usdToBaseUnits } from "../src/amounts.ts";
import { paymentCall, pickRequirement, railOf, sendNativeTxPayment, signNativeTxPayment } from "../src/buyer.ts";
import { HypeFacilitator, discountedUsd, MAX_DISCOUNT_BPS, type Charge } from "../src/facilitator.ts";
import { elysium, MAINNET_RAILS, tokenRail } from "../src/networks.ts";
import { fixedPriceFeed, fixedTokenPriceFeed, multiplyDecimals, tokenUsdFromMontra, type TokenPriceFeed } from "../src/price.ts";
import { MemoryStore } from "../src/store.ts";
import type { PaymentPayload, PaymentRequirements } from "../src/types.ts";
import { QUOTE_KEY, buyer, fakeChain, fakeEvmClient, seller, type FakeChain } from "./helpers.ts";

const TOKEN = "0x00000000000000000000000000000000000c0170" as const;
const KOLY = tokenRail(elysium, TOKEN);
const ERC20 = parseAbi(["function transfer(address to, uint256 amount) returns (bool)", "event Transfer(address indexed from, address indexed to, uint256 value)"]);
const T0 = 1_797_000_000_000;

function setup(over: { ely?: Partial<FakeChain>; tokenPrice?: TokenPriceFeed; discount?: (holder: `0x${string}`) => Promise<number> } = {}) {
  const ely = fakeChain({ chainId: 99901, ...over.ely });
  const client = fakeEvmClient(ely);
  const store = new MemoryStore();
  const fac = new HypeFacilitator({
    rails: {
      elysium: { spec: MAINNET_RAILS.elysium, client },
      koly: { spec: KOLY, client, price: over.tokenPrice ?? fixedTokenPriceFeed("0.0001") },
    },
    quoteKey: QUOTE_KEY,
    store,
    priceFeed: fixedPriceFeed("62.123"),
    now: () => T0,
    ...(over.discount ? { discount: over.discount } : {}),
  });
  return { fac, ely, client, store };
}

const charge: Charge = { resource: "/api/v1/skills/phylax/recipient-check", url: "https://example.test/api/v1/skills/phylax/recipient-check", priceUsd: "0.02", payTo: seller.address };

test("402 offers $KOLY on Elysium next to HYPE, priced at the token's rate and sealed", async () => {
  const { fac } = setup();
  const pr = await fac.paymentRequired(charge);
  assert.deepEqual(pr.accepts.map((a) => [a.network, a.extra.assetTransferMethod]), [
    ["eip155:99901", "native-tx"],
    ["eip155:99901", "erc20-tx"],
  ]);
  const koly = pickRequirement(pr, ["koly"])!;
  assert.equal(railOf(koly), "koly");
  assert.equal(koly.asset, TOKEN);
  assert.equal(koly.extra.name, "KOLY");
  assert.equal(koly.amount, (200n * 10n ** 18n).toString(), "$0.02 at $0.0001 is 200 KOLY");
  assert.equal(koly.extra.quote.assetUsd, "0.0001");
  assert.equal(pickRequirement(pr, ["elysium"])!.extra.quote.assetUsd, undefined, "HYPE quotes carry no token price");
});

test("without a token price the 402 still offers HYPE", async () => {
  const { fac } = setup({ tokenPrice: { tokenUsd: async () => Promise.reject(new Error("Montra down")) } });
  const pr = await fac.paymentRequired(charge);
  assert.deepEqual(pr.accepts.map((a) => a.extra.assetTransferMethod), ["native-tx"]);
});

test("koly: a signed transfer(payTo, amount) settles once and is recorded as the token", async () => {
  const s = setup();
  const req = pickRequirement(await s.fac.paymentRequired(charge), ["koly"])!;
  const payload = await signNativeTxPayment(req, buyer, s.client);
  assert.deepEqual(await s.fac.verify(payload, charge), { isValid: true, payer: buyer.address });
  const r = await s.fac.settle(payload, charge);
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(s.ely.sent.length, 1);
  const record = await s.store.get(`quote:${req.extra.quote.id.toLowerCase()}`);
  assert.equal(record?.status, "settled");
  assert.equal(record?.asset, TOKEN);
  const again = await s.fac.settle(payload, charge);
  assert.equal(again.errorReason, "quote_already_used");
  assert.equal(s.ely.sent.length, 1, "never broadcast twice");
});

async function signedWith(req: PaymentRequirements, tx: { to: `0x${string}`; value?: bigint; data?: Hex }): Promise<PaymentPayload> {
  const transaction = await buyer.signTransaction({ type: "eip1559", chainId: 99901, nonce: 3, gas: 60_000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n, value: 0n, ...tx });
  return { x402Version: 2, accepted: req, payload: { transaction } };
}

test("koly: another recipient, another amount, attached HYPE or a short balance are refused before broadcast", async () => {
  const s = setup();
  const req = pickRequirement(await s.fac.paymentRequired(charge), ["koly"])!;
  const transfer = (to: `0x${string}`, amount: bigint) => encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [to, amount] });
  const cases: [PaymentPayload, string][] = [
    [await signedWith(req, { to: TOKEN, data: transfer(buyer.address, BigInt(req.amount)) }), "value_mismatch"],
    [await signedWith(req, { to: TOKEN, data: transfer(seller.address, BigInt(req.amount) - 1n) }), "value_mismatch"],
    [await signedWith(req, { to: TOKEN, value: 1n, data: transfer(seller.address, BigInt(req.amount)) }), "invalid_transaction"],
    [await signedWith(req, { to: seller.address, value: BigInt(req.amount) }), "recipient_mismatch"],
  ];
  for (const [payload, reason] of cases) {
    const r = await s.fac.settle(payload, charge);
    assert.equal(r.errorReason, reason, JSON.stringify(r));
  }
  const poor = setup({ ely: { tokenBalance: 1n } });
  const req2 = pickRequirement(await poor.fac.paymentRequired(charge), ["koly"])!;
  const r = await poor.fac.settle(await signNativeTxPayment(req2, buyer, poor.client), charge);
  assert.equal(r.errorReason, "insufficient_funds");
  assert.equal(s.ely.sent.length + poor.ely.sent.length, 0);
});

test("koly: a HYPE requirement relabelled as the token, or the token's quote paid in HYPE, is refused", async () => {
  const s = setup();
  const pr = await s.fac.paymentRequired(charge);
  const hype = pickRequirement(pr, ["elysium"])!;
  const relabelled = { ...hype, asset: TOKEN, extra: { ...hype.extra, assetTransferMethod: "erc20-tx" as const, name: "KOLY" } };
  const r1 = await s.fac.settle(await signedWith(relabelled, paymentCall(relabelled)), charge);
  assert.equal(r1.errorReason, "invalid_quote");
  const koly = pickRequirement(pr, ["koly"])!;
  const r2 = await s.fac.settle(await signedWith(koly, { to: seller.address, value: BigInt(koly.amount) }), charge);
  assert.equal(r2.errorReason, "recipient_mismatch");
});

test("koly: a browser-sent transfer with the quote id after its arguments settles on its Transfer event", async () => {
  const s = setup();
  const req = pickRequirement(await s.fac.paymentRequired(charge), ["koly"])!;
  const sentTxs: { to: `0x${string}`; value: bigint; data: Hex }[] = [];
  const payload = await sendNativeTxPayment(req, async (tx) => {
    sentTxs.push(tx);
    const hash = keccak256(tx.data);
    s.ely.mined[hash] = { from: buyer.address, to: tx.to, value: tx.value, input: tx.data, chainId: 99901 };
    return hash;
  });
  const sent = sentTxs[0];
  assert.ok(sent);
  const call = paymentCall(req);
  assert.equal(sent.to.toLowerCase(), TOKEN);
  assert.equal(sent.data, `${call.data}${req.extra.quote.id.slice(2)}`);

  // No Transfer event: a token that returns false instead of reverting must not count as paid.
  const noEvent = await s.fac.settle(payload, charge);
  assert.equal(noEvent.errorReason, "settlement_failed");

  s.ely.receiptLogs = [
    {
      address: TOKEN,
      topics: encodeEventTopics({ abi: ERC20, eventName: "Transfer", args: { from: buyer.address, to: seller.address } }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }], [BigInt(req.amount)]),
    },
  ];
  const r = await s.fac.settle(payload, charge);
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal((await s.fac.settle(payload, charge)).success, false, "one transfer pays one call");
});

test("holder discount: named holder gets a lower amount on every rail, sealed to that address", async () => {
  const s = setup({ discount: async (h) => (h === buyer.address ? 1000 : 0) });
  const plain = await s.fac.paymentRequired(charge);
  const held = await s.fac.paymentRequired(charge, undefined, { holder: buyer.address });
  const k = pickRequirement(held, ["koly"])!;
  assert.equal(k.amount, (180n * 10n ** 18n).toString(), "10% off 200 KOLY");
  assert.equal(k.extra.quote.discountBps, 1000);
  assert.equal(k.extra.quote.holder, buyer.address);
  assert.equal(k.extra.quote.priceUsd, "0.02", "the list price stays in the quote");
  const e = pickRequirement(held, ["elysium"])!;
  assert.equal(e.amount, usdToBaseUnits("0.018", "62.123", 18).toString());
  assert.ok(BigInt(e.amount) < BigInt(pickRequirement(plain, ["elysium"])!.amount));
  assert.equal(pickRequirement(plain, ["elysium"])!.extra.quote.discountBps, undefined);

  const stranger = await s.fac.paymentRequired(charge, undefined, { holder: seller.address });
  assert.equal(pickRequirement(stranger, ["koly"])!.extra.quote.discountBps, undefined, "no tier, no discount");
});

test("holder discount: only the holder may pay the quote, and nobody can edit the discount", async () => {
  const s = setup({ discount: async () => 2500 });
  const held = await s.fac.paymentRequired(charge, undefined, { holder: buyer.address });
  const e = pickRequirement(held, ["elysium"])!;

  const other = privateKeyToAccount(generatePrivateKey());
  const fromOther = await signNativeTxPayment(e, other, s.client);
  const r = await s.fac.settle(fromOther, charge);
  assert.equal(r.errorReason, "discount_not_eligible");
  assert.equal(s.ely.sent.length, 0);

  const deeper = { ...e, extra: { ...e.extra, quote: { ...e.extra.quote, discountBps: 5000 } } };
  assert.equal((await s.fac.settle(await signNativeTxPayment(deeper, buyer, s.client), charge)).errorReason, "invalid_quote");

  const ok = await s.fac.settle(await signNativeTxPayment(e, buyer, s.client), charge);
  assert.equal(ok.success, true, JSON.stringify(ok));
});

test("holder discount: a failing lookup or an absurd answer never breaks the quote", async () => {
  const failing = setup({ discount: async () => Promise.reject(new Error("rpc down")) });
  const pr = await failing.fac.paymentRequired(charge, undefined, { holder: buyer.address });
  assert.equal(pickRequirement(pr, ["elysium"])!.extra.quote.discountBps, undefined);
  const greedy = setup({ discount: async () => 99_999 });
  const g = pickRequirement(await greedy.fac.paymentRequired(charge, undefined, { holder: buyer.address }), ["elysium"])!;
  assert.equal(g.extra.quote.discountBps, MAX_DISCOUNT_BPS);
});

test("discountedUsd and multiplyDecimals are exact", () => {
  assert.equal(discountedUsd("0.02", 0), "0.02");
  assert.equal(discountedUsd("0.02", 1000), "0.018");
  assert.equal(discountedUsd("0.003", 2500), "0.00225");
  assert.equal(multiplyDecimals("0.000000135722085633970542131780987595", "60.8525"), "0.000008259028216041");
  assert.equal(multiplyDecimals("2", "3.5"), "7");
  assert.throws(() => multiplyDecimals("-1", "2"));
});

test("Montra token cards: HYPE-paired price times our HYPE rate, else the dollar price, else an error", () => {
  const card = { price: "0.000000135722085633970542131780987595", priceUsd: 0.000008259028216041193, quote: { native: true, symbol: "HYPE" } };
  assert.equal(tokenUsdFromMontra(card, "60.8525"), "0.000008259028216041");
  assert.equal(tokenUsdFromMontra({ price: "5", priceUsd: 0.25, quote: { native: false } }, "60"), "0.25");
  assert.throws(() => tokenUsdFromMontra({ price: "0", quote: { native: true } }, "60"));
  assert.throws(() => tokenUsdFromMontra(null, "60"));
  assert.throws(() => tokenUsdFromMontra({ quote: { native: false } }, "60"));
});

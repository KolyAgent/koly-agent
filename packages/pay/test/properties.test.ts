// Property-based tests: each property is checked against many generated inputs, not a few hand-picked ones.
import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { decodeHeader, encodeHeader } from "../src/encoding.ts";
import { quoteIsAuthentic, sealQuote } from "../src/quote.ts";
import type { PaymentRequirements, Quote } from "../src/types.ts";

const KEY = Buffer.alloc(32, 7);
const hex = (bytes: number) => fc.uint8Array({ minLength: bytes, maxLength: bytes }).map((b) => `0x${Buffer.from(b).toString("hex")}` as const);

const sealedRequirement = fc
  .record({
    id: hex(32),
    resource: fc.string(),
    priceUsd: fc.string(),
    hypeUsd: fc.string(),
    issuedAt: fc.nat(),
    expiresAt: fc.nat(),
    network: fc.constantFrom("eip155:99901", "eip155:999", "hypercore:mainnet"),
    amount: fc.bigInt({ min: 1n, max: 10n ** 30n }).map(String),
    payTo: hex(20),
  })
  .map(({ network, amount, payTo, ...quote }): PaymentRequirements => {
    const req = {
      scheme: "exact" as const,
      network,
      amount,
      asset: "0x0000000000000000000000000000000000000000",
      payTo,
      maxTimeoutSeconds: 120,
      extra: { assetTransferMethod: "native-tx" as const, name: "HYPE" as const, decimals: 18, quote: { ...quote, mac: "0x" } as Quote },
    };
    req.extra.quote.mac = sealQuote(KEY, quote, req);
    return req;
  });

test("headers: any JSON value comes back unchanged from encode then decode", () => {
  fc.assert(
    fc.property(fc.jsonValue(), (value) => {
      assert.deepEqual(decodeHeader(encodeHeader(value)), JSON.parse(JSON.stringify(value)));
    }),
  );
});

test("headers: decoding arbitrary text returns a value or null and never throws", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 200 }), (text) => {
      decodeHeader(text);
    }),
  );
});

test("quotes: a sealed quote is authentic", () => {
  fc.assert(fc.property(sealedRequirement, (req) => assert.equal(quoteIsAuthentic(KEY, req), true)));
});

test("quotes: changing the amount, the recipient or the expiry breaks the seal", () => {
  fc.assert(
    fc.property(sealedRequirement, fc.bigInt({ min: 1n, max: 10n ** 30n }), hex(20), fc.nat(), (req, amount, payTo, expiresAt) => {
      if (String(amount) !== req.amount) assert.equal(quoteIsAuthentic(KEY, { ...req, amount: String(amount) }), false);
      if (payTo !== req.payTo.toLowerCase()) assert.equal(quoteIsAuthentic(KEY, { ...req, payTo }), false);
      if (expiresAt !== req.extra.quote.expiresAt) assert.equal(quoteIsAuthentic(KEY, { ...req, extra: { ...req.extra, quote: { ...req.extra.quote, expiresAt } } }), false);
    }),
  );
});

test("quotes: a seal made with another key is refused", () => {
  fc.assert(
    fc.property(sealedRequirement, fc.uint8Array({ minLength: 32, maxLength: 32 }), (req, other) => {
      fc.pre(!Buffer.from(other).equals(KEY));
      assert.equal(quoteIsAuthentic(Buffer.from(other), req), false);
    }),
  );
});

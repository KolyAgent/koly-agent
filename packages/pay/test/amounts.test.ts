import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDecimal, parseDecimal, parseDecimalLenient, usdToBaseUnits } from "../src/amounts.ts";
import { decodeHeader, encodeHeader } from "../src/encoding.ts";

test("parseDecimal and formatDecimal round-trip", () => {
  assert.equal(parseDecimal("1", 8), 100_000_000n);
  assert.equal(parseDecimal("0.00000001", 8), 1n);
  assert.equal(parseDecimal("12.5", 18), 12_500_000_000_000_000_000n);
  assert.equal(formatDecimal(32_200n, 8), "0.000322");
  assert.equal(formatDecimal(200_000_000n, 8), "2");
  assert.equal(formatDecimal(0n, 8), "0");
  for (const v of ["0.1", "7", "123.00000001"]) assert.equal(formatDecimal(parseDecimal(v, 8), 8), v);
});

test("parseDecimal refuses malformed and over-precise input", () => {
  for (const bad of ["", "-1", "1e5", "0x10", "1.", ".5", " 1", "1,5", "NaN"]) assert.throws(() => parseDecimal(bad, 8), bad);
  assert.throws(() => parseDecimal("0.000000001", 8));
  assert.equal(parseDecimalLenient("0.123456789", 8), 12_345_678n);
});

test("usdToBaseUnits rounds up, never short-changing the seller", () => {
  // $0.02 at $62.123 per HYPE = 0.000321941… HYPE → rounded up at 8 decimals.
  assert.equal(usdToBaseUnits("0.02", "62.123", 8), 32_195n);
  const wei = usdToBaseUnits("0.02", "62.123", 18);
  assert.ok(wei * 62_123n >= 20_000_000_000_000_000n * 1000n);
  assert.ok((wei - 1n) * 62_123n < 20_000_000_000_000_000n * 1000n);
  assert.equal(usdToBaseUnits("62", "62", 8), 100_000_000n);
  assert.throws(() => usdToBaseUnits("1", "0", 8));
});

test("header encoding round-trips unicode JSON and rejects junk", () => {
  const v = { a: "héllo ✓", n: 1, list: [1, 2] };
  assert.deepEqual(decodeHeader(encodeHeader(v)), v);
  assert.equal(decodeHeader("%%%"), null);
  assert.equal(decodeHeader(""), null);
  assert.equal(decodeHeader(null), null);
});

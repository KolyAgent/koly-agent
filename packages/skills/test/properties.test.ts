// Property-based tests: each property is checked against many generated inputs, not a few hand-picked ones.
import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { stripTags } from "../src/agents/pheme/text.ts";
import { decodeVarint, encodeVarint, runeFromName, runeName, U128_MAX } from "../src/agents/stele/runes.ts";

const u128 = fc.bigInt({ min: 0n, max: U128_MAX });

test("runes: every 128-bit value survives LEB128 encode then decode", () => {
  fc.assert(
    fc.property(u128, (n) => {
      const bytes = Uint8Array.from(encodeVarint(n));
      assert.deepEqual(decodeVarint(bytes), { ok: true, value: n, length: bytes.length });
    }),
  );
});

test("runes: decoding arbitrary bytes returns a result and never throws", () => {
  fc.assert(
    fc.property(fc.uint8Array({ maxLength: 40 }), (bytes) => {
      const r = decodeVarint(bytes);
      assert.ok(r.ok ? r.value <= U128_MAX : ["overlong", "overflow", "unterminated"].includes(r.error));
    }),
  );
});

test("runes: a rune's name maps back to the same number", () => {
  fc.assert(fc.property(u128, (n) => assert.equal(runeFromName(runeName(n)), n)));
});

test("text: stripTags leaves no tag behind, whatever the markup", () => {
  const markup = fc.array(fc.constantFrom("<", ">", "/", "script", "b", "a", " ", "x", "<!--", "-->", "\n"), { maxLength: 40 }).map((parts) => parts.join(""));
  fc.assert(
    fc.property(fc.oneof(markup, fc.string()), (html) => {
      assert.doesNotMatch(stripTags(html), /<[^>]*>/);
    }),
  );
});

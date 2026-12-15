import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { bytesToHex, checkTaprootScriptPath, hexToBytes, OP, parseTx, sha256, tapscriptOf } from "../src/agents/stele/btc.ts";
import { decodeBody, decodeInscriptionIdField, inscriptionsOf, parseInscriptionId } from "../src/agents/stele/envelope.ts";
import { inspectModel, sniff } from "../src/agents/stele/formats.ts";
import {
  commitment,
  decipher,
  decodeVarint,
  encodeVarint,
  formatAmount,
  minimumAtHeight,
  mintWindow,
  RESERVED,
  reservedRune,
  runeFromName,
  runeName,
  spacedName,
  supplyOf,
  U128_MAX,
  unlockHeight,
} from "../src/agents/stele/runes.ts";
import { buildTx, envelope, fixtureHex, P2TR, revealTx, revealWitness, runestoneScript, script, utf8 } from "./stele-fakes.ts";

const INS0 = "6fb976ab49dcec017f1e201e84395983204ae1a7c2abf7ced0a85d692e442799";
const INS0_COMMIT = "274bda6667e60bedede0d87f351220da4089427e6122f7d0bbd8e662b3796358";
const DOG = "e79134080a83fe3e0e06ed6990c5a9b63b362313341745707a2bff7d788a1375";
const FEHU = "2bb85f4b004be6da54f766c17c1e855187327112c231ef2ff35ebad0ea67c69e";

const tx = (hex: string) => parseTx(hexToBytes(hex));

// ---------------------------------------------------------------------------------------------------------------
// Transactions and taproot

test("parseTx recomputes the txid of real transactions", () => {
  for (const id of [INS0, INS0_COMMIT, DOG, FEHU]) assert.equal(tx(fixtureHex(id)).txid, id);
});

test("parseTx rejects truncated and padded transactions", () => {
  const hex = fixtureHex(DOG);
  assert.throws(() => tx(hex.slice(0, -10)));
  assert.throws(() => tx(hex + "00"));
});

test("inscription 0's script is committed in its commit output's taproot key, and a changed byte breaks it", () => {
  const reveal = tx(fixtureHex(INS0));
  const commit = tx(fixtureHex(INS0_COMMIT));
  const ts = tapscriptOf(reveal.inputs[0]!.witness)!;
  const prev = commit.outputs[reveal.inputs[0]!.prevVout]!.script;
  const ok = checkTaprootScriptPath(ts.script, ts.controlBlock, prev);
  assert.equal(ok.controlBlockValid, true);
  assert.equal(ok.leafVersion, 0xc0);
  assert.equal(ok.commitsToOutputKey, true);
  const bad = Uint8Array.from(ts.script);
  bad[bad.length - 2]! ^= 1;
  assert.equal(checkTaprootScriptPath(bad, ts.controlBlock, prev).commitsToOutputKey, false);
  assert.equal(checkTaprootScriptPath(ts.script, Uint8Array.from([...ts.controlBlock, 1, 2, 3]), prev).controlBlockValid, false);
  assert.equal(checkTaprootScriptPath(ts.script, ts.controlBlock.subarray(0, 32), prev).controlBlockValid, false);
});

// ---------------------------------------------------------------------------------------------------------------
// Envelopes

test("inscription 0: one PNG envelope, body split over two pushes", () => {
  const [ins, ...rest] = inscriptionsOf(tx(fixtureHex(INS0)));
  assert.equal(rest.length, 0);
  assert.equal(ins!.contentType, "image/png");
  assert.equal(ins!.body!.length, 793);
  assert.equal(ins!.bodyPushes, 2);
  assert.equal(sniff(ins!.body!), "png");
  assert.equal(bytesToHex(ins!.body!.subarray(0, 8)), "89504e470d0a1a0a");
});

test("a body split over many pushes of different push opcodes is joined in order", () => {
  const parts = [utf8("hello "), new Uint8Array(300).fill(0x61), new Uint8Array(70_000).fill(0x62).subarray(0, 520), utf8("!")];
  const t = tx(revealTx(envelope([[1, utf8("text/plain")]], parts)).hex);
  const [ins] = inscriptionsOf(t);
  assert.equal(ins!.bodyPushes, 4);
  assert.equal(ins!.body!.length, 6 + 300 + 520 + 1);
  assert.equal(new TextDecoder().decode(ins!.body!.subarray(0, 6)), "hello ");
  assert.equal(ins!.body![ins!.body!.length - 1], 0x21);
});

test("several envelopes in one input and across inputs get consecutive indexes", () => {
  const a = script(...envelope([[1, utf8("text/plain")]], [utf8("a")]), ...envelope([[1, utf8("text/plain")]], [utf8("b")]));
  const b = script(...envelope([[1, utf8("application/json")]], [utf8("{}")]));
  const t = tx(buildTx([{ witness: revealWitness(a) }, { witness: revealWitness(b) }], [{ script: P2TR }]).hex);
  const all = inscriptionsOf(t);
  assert.deepEqual(
    all.map((i) => [i.index, i.input, i.offset, new TextDecoder().decode(i.body!)]),
    [
      [0, 0, 0, "a"],
      [1, 0, 1, "b"],
      [2, 1, 0, "{}"],
    ],
  );
});

test("an envelope without a content type still has its body; one without a body tag has none", () => {
  const t = tx(revealTx(envelope([], [utf8("raw")]), envelope([[1, utf8("text/plain")]])).hex);
  const [a, b] = inscriptionsOf(t);
  assert.equal(a!.contentType, null);
  assert.equal(new TextDecoder().decode(a!.body!), "raw");
  assert.equal(b!.contentType, "text/plain");
  assert.equal(b!.body, null);
});

test("fields: parent and delegate ids, pointer, metaprotocol, chunked metadata, rune, and the anomaly flags", () => {
  const parentTxid = "ab".repeat(31) + "cd";
  const idBytes = (txid: string, index: number) => {
    const idx: number[] = [];
    for (let n = index; n > 0; n = Math.floor(n / 256)) idx.push(n % 256);
    return Uint8Array.from([...Buffer.from(txid, "hex").reverse(), ...idx]);
  };
  const t = tx(
    revealTx(
      envelope(
        [
          [1, utf8("text/plain")],
          [3, idBytes(parentTxid, 0)],
          [3, idBytes(parentTxid, 300)],
          [3, new Uint8Array(5)], // not an id
          [11, idBytes(parentTxid, 7)],
          [2, Uint8Array.of(0x10, 0x27)], // pointer 10000
          [7, utf8("brc-20")],
          [5, Uint8Array.of(0xa1, 0x61)],
          [5, Uint8Array.of(0x78, 0x01)],
          [13, Uint8Array.of(0x01)],
          [22, utf8("x")], // unknown even tag
          [9, utf8("br")],
          [9, utf8("gzip")], // duplicate
        ],
        [utf8("x")],
      ),
    ).hex,
  );
  const [ins] = inscriptionsOf(t);
  assert.deepEqual(ins!.parents, [`${parentTxid}i0`, `${parentTxid}i300`]);
  assert.equal(ins!.invalidParents.length, 1);
  assert.equal(ins!.delegate, `${parentTxid}i7`);
  assert.equal(ins!.pointer, 10000n);
  assert.equal(ins!.metaprotocol, "brc-20");
  assert.equal(bytesToHex(ins!.metadata!), "a1617801");
  assert.equal(bytesToHex(ins!.rune!), "01");
  assert.equal(ins!.contentEncoding, "br");
  assert.equal(ins!.duplicateField, true);
  assert.equal(ins!.unrecognizedEvenField, true);
  assert.deepEqual(ins!.unknownTags, [22]);
});

test("an odd number of field pushes is an incomplete field; OP_1 as a tag sets pushnum", () => {
  const t = tx(revealTx([OP.OP_0, OP.OP_IF, utf8("ord"), OP.OP_1, utf8("text/plain"), Uint8Array.of(7), OP.OP_ENDIF]).hex);
  const [ins] = inscriptionsOf(t);
  assert.equal(ins!.contentType, "text/plain");
  assert.equal(ins!.pushnum, true);
  assert.equal(ins!.incompleteField, true);
});

test("a non-push opcode inside an envelope voids it; a broken script voids the whole input", () => {
  const voided = tx(revealTx([OP.OP_0, OP.OP_IF, utf8("ord"), 0xac, OP.OP_ENDIF], envelope([[1, utf8("text/plain")]], [utf8("ok")])).hex);
  const all = inscriptionsOf(voided);
  assert.equal(all.length, 1);
  assert.equal(new TextDecoder().decode(all[0]!.body!), "ok");

  const good = script(...envelope([[1, utf8("text/plain")]], [utf8("lost")]));
  const broken = Uint8Array.from([...good, OP.OP_PUSHDATA1]); // push length missing
  assert.equal(inscriptionsOf(tx(buildTx([{ witness: revealWitness(broken) }], [{ script: P2TR }]).hex)).length, 0);
});

test("an unterminated envelope is not an inscription, and an envelope needs a taproot-shaped witness", () => {
  assert.equal(inscriptionsOf(tx(revealTx([OP.OP_0, OP.OP_IF, utf8("ord"), Uint8Array.of(1), utf8("x")]).hex)).length, 0);
  const s = script(...envelope([[1, utf8("text/plain")]], [utf8("x")]));
  assert.equal(inscriptionsOf(tx(buildTx([{ witness: [s] }], [{ script: P2TR }]).hex)).length, 0);
});

test("the DOG etching transaction also reveals a delegate inscription with no body", () => {
  const [ins] = inscriptionsOf(tx(fixtureHex(DOG)));
  assert.equal(ins!.body, null);
  assert.equal(ins!.delegate, "618ffb4e23e19566c7567841187a1c424dfd775e4f8cb633a7a3d4836784835fi0");
  assert.equal(ins!.pointer, 0n);
});

test("inscription ids and their binary field form", () => {
  assert.deepEqual(parseInscriptionId(`${INS0}i0`), { txid: INS0, index: 0 });
  assert.deepEqual(parseInscriptionId(INS0.toUpperCase()), { txid: INS0, index: 0 });
  assert.deepEqual(parseInscriptionId(`${INS0}i12`), { txid: INS0, index: 12 });
  assert.equal(parseInscriptionId("abc"), null);
  const raw = Uint8Array.from([...Buffer.from(INS0, "hex").reverse(), 0x05]);
  assert.equal(decodeInscriptionIdField(raw), `${INS0}i5`);
  assert.equal(decodeInscriptionIdField(Uint8Array.from([...raw, 0x00])), null, "non-minimal index");
});

test("content encodings are undone with an output cap", () => {
  const body = gzipSync(Buffer.alloc(100_000, 0x41));
  const ok = decodeBody(new Uint8Array(body), "gzip", 200_000);
  assert.ok(ok.ok && ok.bytes.length === 100_000);
  const capped = decodeBody(new Uint8Array(body), "gzip", 1000);
  assert.equal(capped.ok, false);
  assert.equal(decodeBody(utf8("x"), "zstd", 10).ok, false);
});

// ---------------------------------------------------------------------------------------------------------------
// Runes: varints, names, runestones

test("LEB128 varints round-trip and reject overlong, overflowing and unterminated input", () => {
  for (const n of [0n, 1n, 127n, 128n, 300n, 2n ** 64n, U128_MAX]) {
    const b = Uint8Array.from(encodeVarint(n));
    const r = decodeVarint(b);
    assert.ok(r.ok);
    assert.equal(r.value, n);
    assert.equal(r.length, b.length);
  }
  assert.equal(encodeVarint(U128_MAX).length, 19);
  assert.deepEqual(decodeVarint(Uint8Array.of(0x80, 0x80)), { ok: false, error: "unterminated" });
  assert.deepEqual(decodeVarint(new Uint8Array(20).fill(0x80)), { ok: false, error: "overlong" });
  const over = new Uint8Array(19).fill(0xff);
  over[18] = 0x04; // the 129th bit
  assert.deepEqual(decodeVarint(over), { ok: false, error: "overflow" });
  assert.deepEqual(decodeVarint(Uint8Array.of(0xac, 0x02)), { ok: true, value: 300n, length: 2 });
});

test("rune names: modified base-26, spacers rendered as •", () => {
  assert.equal(runeName(0n), "A");
  assert.equal(runeName(25n), "Z");
  assert.equal(runeName(26n), "AA");
  assert.equal(runeName(27n), "AB");
  assert.equal(runeName(U128_MAX), "BCGDENLQRQWDSLRUGSNLBTMFIJAV");
  for (const n of ["A", "AA", "ZZ", "BROK", "DOGGOTOTHEMOON", "UNCOMMONGOODS"]) assert.equal(runeName(runeFromName(n)!), n);
  assert.equal(runeFromName("DOG•GO"), runeFromName("DOGGO"));
  assert.equal(runeFromName("dog"), null);
  assert.equal(spacedName("DOGGOTOTHEMOON", 596n), "DOG•GO•TO•THE•MOON");
  assert.equal(spacedName("ZZZZZFEHUZZZZZ", 7967n), "Z•Z•Z•Z•Z•FEHU•Z•Z•Z•Z•Z");
  assert.equal(spacedName("AB", 0b111n), "A•B", "spacer bits past the last letter are not shown");
  assert.equal(bytesToHex(commitment(runeFromName("DOGGOTOTHEMOON")!)), "87d0100e5cdff79d"); // little-endian, trimmed; the DOG etching pushes exactly these bytes
});

test("name unlocking: 13 letters at block 840,000 down to 1 letter, a letter every 17,500 blocks", () => {
  assert.equal(runeName(minimumAtHeight(839_999)).length, 13);
  assert.equal(runeName(minimumAtHeight(840_000)), "ZZYZXBRKWXVA");
  assert.equal(minimumAtHeight(1_049_999), 0n);
  assert.equal(unlockHeight(runeFromName("BROK")!), 996_372);
  assert.equal(unlockHeight(runeFromName("AAAAA")!), 979_999);
  assert.ok(minimumAtHeight(996_372) <= runeFromName("BROK")!);
  assert.ok(minimumAtHeight(996_371) > runeFromName("BROK")!);
  assert.equal(unlockHeight(RESERVED), null);
  assert.equal(runeName(reservedRune(840_000, 5)).length, 27);
});

test("DOG•GO•TO•THE•MOON etching decodes exactly", () => {
  const a = decipher(tx(fixtureHex(DOG)))!;
  assert.equal(a.cenotaph, false);
  const e = a.etching!;
  assert.equal(spacedName(runeName(e.rune!), e.spacers!), "DOG•GO•TO•THE•MOON");
  assert.equal(e.divisibility, 5);
  assert.equal(e.symbol, "🐕");
  assert.equal(e.premine, 10_000_000_000_000_000n);
  assert.equal(e.terms, null);
  assert.equal(e.turbo, false);
  assert.equal(formatAmount(supplyOf(e)!, 5), "100000000000");
  assert.equal(a.pointer, 1);
});

test("Z•Z•Z•Z•Z•FEHU•Z•Z•Z•Z•Z etching: terms and turbo", () => {
  const a = decipher(tx(fixtureHex(FEHU)))!;
  const e = a.etching!;
  assert.equal(spacedName(runeName(e.rune!), e.spacers!), "Z•Z•Z•Z•Z•FEHU•Z•Z•Z•Z•Z");
  assert.equal(e.symbol, "ᚠ");
  assert.equal(e.turbo, true);
  assert.deepEqual(e.terms, { cap: 1_111_111n, amount: 100n, heightStart: null, heightEnd: null, offsetStart: null, offsetEnd: null });
  assert.equal(formatAmount(supplyOf(e)!, 2), "111111111");
});

const out = (s: Uint8Array) => ({ script: s });
const runeTx = (ints: (number | bigint)[], outputs = 2) => tx(buildTx([{}], [out(runestoneScript(ints)), ...Array.from({ length: outputs - 1 }, () => out(P2TR))]).hex);

test("edicts are delta-encoded: block deltas reset the tx index, zero block deltas add to it", () => {
  const a = decipher(runeTx([0, 840_000, 3, 10, 1, 0, 2, 5, 1, 1, 7, 9, 2]))!;
  assert.equal(a.cenotaph, false);
  assert.deepEqual(
    a.edicts.map((e) => [`${e.id.block}:${e.id.tx}`, e.amount, e.output]),
    [
      ["840000:3", 10n, 1],
      ["840000:5", 5n, 1],
      ["840001:7", 9n, 2],
    ],
  );
});

test("cenotaphs: each flaw is reported, nothing throws, and an etching keeps only its name", () => {
  const name = runeFromName("STELETESTRUNE")!;
  const cases: [string, Uint8Array | null, (number | bigint)[] | null, string][] = [
    ["unknown even tag", null, [2, 1, 4, name, 24, 1], "unrecognized-even-tag"],
    ["unknown flag bit", null, [2, 0b1001, 4, name], "unrecognized-flag"],
    ["edict output past the end", null, [0, 840_000, 1, 5, 9], "edict-output"],
    ["edict with block 0 and tx > 0", null, [0, 0, 3, 5, 0], "edict-rune-id"],
    ["incomplete edict", null, [0, 840_000, 1, 5], "trailing-integers"],
    ["tag without a value", null, [2, 1, 4], "truncated-field"],
    ["supply overflow", null, [2, 3, 4, name, 6, U128_MAX, 10, 2, 8, 1], "supply-overflow"],
  ];
  for (const [label, , ints, flaw] of cases) {
    const a = decipher(runeTx(ints!))!;
    assert.equal(a.cenotaph, true, label);
    assert.equal(a.flaw, flaw, label);
    assert.deepEqual(a.edicts, [], label);
  }
  const named = decipher(runeTx([2, 1, 4, name, 6, 1000, 24, 1]))!;
  assert.equal(runeName(named.etching!.rune!), "STELETESTRUNE");
  assert.equal(named.etching!.premine, null);

  const opcode = decipher(tx(buildTx([{}], [out(Uint8Array.of(OP.OP_RETURN, OP.OP_13, 0x01, 0x00, OP.OP_1))]).hex))!;
  assert.equal(opcode.flaw, "opcode");
  const badPush = decipher(tx(buildTx([{}], [out(Uint8Array.of(OP.OP_RETURN, OP.OP_13, 0x05, 0x01))]).hex))!;
  assert.equal(badPush.flaw, "invalid-script");
  const badVarint = decipher(tx(buildTx([{}], [out(Uint8Array.of(OP.OP_RETURN, OP.OP_13, 0x02, 0x80, 0x80))]).hex))!;
  assert.equal(badVarint.flaw, "varint");
});

test("odd unknown tags are ignored, a bad divisibility is dropped, pointer and mint decode", () => {
  const a = decipher(runeTx([2, 1, 4, 1000, 1, 39, 23, 5, 20, 840_000, 20, 3, 22, 1], 3))!;
  assert.equal(a.cenotaph, false);
  assert.equal(a.etching!.divisibility, null);
  assert.equal(a.pointer, 1);
  assert.deepEqual(a.mint, { block: 840_000n, tx: 3n });
  assert.ok(a.unknownTags.includes("23") && a.unknownTags.includes("1"));
  assert.equal(decipher(tx(buildTx([{}], [out(P2TR)]).hex)), null, "no runestone");
});

test("mint window: absolute heights and offsets from the etching block, the tighter one wins", () => {
  const terms = { amount: 1n, cap: 10n, heightStart: 840_010n, heightEnd: 850_000n, offsetStart: 5n, offsetEnd: 2_000n };
  assert.deepEqual(mintWindow(terms, 840_000), { start: 840_010n, end: 842_000n });
  assert.deepEqual(mintWindow({ ...terms, heightStart: null, heightEnd: null }, 840_000), { start: 840_005n, end: 842_000n });
  assert.deepEqual(mintWindow({ ...terms, offsetStart: null, offsetEnd: null }, null), { start: 840_010n, end: 850_000n });
  assert.equal(formatAmount(123_450n, 3), "123.45");
  assert.equal(formatAmount(5n, 4), "0.0005");
});

// ---------------------------------------------------------------------------------------------------------------
// File formats

function safetensorsFile(header: Record<string, unknown>, dataBytes: number): Uint8Array {
  const h = utf8(JSON.stringify(header));
  const out = new Uint8Array(8 + h.length + dataBytes);
  new DataView(out.buffer).setBigUint64(0, BigInt(h.length), true);
  out.set(h, 8);
  return out;
}

test("safetensors: exact parameter count and dtypes from the JSON header", () => {
  const f = safetensorsFile(
    {
      __metadata__: { format: "pt" },
      "embed.weight": { dtype: "F32", shape: [4, 3], data_offsets: [0, 48] },
      "norm.weight": { dtype: "BF16", shape: [3], data_offsets: [48, 54] },
      "head.weight": { dtype: "I8", shape: [2, 5], data_offsets: [54, 64] },
    },
    64,
  );
  assert.equal(sniff(f), "safetensors");
  const m = inspectModel(f);
  assert.equal(m.parameterCount, 25);
  assert.equal(m.tensorCount, 3);
  assert.deepEqual(m.dtypes, { F32: 12, BF16: 3, I8: 10 });
  assert.deepEqual(m.problems, []);
  assert.deepEqual(m.header.metadata, { format: "pt" });

  const cut = inspectModel(f.subarray(0, f.length - 10));
  assert.equal(cut.parameterCount, 25);
  assert.match(cut.problems.join(" "), /past the end of the file/);
});

function ggufFile(): { file: Uint8Array; params: number } {
  const parts: number[] = [];
  const u32 = (n: number) => parts.push(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff);
  const u64 = (n: number) => {
    u32(n);
    u32(0);
  };
  const str = (s: string) => {
    const b = utf8(s);
    u64(b.length);
    parts.push(...b);
  };
  parts.push(...utf8("GGUF"));
  u32(3);
  u64(2); // tensors
  u64(4); // metadata
  str("general.architecture");
  u32(8);
  str("llama");
  str("llama.block_count");
  u32(4);
  u32(2);
  str("tokenizer.ggml.tokens");
  u32(9);
  u32(8);
  u64(3);
  str("a");
  str("b");
  str("c");
  str("general.parameter_count");
  u32(10);
  u64(64 * 32 + 64);
  // tensor infos
  str("token_embd.weight");
  u32(2);
  u64(64);
  u64(32);
  u32(8); // Q8_0
  u64(0);
  str("output_norm.weight");
  u32(1);
  u64(64);
  u32(0); // F32
  u64(64 * 34); // 64 blocks of 32 in Q8_0, 34 bytes each
  const headerLen = parts.length;
  const dataStart = Math.ceil(headerLen / 32) * 32;
  const total = dataStart + 64 * 34 + 64 * 4;
  const file = new Uint8Array(total);
  file.set(parts, 0);
  return { file, params: 64 * 32 + 64 };
}

test("GGUF: version, tensor infos, architecture metadata and parameter count", () => {
  const { file, params } = ggufFile();
  assert.equal(sniff(file), "gguf");
  const m = inspectModel(file);
  assert.equal(m.parameterCount, params);
  assert.equal(m.tensorCount, 2);
  assert.deepEqual(m.dtypes, { Q8_0: 2048, F32: 64 });
  assert.equal(m.header.version, 3);
  assert.equal((m.header.metadata as Record<string, unknown>)["general.architecture"], "llama");
  assert.equal((m.header.metadata as Record<string, unknown>)["llama.block_count"], 2);
  assert.deepEqual(m.problems, []);

  const cut = inspectModel(file.subarray(0, file.length - 100));
  assert.match(cut.problems.join(" "), /more than the file has/);
  const headerCut = inspectModel(file.subarray(0, 60));
  assert.equal(headerCut.parameterCount, null);
});

function ordwFile(D: number, F: number, L: number, H: number, V: number): Uint8Array {
  const parts: number[] = [];
  const u32 = (n: number) => parts.push(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff);
  const f32 = (x: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, x, true);
    parts.push(...b);
  };
  parts.push(...utf8("ORDW"));
  [2, D, F, L, H, V, 64].forEach(u32);
  f32(1e-5);
  f32(10000);
  const matrix = (n: number) => {
    f32(0.01);
    u32(1); // zero symbol
    u32(3); // S
    parts.push(2, 1, 2); // code lengths: 10, 0, 11 (Kraft sum = 1)
    const bytes = Math.ceil(n / 8); // every value is the 1-bit code "0"
    u32(bytes);
    for (let i = 0; i < bytes; i++) parts.push(0);
  };
  const floats = (n: number) => {
    for (let i = 0; i < n; i++) f32(1);
  };
  matrix(V * D);
  for (let l = 0; l < L; l++) {
    floats(D);
    for (let k = 0; k < 4; k++) matrix(D * D);
    floats(D);
    for (let k = 0; k < 3; k++) matrix(F * D);
  }
  floats(D);
  return Uint8Array.from(parts);
}

test("ORDW v2 (Brok's format): parameter count from the header, tensors walked to the end of the file", () => {
  const f = ordwFile(8, 16, 2, 2, 32);
  assert.equal(sniff(f), "ordw");
  const m = inspectModel(f);
  assert.equal(m.parameterCount, 32 * 8 + 2 * (2 * 8 + 4 * 64 + 3 * 16 * 8) + 8);
  assert.deepEqual(m.problems, []);
  // Brok's real dimensions give the manifest's 15,735,168.
  const D = 384, F = 1024, L = 8, V = 4096;
  assert.equal(V * D + L * (2 * D + 4 * D * D + 3 * F * D) + D, 15_735_168);

  assert.match(inspectModel(f.subarray(0, f.length - 3)).problems.join(" "), /do not fit the file/);
  assert.match(inspectModel(Uint8Array.from([...f, 0, 0])).problems.join(" "), /2 bytes follow the last tensor/);
  const swapped = Uint8Array.from([...f.subarray(0, 40), ...f.subarray(200), ...f.subarray(40, 200)]);
  assert.ok(inspectModel(swapped).problems.length > 0, "pieces out of order break the walk");
});

test("other formats are recognized but their parameter count is not guessed", () => {
  assert.equal(sniff(Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 0, 0)), "zip");
  assert.equal(inspectModel(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, ...utf8("archive/data.pkl")])).format, "pytorch-zip");
  assert.equal(sniff(new Uint8Array(gzipSync("x"))), "gzip");
  assert.equal(sniff(Uint8Array.of(0x80, 0x04, 0x95)), "pickle");
  assert.equal(sniff(utf8('{"a":1}')), "json");
  assert.equal(sniff(utf8("plain words")), "text");
  assert.equal(sniff(Uint8Array.from([0x08, 0x07, 0x12, 0x07, ...utf8("pytorch"), 0, 0, 0, 0, 0, 0])), "onnx");
  for (const b of [utf8("plain words"), Uint8Array.of(0x80, 0x04, 0x95), new Uint8Array(gzipSync("x"))]) {
    const m = inspectModel(b);
    assert.equal(m.parameterCount, null);
    assert.ok(m.parameterNote);
  }
  assert.equal(bytesToHex(sha256(utf8("abc"))), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

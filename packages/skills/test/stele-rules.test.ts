import assert from "node:assert/strict";
import { brotliCompressSync } from "node:zlib";
import { test } from "node:test";
import { inscriptionProof, onchainModelAudit, runeEtching } from "../src/agents/stele/index.ts";
import { runSkill } from "../src/runtime.ts";
import { hexToBytes, parseTx, sha256 } from "../src/agents/stele/btc.ts";
import { decodeBrc20 } from "../src/agents/stele/brc20.ts";
import { decodeCbor } from "../src/agents/stele/cbor.ts";
import { inscriptionsOf } from "../src/agents/stele/envelope.ts";
import { byteStats, inspectModel } from "../src/agents/stele/formats.ts";
import { extensionCheck, manifestConfigCheck } from "../src/agents/stele/onchain-model-audit.ts";
import { charmOf, checkContentType, initialSatpoint, JUBILEE_HEIGHT, metadataFacts, propertiesFacts } from "../src/agents/stele/ordfacts.ts";
import { findRecursion } from "../src/agents/stele/recursion.ts";
import { runeRisk } from "../src/agents/stele/rune-flags.ts";
import { addTx, buildTx, depsFor, envelope, fakeData, fixtureHex, P2TR, revealTx, revealWitness, script, utf8, type FakeChainData } from "./stele-fakes.ts";

// Real mainnet fixtures added for these rules (raw hex from mempool.space on 2026-12-15, each re-hashed to its txid).
// Where each id was found:
//  - ORDI_DEPLOY: the ordi BRC-20 deploy, widely cited as the first BRC-20 token; its id was checked by downloading
//    the reveal and decoding {"p":"brc-20","op":"deploy","tick":"ordi","max":"21000000","lim":"1000"} (block 779,832).
//  - NGF_MINT, RECURSIVE, ETCHY: found by scanning every transaction of blocks 980,100 and 980,101 (raw blocks from
//    mempool.space) for envelopes, then picking a BRC-20 mint, an HTML inscription with /content/ references and
//    chunked CBOR metadata, and an image inscription with CBOR metadata whose transaction also etches a rune.
//  - DOG and FEHU (large premines) are the existing fixtures from block 840,000.
const ORDI_DEPLOY = "b61b0172d95e266c18aea0c624db987e971a5d6d4ebc2aaed85da4642d635735";
const ORDI_COMMIT = "a321c61c83563a377f82ef59301f2527079f6bda7c2d04f9f5954c873f42e8ac";
const NGF_MINT = "c3216a86d074611a186820bf989cf287dd46abc0c8d1deab06a165cb583ce7d9";
const RECURSIVE = "133746285fe023624ef5ef06582fda429a5db47ffd6eafec3d402d5e5e12a160";
const RECURSIVE_COMMIT = "bfc7e4e9c226e6afd80e0e6f167a207df3a1177163ca96d61ddbe7ba052c4e28";
const RENDERER = "f56165418bd1d99ff72d674a6a4f8394b5e76e51c0e52fe0c7a15358ef44d4aei0";
const ETCHY = "1ddcab46b9c31a623123c7802911da9ac1716e206e716ee5b9ca83d713414e90";
const DOG = "e79134080a83fe3e0e06ed6990c5a9b63b362313341745707a2bff7d788a1375";
const DOG_COMMIT = "fa6c1d39437cfe07d314bfbb0af87375359389dc07d2c13fe7670710d7cce86b";
const FEHU = "2bb85f4b004be6da54f766c17c1e855187327112c231ef2ff35ebad0ea67c69e";
const FEHU_COMMIT = "ec40eb2a00eb3ead495d8f12a95432ec292d4d56839733af3acaa01a94ccb97f";
const B840000 = "0000000000000000000320283a032748cef8227873ff4872689bf23f1cda83a5";

const tx = (hex: string) => parseTx(hexToBytes(hex));
const h = (s: string) => Uint8Array.from(Buffer.from(s.replace(/\s/g, ""), "hex"));
const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");
const sentenceCount = (s: string) => s.split(/(?<=[.!?])\s+(?=[A-Z0-9])/).length;

// ---------------------------------------------------------------------------------------------------------------
// CBOR (RFC 8949 appendix A examples)

test("CBOR: RFC 8949 examples decode to JSON-safe values", () => {
  const cases: [string, unknown][] = [
    ["00", 0],
    ["17", 23],
    ["1818", 24],
    ["1903e8", 1000],
    ["1b000000e8d4a51000", 1000000000000],
    ["1bffffffffffffffff", "18446744073709551615"],
    ["c249010000000000000000", "18446744073709551616"],
    ["3bffffffffffffffff", "-18446744073709551616"],
    ["20", -1],
    ["3863", -100],
    ["f90000", 0],
    ["f93c00", 1],
    ["f97bff", 65504],
    ["fa47c35000", 100000],
    ["fb3ff199999999999a", 1.1],
    ["f97c00", "Infinity"],
    ["f4", false],
    ["f5", true],
    ["f6", null],
    ["f7", null],
    ["6449455446", "IETF"],
    ["4401020304", { bytes: "01020304" }],
    ["83010203", [1, 2, 3]],
    ["a201020304", { "1": 2, "3": 4 }],
    ["c11a514b67b0", { tag: 1, value: 1363896240 }],
  ];
  for (const [hex, want] of cases) {
    const r = decodeCbor(h(hex));
    assert.ok(r.ok, `${hex}: ${r.error}`);
    assert.deepEqual(r.value, want, hex);
    assert.equal(r.trailingBytes, 0);
  }
  const indef = decodeCbor(h("bf61610161629f0203ffff"));
  assert.deepEqual(indef.value, { a: 1, b: [2, 3] });
  assert.equal(indef.indefinite, true);
  assert.equal(decodeCbor(h("7f657374726561646d696e67ff")).value, "streaming");
});

test("CBOR: cut-short, trailing, duplicate-key, too-deep and bad UTF-8 input is reported, never thrown", () => {
  assert.match(decodeCbor(h("1a0000")).error!, /cut short/);
  assert.equal(decodeCbor(h("0101")).trailingBytes, 1);
  assert.match(decodeCbor(h("a2616101616102")).error!, /appears twice/);
  assert.match(decodeCbor(Uint8Array.from([...new Array(40).fill(0x81), 0])).error!, /nested/);
  assert.match(decodeCbor(h("62c328")).error!, /UTF-8/);
  assert.match(decodeCbor(h("5bffffffffffffffff")).error!, /past the end/);
  assert.equal(decodeCbor(new Uint8Array()).ok, false);
});

test("CBOR metadata from real inscriptions: chunked tag-5 map (1337 REMIX) and an etchy.fun rune image", () => {
  const [rec] = inscriptionsOf(tx(fixtureHex(RECURSIVE)));
  const m = metadataFacts(rec!.metadata!);
  assert.equal(m.bytes, 650);
  assert.equal(m.error, null);
  assert.deepEqual(m.keys!.slice(0, 4), ["license", "project", "studio", "engine"]);
  const d = m.decoded as Record<string, any>;
  assert.equal(d.license, "CC0 1.0");
  assert.equal(d.renderer, RENDERER);
  assert.equal(d.traits.Background, "923y");
  assert.equal(rec!.duplicateField, true, "650 bytes of metadata needs two tag-5 pushes, which ord counts as a duplicate field");

  const [img] = inscriptionsOf(tx(fixtureHex(ETCHY)));
  const e = metadataFacts(img!.metadata!);
  assert.equal(e.name, "ᛖᛏᚲᚺᛦ");
  assert.equal((e.decoded as Record<string, unknown>).symbol, "MTKHY");
  assert.equal((e.decoded as Record<string, unknown>).showName, true);
});

// ---------------------------------------------------------------------------------------------------------------
// Recursion

test("recursion: a real HTML inscription loads its renderer through /content/<id>", () => {
  const [rec] = inscriptionsOf(tx(fixtureHex(RECURSIVE)));
  const r = findRecursion(new TextDecoder().decode(rec!.body!), `${RECURSIVE}i0`);
  assert.deepEqual(r.inscriptions, [RENDERER]);
  assert.equal(r.refs[0]!.endpoint, "content");
  assert.deepEqual(r.externalHosts, []);
  assert.equal(r.selfReference, false);
});

test("recursion: /r/ endpoints, legacy paths, self references and off-chain hosts; SVG namespaces are not fetches", () => {
  const id = `${"ab".repeat(32)}i0`;
  const other = `${"cd".repeat(32)}i12`;
  const html = `<svg xmlns="http://www.w3.org/2000/svg"><script src="/content/${other}"></script><script>
    fetch('/r/metadata/${other}'); fetch('/r/children/${id}/inscriptions/2'); fetch('/r/blockheight'); fetch('/blockhash');
    fetch('/r/sat/1234567/at/-1/content'); fetch('/r/inscription/${id}'); fetch('https://cdn.example.com/lib.js'); fetch('/content/${other}');
  </script></svg>`;
  const r = findRecursion(html, id);
  const endpoints = r.refs.map((x) => x.endpoint).sort();
  assert.deepEqual(endpoints, ["blockheight", "children", "content", "inscription", "legacy", "metadata", "sat"]);
  assert.equal(r.refs.find((x) => x.endpoint === "content")!.count, 2);
  assert.deepEqual(r.inscriptions.sort(), [id, other].sort());
  assert.equal(r.selfReference, true);
  assert.deepEqual(r.externalHosts, ["cdn.example.com"]);
});

// ---------------------------------------------------------------------------------------------------------------
// BRC-20

const brc = (body: string, opts: Partial<{ ct: string; height: number; cursed: boolean; encoded: boolean; delegated: boolean }> = {}) =>
  decodeBrc20(opts.ct ?? "text/plain;charset=utf-8", utf8(body), { height: opts.height ?? 900_000, cursed: !!opts.cursed, encoded: !!opts.encoded, delegated: !!opts.delegated });

test("BRC-20: the real ordi deploy and a real $NGF mint decode as valid", () => {
  const [deploy] = inscriptionsOf(tx(fixtureHex(ORDI_DEPLOY)));
  const d = decodeBrc20(deploy!.contentType, deploy!.body!, { height: 779_832, cursed: false, encoded: false, delegated: false })!;
  assert.equal(d.op, "deploy");
  assert.equal(d.tick, "ordi");
  assert.equal(d.max, "21000000");
  assert.equal(d.lim, "1000");
  assert.equal(d.dec, null);
  assert.equal(d.verdict, "valid", d.problems.join("; "));
  assert.equal(d.mintsToFill, "21000");
  assert.ok(d.needsIndex.some((n) => /already deployed/.test(n)));

  const [mint] = inscriptionsOf(tx(fixtureHex(NGF_MINT)));
  const m = decodeBrc20(mint!.contentType, mint!.body!, { height: 980_101, cursed: false, encoded: false, delegated: false })!;
  assert.equal(m.op, "mint");
  assert.equal(m.tick, "$NGF");
  assert.equal(m.tickKey, "$ngf");
  assert.equal(m.tickBytes, 4);
  assert.equal(m.amt, "1000");
  assert.equal(m.verdict, "valid");
});

test("BRC-20: each single-inscription rule fails on its own", () => {
  assert.equal(brc('{"p":"brc-20","op":"deploy","tick":"abcd","max":"100"}')!.verdict, "valid");
  assert.equal(brc("hello"), null, "not BRC-20 at all");
  assert.equal(brc('{"p":"brc-20","op":"deploy","tick":"abcd","max":"100",}')!.verdict, "invalid", "trailing comma");
  const fails: [string, RegExp, Parameters<typeof brc>[1]?][] = [
    ['{"p":"brc-20","op":"deploy","tick":"abcd","max":100}', /must be a JSON string/],
    ['{"p":"brc-20","op":"deploy","tick":"abcd","max":"100","dec":"19"}', /at most 18/],
    ['{"p":"brc-20","op":"deploy","tick":"abcd","max":"1.25","dec":"1"}', /2 decimal places/],
    ['{"p":"brc-20","op":"deploy","tick":"abcd","max":"100","lim":"200"}', /above "max"/],
    ['{"p":"brc-20","op":"deploy","tick":"abcd","max":"+100"}', /no sign/],
    ['{"p":"brc-20","op":"deploy","tick":"abcd","max":"0"}', /zero/],
    ['{"p":"brc-20","op":"deploy","tick":"abcd","max":"18446744073709551616"}', /uint64/],
    ['{"p":"brc-20","op":"deploy","tick":"abc","max":"100"}', /3 UTF-8 bytes/],
    ['{"p":"brc-20","op":"deploy","tick":"abcde","max":"100"}', /self_mint/],
    ['{"p":"brc-20","op":"deploy","tick":"abcde","max":"100","self_mint":"true"}', /only from block 837090/, { height: 800_000 }],
    ['{"p":"brc-20","op":"deploy","tick":"abcd","max":"100","self_mint":"true"}', /not available to 4-byte/],
    ['{"p":"brc-20","op":"Mint","tick":"abcd","amt":"1"}', /lower case/],
    ['{"p":"brc-20","op":"mint","tick":"abcd"}', /"amt" is required/],
    ['{"p":"brc-20","op":"mint","tick":"abcd","amt":"1"}', /text\/plain or application\/json/, { ct: "text/html" }],
    ['{"p":"brc-20","op":"mint","tick":"abcd","amt":"1"}', /curse/, { cursed: true }],
    ['{"p":"brc-20","op":"mint","tick":"abcd","amt":"1"}', /encoding/, { encoded: true }],
  ];
  for (const [body, re, opts] of fails) {
    const r = brc(body, opts)!;
    assert.equal(r.verdict, "invalid", body);
    assert.match(r.problems.join(" "), re, body);
  }
  // Ticker length is counted in UTF-8 bytes: one 4-byte emoji is a valid 4-byte ticker.
  const emoji = brc('{"p":"brc-20","op":"mint","tick":"🐕","amt":"5"}')!;
  assert.equal(emoji.tickBytes, 4);
  assert.equal(emoji.verdict, "valid");
  assert.equal(brc('{"p":"brc-20","op":"deploy","tick":"abcde","max":"0","self_mint":"true"}', { height: 840_000 })!.verdict, "valid", "max 0 means unlimited for self_mint");
  assert.match(brc('{"p":"brc-20","op":"mint","tick":"abcdef","amt":"1"}')!.needsIndex.join(" "), /BRC2\.0/);
});

// ---------------------------------------------------------------------------------------------------------------
// ord facts: curses and the jubilee, satpoint, content type, properties

test("charm: no curse reason is blessed; a reason is cursed before block 824,544 and vindicated from it", () => {
  const [plain] = inscriptionsOf(tx(fixtureHex(ORDI_DEPLOY)));
  assert.equal(charmOf(plain!, 779_832).status, "blessed");
  const [chunked] = inscriptionsOf(tx(fixtureHex(RECURSIVE)));
  assert.deepEqual(charmOf(chunked!, 980_100).reasons, ["duplicate-field"]);
  assert.equal(charmOf(chunked!, 980_100).status, "vindicated");
  assert.equal(charmOf(chunked!, JUBILEE_HEIGHT - 1).status, "cursed");
  assert.equal(charmOf(chunked!, JUBILEE_HEIGHT).status, "vindicated");
  const withPointer = inscriptionsOf(tx(revealTx(envelope([[1, utf8("text/plain")], [2, Uint8Array.of(5)]], [utf8("x")])).hex))[0]!;
  assert.deepEqual(charmOf(withPointer, 800_000).reasons, ["pointer"]);
  const second = inscriptionsOf(tx(revealTx(envelope([[1, utf8("text/plain")]], [utf8("a")]), envelope([[1, utf8("text/plain")]], [utf8("b")])).hex))[1]!;
  assert.deepEqual(charmOf(second, 800_000).reasons, ["not-at-offset-zero"]);
});

test("satpoint: the first sat of the envelope's input, or the pointer's; past the outputs it goes to the miner", () => {
  const ts = script(new Uint8Array(32).fill(9), 0xac, ...envelope([[1, utf8("text/plain")]], [utf8("x")]));
  const t = tx(buildTx([{}, { prevTxid: "bb".repeat(32), witness: revealWitness(ts) }], [{ value: 1000n, script: P2TR }, { value: 500n, script: P2TR }]).hex);
  const ins = inscriptionsOf(t)[0]!;
  assert.equal(ins.input, 1);
  const s = initialSatpoint(t, ins, [1200n, 400n]);
  assert.equal(s.lands, "output");
  assert.equal(s.output, 1);
  assert.equal(s.offsetInOutput, "200");
  assert.equal(s.satpoint, `${t.txid}:1:200`);
  assert.equal(s.postageSats, 500);
  assert.equal(initialSatpoint(t, ins, [2000n, 400n]).lands, "fee");

  const tsP = script(new Uint8Array(32).fill(9), 0xac, ...envelope([[1, utf8("text/plain")], [2, Uint8Array.of(0x20, 0x03)]], [utf8("x")]));
  const tp = tx(buildTx([{ witness: revealWitness(tsP) }], [{ value: 546n, script: P2TR }, { value: 546n, script: P2TR }]).hex);
  const insP = inscriptionsOf(tp)[0]!;
  assert.equal(insP.pointer, 800n);
  const sp = initialSatpoint(tp, insP, [2000n]);
  assert.equal(sp.pointerUsed, true);
  assert.equal(sp.satpoint, `${tp.txid}:1:254`);
  const big = { ...insP, pointer: 5000n };
  assert.equal(initialSatpoint(tp, big, [2000n]).pointerUsed, false, "a pointer past the outputs is ignored");
});

test("content type against the bytes, and ord's media table", () => {
  assert.equal(checkContentType("image/png", "png").matches, true);
  assert.equal(checkContentType("image/png", "jpeg").matches, false);
  assert.match(checkContentType("image/png", "text").note!, /look like text/);
  assert.equal(checkContentType("text/html;charset=utf-8", "text").matches, true);
  assert.equal(checkContentType("text/plain", "unknown").matches, false);
  assert.equal(checkContentType("application/x-weird", "unknown").knownToOrd, false);
  assert.equal(checkContentType("model/gltf-binary", "unknown").matches, null);
});

test("properties (tag 17): gallery ids, title and traits; brotli with tag 19; other encodings ignored", () => {
  const txid = "ab".repeat(32);
  const idBytes = Uint8Array.from([...Buffer.from(txid, "hex").reverse(), 0x05]);
  // {0: [{0: h'<id>'}], 1: {0: "Title", 1: {"rarity": "rare"}}}
  const cbor = Uint8Array.from([0xa2, 0x00, 0x81, 0xa1, 0x00, 0x58, idBytes.length, ...idBytes, 0x01, 0xa2, 0x00, 0x65, ...utf8("Title"), 0x01, 0xa1, 0x66, ...utf8("rarity"), 0x64, ...utf8("rare")]);
  const p = propertiesFacts(cbor, null);
  assert.deepEqual(p.gallery, [`${txid}i5`]);
  assert.equal(p.galleryItems, 1);
  assert.equal(p.title, "Title");
  assert.deepEqual(p.traits, { rarity: "rare" });
  assert.equal(p.ignoredByOrd, null);
  const br = propertiesFacts(new Uint8Array(brotliCompressSync(cbor)), utf8("br"));
  assert.deepEqual(br.gallery, [`${txid}i5`]);
  assert.match(propertiesFacts(cbor, utf8("gzip")).ignoredByOrd!, /not br/);
  assert.match(propertiesFacts(new Uint8Array(brotliCompressSync(Buffer.alloc(100_000))), utf8("br")).ignoredByOrd!, /30:1/);
  assert.match(propertiesFacts(Uint8Array.from([0xbf, 0x01, 0x02, 0xff]), null).ignoredByOrd!, /indefinite/);
});

test("tag 66 unbinds on purpose; 255 is a no-op, not an unknown tag", () => {
  const ins = inscriptionsOf(tx(revealTx(envelope([[1, utf8("text/plain")], [66, utf8("x")], [255, utf8("y")]], [utf8("z")])).hex))[0]!;
  assert.equal(ins.unboundTag, true);
  assert.equal(ins.unrecognizedEvenField, true);
  assert.deepEqual(ins.unknownTags, []);
});

// ---------------------------------------------------------------------------------------------------------------
// Rune red flags

test("rune red flags: thresholds for premine, cap, window and terms that mint nothing", () => {
  const base = { validityVerdict: "valid", cenotaph: false, premineSharePct: 0, hasTerms: true, cap: 1_000_000n, amount: 100n, windowStart: null, windowEnd: null, etchHeight: 900_000, turbo: false, opReturnScriptBytes: 40 };
  assert.equal(runeRisk(base).level, "none");
  assert.equal(runeRisk({ ...base, premineSharePct: 5 }).score, 0);
  assert.equal(runeRisk({ ...base, premineSharePct: 10 }).score, 10);
  assert.equal(runeRisk({ ...base, premineSharePct: 25 }).level, "medium");
  assert.equal(runeRisk({ ...base, premineSharePct: 50 }).level, "high");
  assert.equal(runeRisk({ ...base, cap: 50n }).flags[0]!.code, "tiny-cap");
  assert.equal(runeRisk({ ...base, cap: 500n }).flags[0]!.code, "small-cap");
  assert.equal(runeRisk({ ...base, cap: 3000n }).flags[0]!.code, "one-block-cap");
  assert.equal(runeRisk({ ...base, cap: 0n }).flags[0]!.code, "nothing-mintable");
  assert.equal(runeRisk({ ...base, windowStart: 900_000n, windowEnd: 900_003n }).flags[0]!.severity, "high");
  assert.equal(runeRisk({ ...base, windowStart: 900_000n, windowEnd: 900_100n }).flags[0]!.severity, "medium");
  assert.equal(runeRisk({ ...base, windowStart: 900_010n, windowEnd: 900_005n }).flags[0]!.code, "closed-window");
  assert.equal(runeRisk({ ...base, turbo: true, opReturnScriptBytes: 90 }).score, 0, "turbo and a big OP_RETURN are notes, not points");
  assert.equal(runeRisk({ ...base, cenotaph: true }).level, "invalid");
  assert.equal(runeRisk({ ...base, validityVerdict: "invalid" }).level, "invalid");
  const worst = runeRisk({ ...base, premineSharePct: 90, cap: 10n, windowStart: 900_000n, windowEnd: 900_002n });
  assert.equal(worst.score, 80);
});

function block840000(): FakeChainData {
  const d = fakeData();
  for (const id of [DOG, FEHU]) addTx(d, fixtureHex(id), { confirmed: true, block_height: 840_000, block_hash: B840000, block_time: 1713571767 });
  addTx(d, fixtureHex(DOG_COMMIT), { confirmed: true, block_height: 839_988, block_hash: "00".repeat(32), block_time: 1713564405 });
  addTx(d, fixtureHex(FEHU_COMMIT), { confirmed: true, block_height: 839_987, block_hash: "00".repeat(32), block_time: 1713563860 });
  d.blocks.set(B840000, ["a0db149ace545beabbd87a8d6b20ffd6aa3b5a50e58add49a3d435f898c272cf", FEHU, "152b928e97bb9e874da1bd4abdf766ae0cdc7a2f260dad5542967cb414c58489", DOG]);
  return d;
}

test("rune-etching: DOG's 100% premine scores high, goes to the pointer's output, and the reading says so", async () => {
  const r = await runSkill(runeEtching, { txid: DOG }, depsFor(block840000()));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.equal(o.redFlags.level, "high");
  assert.equal(o.redFlags.score, 40);
  assert.deepEqual(o.redFlags.flags.map((f: any) => f.code), ["large-premine"]);
  assert.equal(o.premineTo.remainderTo, o.pointer);
  assert.equal(
    o.reading,
    "DOG•GO•TO•THE•MOON (rune id 840000:3) was etched in block 840000 with a max supply of 100000000000 🐕, 100% of it premined. There is no open mint. Red-flag score 40/100 (high): large-premine.",
  );
  // Every number in the reading is a field of the same output.
  for (const v of [o.etching.spacedName, o.etching.runeId, String(o.block.height), o.supply.maxSupply, o.etching.symbol, `${o.supply.premineSharePct}%`, `${o.redFlags.score}/100`]) assert.ok(o.reading.includes(v), v);
});

test("rune-etching: FEHU's 99% premine is high, its turbo flag is a note, and the open mint is described", async () => {
  const r = await runSkill(runeEtching, { txid: FEHU }, depsFor(block840000()));
  assert.ok(r.ok);
  const o = r.output as any;
  assert.equal(o.redFlags.level, "high");
  assert.deepEqual(o.redFlags.flags.map((f: any) => f.code), ["large-premine", "turbo"]);
  assert.match(o.reading, /^Z•Z•Z•Z•Z•FEHU•Z•Z•Z•Z•Z \(rune id 840000:1\) was etched in block 840000 with a max supply of 111111111 ᚠ, 99% of it premined\. Open mint: up to 1111111 mints of 1 each;/);
  assert.ok(sentenceCount(o.reading) <= 3);
});

test("rune-etching: no runestone still has a reading", async () => {
  const d = fakeData();
  const id = addTx(d, buildTx([{}], [{ script: P2TR }]).hex);
  const r = await runSkill(runeEtching, { txid: id }, depsFor(d));
  assert.ok(r.ok);
  assert.match((r.output as any).reading, /carries no runestone/);
});

// ---------------------------------------------------------------------------------------------------------------
// inscription-proof on the new real fixtures

function realInscriptions(): FakeChainData {
  const d = fakeData();
  addTx(d, fixtureHex(ORDI_DEPLOY), { confirmed: true, block_height: 779_832, block_hash: "000000000000000000015712838394aeb93f5d45d0e5bec197382c08b375016e", block_time: 1678248991 });
  addTx(d, fixtureHex(ORDI_COMMIT), { confirmed: true, block_height: 779_832, block_hash: "000000000000000000015712838394aeb93f5d45d0e5bec197382c08b375016e", block_time: 1678248991 });
  addTx(d, fixtureHex(RECURSIVE), { confirmed: true, block_height: 980_100, block_hash: "00000000000000000000954a84ca7540a8b99bce9b20c0322bef42d1a7d15caf", block_time: 1797232854 });
  addTx(d, fixtureHex(RECURSIVE_COMMIT), { confirmed: true, block_height: 980_100, block_hash: "00000000000000000000954a84ca7540a8b99bce9b20c0322bef42d1a7d15caf", block_time: 1797232854 });
  return d;
}

test("inscription-proof: the ordi deploy is read as a valid BRC-20 deploy on a blessed, 10,000-sat inscription", async () => {
  const r = await runSkill(inscriptionProof, { inscriptionId: `${ORDI_DEPLOY}i0` }, depsFor(realInscriptions()));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.equal(o.brc20.op, "deploy");
  assert.equal(o.brc20.verdict, "valid");
  assert.equal(o.envelope.charm.status, "blessed");
  assert.equal(o.satpoint.satpoint, `${ORDI_DEPLOY}:0:0`);
  assert.equal(o.satpoint.postageSats, 10_000);
  assert.equal(o.revealTx.feeSats, 4830);
  assert.equal(o.revealTx.standardSize, true);
  assert.equal(o.content.typeCheck.matches, true);
  assert.deepEqual(o.flags, []);
  assert.equal(
    o.reading,
    'b61b0172…i0 is a 94-byte text/plain;charset=utf-8 inscription, revealed in block 779832 on 2023-03-08. It is a BRC-20 deploy of "ordi" (max 21000000, limit 1000 per mint), valid by the rules one inscription can be checked against. No red flags: the commit checks out, the bytes fit the content type, and ord status is blessed.',
  );
});

test("inscription-proof: a recursive HTML inscription with chunked CBOR metadata is vindicated and lists its reference", async () => {
  const r = await runSkill(inscriptionProof, { inscriptionId: `${RECURSIVE}i0` }, depsFor(realInscriptions()));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.deepEqual(o.content.recursion.inscriptions, [RENDERER]);
  assert.equal(o.envelope.metadata.decoded.project, "1337 REMIX LAB");
  assert.equal(o.envelope.metadata.encoding, "CBOR");
  assert.equal(o.envelope.charm.status, "vindicated");
  assert.equal(o.brc20, null);
  assert.deepEqual(o.flags.map((f: any) => f.code), ["low-fee"]);
  assert.match(o.reading, /^13374628…i0 is a 1,961-byte text\/html inscription, revealed in block 980100 on 2026-12-14\. It loads 1 other inscription by recursion and carries 650 bytes of CBOR metadata \(keys: license, project, studio, engine, …\)\. No red flags: .* ord status is vindicated\.$/);
  assert.ok(sentenceCount(o.reading) <= 3);
});

test("inscription-proof: a PNG that is not a PNG and a 0-sat input are flagged in the reading", async () => {
  // The commit is a 0-sat output, and not taproot-committed to the script, so three flags at once.
  const d2 = fakeData();
  const c2 = buildTx([{}], [{ value: 0n, script: P2TR }]);
  addTx(d2, c2.hex);
  const t2 = buildTx([{ prevTxid: c2.txid, witness: revealWitness(script(new Uint8Array(32).fill(9), 0xac, ...envelope([[1, utf8("image/png")]], [utf8("<html>x</html>")]))) }], [{ value: 0n, script: P2TR }]);
  const id2 = addTx(d2, t2.hex);
  const r2 = await runSkill(inscriptionProof, { inscriptionId: `${id2}i0` }, depsFor(d2));
  assert.ok(r2.ok, JSON.stringify(r2));
  const o = r2.output as any;
  const codes = o.flags.map((f: any) => f.code);
  for (const c of ["type-mismatch", "unbound", "commit-failed", "zero-fee"]) assert.ok(codes.includes(c), c);
  assert.match(o.reading, /Flags: type-mismatch, unbound, commit-failed\./);
});

// ---------------------------------------------------------------------------------------------------------------
// Weights sanity and the audit

function safetensors(fill: (i: number) => number, header?: Record<string, unknown>): Uint8Array {
  const hdr = utf8(JSON.stringify(header ?? { w: { dtype: "F32", shape: [64, 64], data_offsets: [0, 16384] } }));
  const dataLen = Math.max(...Object.values(header ?? { w: { data_offsets: [0, 16384] } }).map((t: any) => t.data_offsets?.[1] ?? 0));
  const f = new Uint8Array(8 + hdr.length + dataLen);
  new DataView(f.buffer).setBigUint64(0, BigInt(hdr.length), true);
  f.set(hdr, 8);
  for (let i = 8 + hdr.length; i < f.length; i++) f[i] = fill(i);
  return f;
}

const random = (seed: number) => {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    return (x >> 16) & 0xff;
  };
};

test("weights sanity: random-looking tensor data passes; text, padding and zeros are flagged", () => {
  const rnd = random(7);
  const real = inspectModel(safetensors(() => rnd()));
  assert.equal(real.sanity!.looksLikeWeights, true, JSON.stringify(real.sanity));
  assert.ok(real.sanity!.byteEntropy > 7.5);
  assert.equal(real.sanity!.bitsPerParameter, 32);

  const text = utf8("All work and no play makes Jack a dull boy. ".repeat(400));
  const renamed = inspectModel(safetensors((i) => text[i % text.length]!));
  assert.equal(renamed.sanity!.looksLikeWeights, false);
  assert.match(renamed.sanity!.findings[0]!, /printable text/);
  const padded = inspectModel(safetensors(() => 0));
  assert.match(padded.sanity!.findings.join(" "), /padding/);
  assert.match(padded.sanity!.findings.join(" "), /100% of the tensor bytes are zero/);
  assert.equal(byteStats(Uint8Array.from({ length: 256 }, (_, i) => i)).entropy, 8);
  assert.equal(inspectModel(utf8("plain text")).sanity, undefined, "no sanity for non-models");
});

test("safetensors layout: holes and overlaps between tensors are problems", () => {
  const hole = inspectModel(safetensors(() => 1, { a: { dtype: "F32", shape: [10], data_offsets: [0, 40] }, b: { dtype: "F32", shape: [5], data_offsets: [48, 68] } }));
  assert.match(hole.problems.join(" "), /8 bytes before tensor "b" .* hole/);
  const overlap = inspectModel(safetensors(() => 1, { a: { dtype: "F32", shape: [10], data_offsets: [0, 40] }, b: { dtype: "F32", shape: [5], data_offsets: [36, 56] } }));
  assert.match(overlap.problems.join(" "), /overlaps/);
});

test("GGUF: a tensor offset off the alignment is a problem", () => {
  const parts: number[] = [];
  const u32 = (n: number) => parts.push(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff);
  const u64 = (n: number) => (u32(n), u32(0));
  const str = (s: string) => (u64(utf8(s).length), parts.push(...utf8(s)));
  parts.push(...utf8("GGUF"));
  u32(3);
  u64(2);
  u64(0);
  str("a");
  u32(1);
  u64(8);
  u32(0);
  u64(0);
  str("b");
  u32(1);
  u64(8);
  u32(0);
  u64(36); // not a multiple of 32
  const start = Math.ceil(parts.length / 32) * 32;
  const f = new Uint8Array(start + 36 + 32);
  f.set(parts);
  assert.match(inspectModel(f).problems.join(" "), /1 tensor offset\(s\) are not multiples of the 32-byte alignment/);
});

function ordw(codeBytes: (n: number) => number): Uint8Array {
  const D = 8, F = 16, L = 1, H = 2, V = 32;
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
  const rnd = random(3);
  const matrix = (n: number) => {
    f32(0.01);
    u32(1);
    u32(3);
    parts.push(2, 1, 2);
    const B = codeBytes(n);
    u32(B);
    for (let i = 0; i < B; i++) parts.push(rnd());
  };
  const floats = (n: number) => {
    for (let i = 0; i < n; i++) f32(1);
  };
  matrix(V * D);
  floats(D);
  for (let k = 0; k < 4; k++) matrix(D * D);
  floats(D);
  for (let k = 0; k < 3; k++) matrix(F * D);
  floats(D);
  return Uint8Array.from(parts);
}

test("ORDW: each matrix's code bytes must fit its size and code lengths", () => {
  const ok = inspectModel(ordw((n) => Math.ceil((n * 1.5) / 8)));
  assert.deepEqual(ok.problems, []);
  assert.ok((ok.header.codedBitsPerWeight as number) > 1 && (ok.header.codedBitsPerWeight as number) < 2);
  const short = inspectModel(ordw((n) => Math.floor(n / 16)));
  assert.match(short.problems.join(" "), /tok_embedding holds 16 bytes of codes, but 256 values with 1-to-2-bit codes need 32 to 64/);
});

test("manifest config and file-name checks catch a model that is not what its manifest or name says", () => {
  const m = inspectModel(ordw((n) => Math.ceil((n * 1.5) / 8)));
  const good = manifestConfigCheck({ bytes: null, config: { dim: 8, n_layers: 1, n_heads: 2, hidden_dim: 16, vocab_size: 32, seq_len: 64 } }, m, 0);
  assert.deepEqual(good.mismatches, []);
  assert.equal(good.checked.length, 6);
  const bad = manifestConfigCheck({ bytes: 10, config: { dim: 384 } }, m, 11);
  assert.deepEqual(bad.mismatches, ["it says 10 bytes, the joined file has 11", "config dim is 384, the ORDW header says 8"]);
  assert.equal(extensionCheck("model.safetensors", "safetensors")!.matches, true);
  assert.equal(extensionCheck("model.safetensors", "text")!.matches, false);
  assert.equal(extensionCheck("weights.bin", "text"), null, ".bin says nothing checkable");
});

function splitInto(d: FakeChainData, file: Uint8Array, parts: number): string[] {
  const size = Math.ceil(file.length / parts);
  const ids: string[] = [];
  for (let i = 0; i < parts; i++) ids.push(`${addTx(d, revealTx(envelope([[1, utf8("application/octet-stream")]], [file.subarray(i * size, (i + 1) * size)])).hex)}i0`);
  return ids;
}

test("audit: an OIP-04 chunk list supplies the pieces; a text file named .safetensors is a mismatch", async () => {
  const d = fakeData();
  const rnd = random(11);
  const file = safetensors(() => rnd());
  const ids = splitInto(d, file, 3);
  const list = addTx(d, revealTx(envelope([[1, utf8("application/json")]], [utf8(JSON.stringify({ p: "chunks", v: 1, mt: "application/octet-stream", iids: ids }))])).hex);
  const r = await runSkill(onchainModelAudit, { manifest: { inscriptionId: `${list}i0` }, expectedSha256: hexOf(sha256(file)), fileName: "w.safetensors" }, depsFor(d));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.equal(o.verdict, "verified", JSON.stringify(o.issues));
  assert.match(o.claimsFrom, /^OIP-04 chunk list/);
  assert.equal(o.file.nameCheck.matches, true);
  assert.equal(o.file.sanity.looksLikeWeights, true);
  assert.match(o.reading, /^The 3 piece\(s\) join into a \d[\d,]*-byte safetensors file with SHA-256 [0-9a-f]{12}…, which matches the expected hash\. Its header describes 4,096 parameters in 1 tensors at 32 stored bits per parameter; its tensor data has [\d.]+ bits of entropy per byte\. Verdict verified, with no structural issues found\.$/);

  const fake = fakeData();
  const prose = utf8("We hold these truths to be self-evident. ".repeat(500));
  const textFile = safetensors((i) => prose[i % prose.length]!);
  const fakeIds = splitInto(fake, textFile, 2);
  const r2 = await runSkill(onchainModelAudit, { pieces: fakeIds, claimedParams: 4096, fileName: "model.safetensors" }, depsFor(fake));
  assert.ok(r2.ok);
  const o2 = r2.output as any;
  assert.equal(o2.verdict, "mismatch", "a claimed model whose tensor data is text");
  assert.match(o2.issues.join(" "), /Weights sanity: .*printable text/);
  assert.match(o2.reading, /Verdict mismatch/);

  const renamed = fakeData();
  const r3 = await runSkill(onchainModelAudit, { pieces: splitInto(renamed, prose, 2), fileName: "model.safetensors" }, depsFor(renamed));
  assert.ok(r3.ok);
  assert.equal((r3.output as any).verdict, "mismatch");
  assert.match((r3.output as any).issues.join(" "), /does not match its name/);
});

test("audit input: manifest.file is required only for a files[] manifest", async () => {
  const d = fakeData();
  const mid = addTx(d, revealTx(envelope([[1, utf8("application/json")]], [utf8(JSON.stringify({ files: [] }))])).hex);
  const r = await runSkill(onchainModelAudit, { manifest: { inscriptionId: `${mid}i0` } }, depsFor(d));
  assert.ok(!r.ok && r.error.code === "invalid_input");
  assert.match(r.error.message, /manifest\.file/);
});

test("inscription-proof: off-chain URLs are flagged in HTML (blocked by ord's sandbox) but not in JSON data", async () => {
  const d = fakeData();
  const run = async (ct: string, body: string) => {
    const c = buildTx([{ prevTxid: hexOf(sha256(utf8(body))) }], [{ value: 10_000n, script: P2TR }]);
    addTx(d, c.hex);
    const t = buildTx([{ prevTxid: c.txid, witness: revealWitness(script(new Uint8Array(32).fill(9), 0xac, ...envelope([[1, utf8(ct)]], [utf8(body)]))) }], [{ value: 9_000n, script: P2TR }]);
    const r = await runSkill(inscriptionProof, { inscriptionId: `${addTx(d, t.hex)}i0` }, depsFor(d));
    assert.ok(r.ok, JSON.stringify(r));
    return r.output as any;
  };
  const html = await run("text/html", '<script src="https://cdn.example.com/p5.js"></script>');
  assert.ok(html.flags.some((f: any) => f.code === "off-chain-urls"));
  assert.deepEqual(html.content.recursion.externalHosts, ["cdn.example.com"]);
  const json = await run("application/json", '{"url":"https://x.com/someone"}');
  assert.ok(!json.flags.some((f: any) => f.code === "off-chain-urls"));
  assert.equal(json.satpoint.postageSats, 9000);
  assert.equal(json.revealTx.feeSats, 1000);
});

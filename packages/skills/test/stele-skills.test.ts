import assert from "node:assert/strict";
import { test } from "node:test";
import { inscriptionProof, onchainModelAudit, runeEtching, stele } from "../src/agents/stele/index.ts";
import { roundingTolerance } from "../src/agents/stele/onchain-model-audit.ts";
import { inputJsonSchema, runSkill } from "../src/runtime.ts";
import { sha256 } from "../src/agents/stele/btc.ts";
import { runeFromName } from "../src/agents/stele/runes.ts";
import { addTx, depsFor, envelope, fakeData, fixtureHex, revealTx, TIP, utf8, buildTx, runestoneScript, P2TR, script, revealWitness, type FakeChainData } from "./stele-fakes.ts";

const INS0 = "6fb976ab49dcec017f1e201e84395983204ae1a7c2abf7ced0a85d692e442799";
const INS0_COMMIT = "274bda6667e60bedede0d87f351220da4089427e6122f7d0bbd8e662b3796358";
const DOG = "e79134080a83fe3e0e06ed6990c5a9b63b362313341745707a2bff7d788a1375";
const DOG_COMMIT = "fa6c1d39437cfe07d314bfbb0af87375359389dc07d2c13fe7670710d7cce86b";
const FEHU = "2bb85f4b004be6da54f766c17c1e855187327112c231ef2ff35ebad0ea67c69e";
const FEHU_COMMIT = "ec40eb2a00eb3ead495d8f12a95432ec292d4d56839733af3acaa01a94ccb97f";
const B840000 = "0000000000000000000320283a032748cef8227873ff4872689bf23f1cda83a5";
const B840000_TXIDS = ["a0db149ace545beabbd87a8d6b20ffd6aa3b5a50e58add49a3d435f898c272cf", FEHU, "152b928e97bb9e874da1bd4abdf766ae0cdc7a2f260dad5542967cb414c58489", DOG];

const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");

function realChain(): FakeChainData {
  const d = fakeData();
  addTx(d, fixtureHex(INS0), { confirmed: true, block_height: 767_430, block_hash: "000000000000000000029730547464f056f8b6e2e0a02eaf69c24389983a04f5", block_time: 1671049920 });
  addTx(d, fixtureHex(INS0_COMMIT), { confirmed: true, block_height: 767_430, block_hash: "000000000000000000029730547464f056f8b6e2e0a02eaf69c24389983a04f5", block_time: 1671049920 });
  for (const id of [DOG, FEHU]) addTx(d, fixtureHex(id), { confirmed: true, block_height: 840_000, block_hash: B840000, block_time: 1713571767 });
  addTx(d, fixtureHex(DOG_COMMIT), { confirmed: true, block_height: 839_988, block_hash: "0000000000000000000230c1a6cadb2a8596d6a3f7e85b19ff751b59e9f1fcfa", block_time: 1713564405 });
  addTx(d, fixtureHex(FEHU_COMMIT), { confirmed: true, block_height: 839_987, block_hash: "00000000000000000000e5e8f411393ec1d23385a3b7656a1fb1dd972ac84f50", block_time: 1713563860 });
  d.blocks.set(B840000, B840000_TXIDS);
  return d;
}

test("agent definition: ids, prices, no AI, and every example is valid input", () => {
  assert.equal(stele.id, "stele");
  assert.equal(stele.name, "Stele");
  for (const s of stele.skills) {
    assert.equal(s.agent, "stele");
    assert.ok(s.id.startsWith("stele/"));
    assert.match(s.priceUsd, /^0\.\d+$/);
    assert.ok(s.input.safeParse(s.example).success, s.id);
    assert.ok(inputJsonSchema(s));
  }
  assert.deepEqual(stele.skills.map((s) => s.priceUsd), ["0.005", "0.02", "0.005"]);
});

test("inscription-proof on inscription 0: content, block, fee and a verified commit, from real bytes", async () => {
  const log: string[] = [];
  const r = await runSkill(inscriptionProof, { inscriptionId: `${INS0}i0` }, depsFor(realChain(), log));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.equal(o.content.type, "image/png");
  assert.equal(o.content.bytes, 793);
  assert.equal(o.content.firstBytesHex.slice(0, 16), "89504e470d0a1a0a");
  assert.equal(o.content.textPreview, null);
  assert.equal(o.content.pushes, 2);
  assert.equal(o.revealTx.block.height, 767_430);
  assert.equal(o.revealTx.block.confirmations, TIP - 767_430 + 1);
  assert.equal(o.revealTx.block.time, "2022-12-14T20:32:00.000Z");
  assert.equal(o.revealTx.feeSats, 322);
  assert.equal(o.commit.looksRight, true);
  assert.equal(o.commit.prevoutType, "v1_p2tr");
  assert.equal(o.commit.leafVersion, "0xc0");
  assert.deepEqual(o.envelope.anomalies, []);
  assert.equal(o.indexer, null);
  assert.ok(o.notKnowableHere.length >= 2);
  assert.ok(log.every((u) => u.startsWith("https://mempool.space/api/")), "mempool.space first");
  assert.ok(log.length <= 6);
});

test("inscription-proof: a bare txid means i0; a missing index or a tx without envelopes is not_found", async () => {
  const d = realChain();
  const bare = await runSkill(inscriptionProof, { inscriptionId: INS0 }, depsFor(d));
  assert.ok(bare.ok);
  assert.equal((bare.output as any).inscriptionId, `${INS0}i0`);
  const missing = await runSkill(inscriptionProof, { inscriptionId: `${INS0}i3` }, depsFor(d));
  assert.ok(!missing.ok && missing.error.code === "not_found");
  const none = await runSkill(inscriptionProof, { inscriptionId: INS0_COMMIT }, depsFor(d));
  assert.ok(!none.ok && none.error.code === "not_found");
  const unknown = await runSkill(inscriptionProof, { inscriptionId: "ff".repeat(32) }, depsFor(d));
  assert.ok(!unknown.ok && unknown.error.code === "not_found");
  const bad = await runSkill(inscriptionProof, { inscriptionId: "not-an-id" }, depsFor(d));
  assert.ok(!bad.ok && bad.error.code === "invalid_input");
});

test("inscription-proof: text preview only for text/*, control characters stripped; a fake commit fails the check", async () => {
  const d = fakeData();
  const commit = buildTx([{}], [{ script: P2TR, value: 10_000n }]);
  const commitTxid = addTx(d, commit.hex);
  const ts = script(new Uint8Array(32).fill(9), 0xac, ...envelope([[1, utf8("text/plain;charset=utf-8")]], [utf8("gm\u0007 <script>alert(1)</script>"), utf8(" bitcoin")]));
  const reveal = buildTx([{ prevTxid: commitTxid, witness: revealWitness(ts) }], [{ script: P2TR, value: 9_000n }]);
  const id = addTx(d, reveal.hex, { confirmed: false });
  const r = await runSkill(inscriptionProof, { inscriptionId: `${id}i0` }, depsFor(d));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.equal(o.content.textPreview, "gm <script>alert(1)</script> bitcoin");
  assert.equal(o.content.sha256, hexOf(sha256(utf8("gm\u0007 <script>alert(1)</script> bitcoin"))));
  assert.equal(o.revealTx.feeSats, 1000);
  assert.equal(o.revealTx.block.confirmed, false);
  assert.equal(o.commit.looksRight, false, "the script is not committed in that made-up output key");
  assert.equal(o.commit.scriptPathSpend, true);
});

test("rune-etching on DOG•GO•TO•THE•MOON: id from the block position, commitment 13 blocks deep, supply", async () => {
  const r = await runSkill(runeEtching, { txid: DOG }, depsFor(realChain()));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.equal(o.kind, "runestone");
  assert.equal(o.etching.runeId, "840000:3");
  assert.equal(o.etching.spacedName, "DOG•GO•TO•THE•MOON");
  assert.equal(o.etching.symbol, "🐕");
  assert.equal(o.supply.maxSupply, "100000000000");
  assert.equal(o.supply.premineSharePct, 100);
  assert.equal(o.supply.mintWindow, null);
  assert.equal(o.validity.verdict, "valid");
  const commit = o.validity.checks.find((c: any) => c.check.startsWith("commitment"));
  assert.equal(commit.result, "pass");
  assert.match(commit.detail, /block 839988, 13 confirmations/);
  assert.ok(o.validity.checks.some((c: any) => c.result === "unknown"));
  assert.equal(o.pointer, 1);
});

test("rune-etching on Z•Z•Z•Z•Z•FEHU•Z•Z•Z•Z•Z: open terms, mint window, premine share", async () => {
  const r = await runSkill(runeEtching, { txid: FEHU }, depsFor(realChain()));
  assert.ok(r.ok);
  const o = r.output as any;
  assert.equal(o.etching.runeId, "840000:1");
  assert.equal(o.etching.turbo, true);
  assert.equal(o.supply.maxSupply, "111111111");
  assert.equal(o.supply.perMint, "1");
  assert.equal(o.supply.premineSharePct, 99);
  assert.match(o.supply.mintWindow.status, /^open by height/);
});

test("rune-etching: a cenotaph is reported with its flaw, an uncommitted name fails, no runestone is not an error", async () => {
  const d = fakeData();
  const name = runeFromName("STELEXTESTRUNE")!;
  const cen = addTx(d, buildTx([{}], [{ script: runestoneScript([2, 1, 4, name, 6, 100, 24, 1]) }, { script: P2TR }]).hex, { confirmed: true, block_height: 980_000, block_hash: "11".repeat(32) });
  d.blocks.set("11".repeat(32), ["00".repeat(32), cen]);
  addTx(d, buildTx([{}], [{ script: P2TR }]).hex);
  const r = await runSkill(runeEtching, { txid: cen }, depsFor(d));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.equal(o.kind, "cenotaph");
  assert.equal(o.cenotaph.flaw, "unrecognized-even-tag");
  assert.equal(o.etching.runeId, "980000:1");
  assert.equal(o.etching.spacedName, "STELEXTESTRUNE");
  assert.equal(o.supply, null);
  assert.equal(o.validity.verdict, "invalid", "no input commits to the name");
  assert.deepEqual(o.unknownTags, ["24"]);

  const plain = [...d.txs.keys()].find((k) => k !== cen)!;
  const none = await runSkill(runeEtching, { txid: plain }, depsFor(d));
  assert.ok(none.ok);
  assert.equal((none.output as any).found, false);
});

// ---------------------------------------------------------------------------------------------------------------
// The audit, on a synthetic safetensors file split over three inscriptions

function safetensors(): Uint8Array {
  const header = utf8(JSON.stringify({ "w": { dtype: "F32", shape: [10, 10], data_offsets: [0, 400] }, "b": { dtype: "F16", shape: [10], data_offsets: [400, 420] } }));
  const f = new Uint8Array(8 + header.length + 420);
  new DataView(f.buffer).setBigUint64(0, BigInt(header.length), true);
  f.set(header, 8);
  for (let i = 8 + header.length; i < f.length; i++) f[i] = i % 251;
  return f;
}

function splitFile(d: FakeChainData, file: Uint8Array, parts: number, opts: { contentType?: (i: number) => string; parent?: string } = {}) {
  const size = Math.ceil(file.length / parts);
  const ids: string[] = [];
  const shas: string[] = [];
  for (let i = 0; i < parts; i++) {
    const chunk = file.subarray(i * size, (i + 1) * size);
    const fields: [number, Uint8Array][] = [[1, utf8(opts.contentType?.(i) ?? "application/octet-stream")]];
    if (opts.parent) fields.push([3, Uint8Array.from(Buffer.from(opts.parent.slice(0, 64), "hex").reverse())]);
    const txid = addTx(d, revealTx(envelope(fields, [chunk.subarray(0, 300), chunk.subarray(300)])).hex);
    ids.push(`${txid}i0`);
    shas.push(hexOf(sha256(chunk)));
  }
  return { ids, shas };
}

test("audit: joins the pieces, matches the hash, counts safetensors parameters, and allows for a rounded claim", async () => {
  const d = fakeData();
  const file = safetensors();
  const { ids } = splitFile(d, file, 3);
  const r = await runSkill(onchainModelAudit, { pieces: ids, expectedSha256: hexOf(sha256(file)), claimedParams: 100 }, depsFor(d));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.equal(o.verdict, "verified", JSON.stringify(o.issues));
  assert.equal(o.file.bytes, file.length);
  assert.equal(o.file.format, "safetensors");
  assert.equal(o.file.parameterCount, 110);
  assert.deepEqual(o.file.dtypes, { F32: 100, F16: 10 });
  assert.equal(o.paramCheck.gap, 10);
  assert.equal(o.paramCheck.withinRounding, true, "100 is read as ±50");
  assert.deepEqual(o.issues, []);
  assert.equal(o.pieces.length, 3);

  const off = await runSkill(onchainModelAudit, { pieces: ids, claimedParams: 7_000_000 }, depsFor(d));
  assert.ok(off.ok);
  assert.equal((off.output as any).verdict, "mismatch");
  assert.equal((off.output as any).paramCheck.withinRounding, false);
});

test("audit: a missing piece makes it incomplete and the header shows the file is cut short", async () => {
  const d = fakeData();
  const { ids } = splitFile(d, safetensors(), 3);
  const withHole = [ids[0]!, "ee".repeat(32) + "i0", ids[2]!];
  const r = await runSkill(onchainModelAudit, { pieces: withHole }, depsFor(d));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.equal(o.verdict, "incomplete");
  assert.equal(o.file.complete, false);
  assert.equal(o.pieces[1].status, "missing");
  assert.match(o.issues.join(" "), /Piece 2 .* is missing: transaction not found/);
  assert.match(o.issues.join(" "), /File structure:/);
});

test("audit: per-piece hashes name the pieces that are out of order; mixed types and a missing parent are flagged", async () => {
  const d = fakeData();
  const parent = "cd".repeat(32) + "i0";
  const { ids, shas } = splitFile(d, safetensors(), 3, { contentType: (i) => (i === 2 ? "text/plain" : "application/octet-stream"), parent });
  const swapped = [ids[1]!, ids[0]!, ids[2]!];
  const r = await runSkill(onchainModelAudit, { pieces: swapped, expectedPieceSha256: shas, parent }, depsFor(d));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.equal(o.verdict, "mismatch");
  assert.deepEqual(o.pieces[0].belongsAt, [2]);
  assert.deepEqual(o.pieces[1].belongsAt, [1]);
  assert.equal(o.pieces[2].matchesExpected, true);
  assert.match(o.issues.join(" "), /mixed content types/);
  assert.equal(o.parentCheck.declaredBy, 3);

  const noParent = fakeData();
  const plain = splitFile(noParent, safetensors(), 2);
  const r2 = await runSkill(onchainModelAudit, { pieces: plain.ids, parent }, depsFor(noParent));
  assert.ok(r2.ok);
  assert.deepEqual((r2.output as any).parentCheck.missingFrom, [1, 2]);
});

test("audit: a manifest inscription supplies the pieces, hashes and parameter claim", async () => {
  const d = fakeData();
  const file = safetensors();
  const { ids, shas } = splitFile(d, file, 3);
  const manifest = {
    model: { file: "w.safetensors", params: 110 },
    files: [{ name: "w.safetensors", sha256: hexOf(sha256(file)), chunks: ids.map((id, i) => ({ id, sha256: shas[i], bytes: null })) }],
  };
  const mid = addTx(d, revealTx(envelope([[1, utf8("application/json")]], [utf8(JSON.stringify(manifest))])).hex);
  const r = await runSkill(onchainModelAudit, { manifest: { inscriptionId: `${mid}i0`, file: "w.safetensors" } }, depsFor(d));
  assert.ok(r.ok, JSON.stringify(r));
  const o = r.output as any;
  assert.equal(o.verdict, "verified", JSON.stringify(o.issues));
  assert.equal(o.paramCheck.exact, true);
  assert.match(o.claimsFrom, /^manifest /);
  assert.ok(o.pieces.every((p: any) => p.matchesExpected === true));

  const wrongName = await runSkill(onchainModelAudit, { manifest: { inscriptionId: `${mid}i0`, file: "nope.bin" } }, depsFor(d));
  assert.ok(!wrongName.ok && wrongName.error.code === "not_found");
  assert.match(wrongName.error.message, /w\.safetensors/);
});

test("audit input rules: pieces or manifest, one hash per piece, at most 120 pieces", () => {
  const id = `${INS0}i0`;
  assert.equal(onchainModelAudit.input.safeParse({}).success, false);
  assert.equal(onchainModelAudit.input.safeParse({ pieces: [id], manifest: { inscriptionId: id, file: "x" } }).success, false);
  assert.equal(onchainModelAudit.input.safeParse({ pieces: [id, id], expectedPieceSha256: ["ab".repeat(32)] }).success, false);
  assert.equal(onchainModelAudit.input.safeParse({ pieces: Array(121).fill(id) }).success, false);
  assert.equal(roundingTolerance(15_700_000), 50_000);
  assert.equal(roundingTolerance(15_735_168), 0);
});

// ---------------------------------------------------------------------------------------------------------------
// The data source

test("source: falls back to the second mempool instance when mempool.space is unreachable, and reports 429/5xx as upstream_unavailable", async () => {
  const d = realChain();
  d.fail = { "mempool.space": "throw" };
  const log: string[] = [];
  const r = await runSkill(runeEtching, { txid: DOG }, depsFor(d, log));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal((r.output as any).source, "mempool.emzy.de");

  const down = realChain();
  down.fail = { "mempool.space": 503, "mempool.emzy.de": 500 };
  const r2 = await runSkill(runeEtching, { txid: DOG }, depsFor(down));
  assert.ok(!r2.ok);
  assert.equal(r2.error.code, "upstream_unavailable");
  assert.match(r2.error.message, /503.*500/);
});

test("source: a transaction that does not hash to the requested txid is refused", async () => {
  const d = realChain();
  d.swap = new Map([[DOG, fixtureHex(FEHU)]]);
  const r = await runSkill(runeEtching, { txid: DOG }, depsFor(d));
  assert.ok(!r.ok);
  assert.equal(r.error.code, "upstream_unavailable");
  assert.match(r.error.message, /hashes to/);
});

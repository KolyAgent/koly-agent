// Live smoke test for Stele against Bitcoin mainnet through mempool.space (or its fallback instance). Runs every
// skill on its example input and a few extra cases, checks the answers against facts verified by hand, and prints
// a condensed view of each.
//
//   node e2e/stele-live.ts

import assert from "node:assert/strict";
// Imported from the modules themselves, so this script does not depend on other agents loading.
import { createChains } from "../src/chains.ts";
import { createNet } from "../src/net.ts";
import { runSkill } from "../src/runtime.ts";
import type { SkillDef, SkillRun } from "../src/types.ts";
import { stele } from "../src/agents/stele/index.ts";

const net = createNet();
const chains = createChains({ net });
const deps = { net, chains };
// On a slow link the 18-piece audit (13.5 MB of hex) can outlast the skill's own limit; STELE_E2E_TIMEOUT_MS raises it.
const override = Number(process.env.STELE_E2E_TIMEOUT_MS ?? 0);
const skill = (id: string) => {
  const s = stele.skills.find((x) => x.id === id) as SkillDef;
  return override > 0 ? { ...s, timeoutMs: Math.max(s.timeoutMs ?? 30_000, override) } : s;
};

let failures = 0;
const readings: { label: string; reading: string }[] = [];

async function call(id: string, inputValue: unknown, view: (o: any) => unknown, check?: (r: SkillRun<any>) => void) {
  const r = await runSkill(skill(id), inputValue, deps);
  const label = `${id} ${JSON.stringify(inputValue).slice(0, 140)}`;
  try {
    if (check) check(r);
    else assert.equal(r.ok, true, r.ok ? "" : `${r.error.code}: ${r.error.message}`);
    console.log(`\nPASS ${label} (${r.ms} ms)`);
  } catch (e) {
    failures++;
    console.log(`\nFAIL ${label}: ${(e as Error).message}`);
  }
  console.log(JSON.stringify(r.ok ? view(r.output) : r.error, null, 1).slice(0, 3000));
  if (r.ok && typeof (r.output as any)?.reading === "string") {
    readings.push({ label, reading: (r.output as any).reading });
    // Every skill's reading is always there, and 1 to 3 sentences long.
    if ((r.output as any).reading.split(/(?<=[.!?])\s+(?=[A-Z0-9])/).length > 3) {
      failures++;
      console.log(`FAIL ${label}: reading has more than 3 sentences`);
    }
  } else if (r.ok) {
    failures++;
    console.log(`FAIL ${label}: no reading`);
  }
  return r;
}

const ok = (r: SkillRun<any>) => {
  assert.equal(r.ok, true, r.ok ? "" : `${r.error.code}: ${r.error.message}`);
  return (r as { output: any }).output;
};

console.log(`Stele live smoke, ${new Date().toISOString()}${override > 0 ? `, timeouts raised to ${override} ms` : ""}`);

// inscription-proof: inscription 0, a 793-byte PNG revealed in block 767,430.
await call("stele/inscription-proof", skill("stele/inscription-proof").example, (o) => ({ reading: o.reading, summary: o.summary, revealTx: o.revealTx, content: o.content, commit: o.commit, envelope: o.envelope }), (r) => {
  const o = ok(r);
  assert.equal(o.content.type, "image/png");
  assert.equal(o.content.bytes, 793);
  assert.equal(o.content.sniffedFormat, "png");
  assert.equal(o.revealTx.block.height, 767430);
  assert.ok(o.revealTx.block.confirmations > 200_000);
  assert.ok(o.revealTx.feeSats > 0);
  assert.equal(o.commit.looksRight, true);
  assert.equal(o.commit.scriptCommittedInOutput, true);
  assert.equal(o.envelope.charm.status, "blessed");
});

// The ordi BRC-20 deploy (block 779,832): decoded and valid by the single-inscription rules.
await call("stele/inscription-proof", { inscriptionId: "b61b0172d95e266c18aea0c624db987e971a5d6d4ebc2aaed85da4642d635735i0" }, (o) => ({ reading: o.reading, brc20: o.brc20, satpoint: o.satpoint, flags: o.flags }), (r) => {
  const o = ok(r);
  assert.equal(o.brc20.op, "deploy");
  assert.equal(o.brc20.tick, "ordi");
  assert.equal(o.brc20.verdict, "valid");
  assert.equal(o.satpoint.postageSats, 10000);
});

// A BRC-20 mint found in block 980,101.
await call("stele/inscription-proof", { inscriptionId: "c3216a86d074611a186820bf989cf287dd46abc0c8d1deab06a165cb583ce7d9i0" }, (o) => ({ reading: o.reading, brc20: o.brc20 }), (r) => {
  const o = ok(r);
  assert.equal(o.brc20.op, "mint");
  assert.equal(o.brc20.tick, "$NGF");
  assert.equal(o.brc20.amt, "1000");
});

// A recursive HTML inscription with 650 bytes of CBOR metadata (block 980,100), vindicated by the jubilee.
await call("stele/inscription-proof", { inscriptionId: "133746285fe023624ef5ef06582fda429a5db47ffd6eafec3d402d5e5e12a160i0" }, (o) => ({ reading: o.reading, recursion: o.content.recursion, metadataKeys: o.envelope.metadata?.keys, charm: o.envelope.charm, flags: o.flags }), (r) => {
  const o = ok(r);
  assert.deepEqual(o.content.recursion.inscriptions, ["f56165418bd1d99ff72d674a6a4f8394b5e76e51c0e52fe0c7a15358ef44d4aei0"]);
  assert.equal(o.envelope.metadata.decoded.license, "CC0 1.0");
  assert.equal(o.envelope.charm.status, "vindicated");
});

// An image with CBOR metadata whose transaction also etches an unnamed rune (block 980,100).
await call("stele/inscription-proof", { inscriptionId: "1ddcab46b9c31a623123c7802911da9ac1716e206e716ee5b9ca83d713414e90i0" }, (o) => ({ reading: o.reading, metadata: o.envelope.metadata?.decoded, typeCheck: o.content.typeCheck }), (r) => {
  const o = ok(r);
  assert.equal(o.envelope.metadata.name, "ᛖᛏᚲᚺᛦ");
  assert.equal(o.content.typeCheck.matches, true);
});

// The Brok manifest: a JSON inscription split over 58 pushes, revealed in block 979,799.
await call("stele/inscription-proof", { inscriptionId: "a43cad713d9babab21955e9ccf25b4aaa72fff20673246103e31492d4709fcdci0" }, (o) => ({ summary: o.summary, content: o.content, block: o.revealTx.block, commit: o.commit.summary }), (r) => {
  const o = ok(r);
  assert.equal(o.content.type, "application/json");
  assert.equal(o.content.bytes, 29730);
  assert.equal(o.content.textPreview, null, "no preview for non-text/* types");
  assert.equal(o.revealTx.block.height, 979799);
  assert.equal(o.commit.looksRight, true);
});

// Brok's SPEC.txt: text/plain, so a preview is given.
await call("stele/inscription-proof", { inscriptionId: "38c99ba21b83ab0e148e628e27dbf7cf3431d950489a63aecd7afb99a6da1d48" }, (o) => ({ content: o.content }), (r) => {
  const o = ok(r);
  assert.match(o.content.type, /^text\/plain/);
  assert.match(o.content.textPreview, /^ORDINANCE SPEC, VERSION 2/);
});

await call("stele/inscription-proof", { inscriptionId: "6fb976ab49dcec017f1e201e84395983204ae1a7c2abf7ced0a85d692e442799i5" }, () => null, (r) => {
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, "not_found");
});
// The DOG rune etching transaction also reveals a delegate inscription with no body.
await call("stele/inscription-proof", { inscriptionId: "e79134080a83fe3e0e06ed6990c5a9b63b362313341745707a2bff7d788a1375i0" }, (o) => ({ summary: o.summary, content: o.content, envelope: o.envelope, notes: o.notes }), (r) => {
  const o = ok(r);
  assert.equal(o.content, null);
  assert.equal(o.envelope.delegate, "618ffb4e23e19566c7567841187a1c424dfd775e4f8cb633a7a3d4836784835fi0");
});

// onchain-model-audit, small real pieces first: Brok's tokenizer (15 KB) and the last chunk of its weights (30 KB),
// with their SHA-256 from the on-chain manifest. In the given order they are swapped relative to the hashes.
const TOKENIZER = { id: "d28cbcb6a14aa4b2cf61bd3bf3378aff658d55bb5f5005089f1656a0a104054di0", sha: "2b526c707f6f4168b445f35c396147efa230b5e63db94d92acbd7805cec5146a" };
const LAST_CHUNK = { id: "4c1a0cf0bc3f07a43053166700c13063e1b5cef9a4fc3beecec3a6d24355994ei0", sha: "c832a908313e13ba71361dae57b63aeb3675643a9859f923f8a6b7f60e5db083" };
await call("stele/onchain-model-audit", { pieces: [TOKENIZER.id], expectedSha256: TOKENIZER.sha }, (o) => ({ summary: o.summary, verdict: o.verdict, file: o.file }), (r) => {
  const o = ok(r);
  assert.equal(o.verdict, "verified");
  assert.equal(o.file.bytes, 15368);
  assert.equal(o.file.parameterCount, null);
});
await call(
  "stele/onchain-model-audit",
  { pieces: [TOKENIZER.id, LAST_CHUNK.id], expectedPieceSha256: [LAST_CHUNK.sha, TOKENIZER.sha] },
  (o) => ({ summary: o.summary, verdict: o.verdict, issues: o.issues }),
  (r) => {
    const o = ok(r);
    assert.equal(o.verdict, "mismatch");
    assert.deepEqual(o.pieces[0].belongsAt, [2]);
    assert.deepEqual(o.pieces[1].belongsAt, [1]);
  },
);

// rune-etching: DOG•GO•TO•THE•MOON, rune 840000:3.
await call("stele/rune-etching", skill("stele/rune-etching").example, (o) => ({ reading: o.reading, summary: o.summary, etching: o.etching, supply: o.supply, validity: o.validity, redFlags: o.redFlags, premineTo: o.premineTo, edicts: o.edicts, block: o.block }), (r) => {
  const o = ok(r);
  assert.equal(o.kind, "runestone");
  assert.equal(o.etching.runeId, "840000:3");
  assert.equal(o.etching.spacedName, "DOG•GO•TO•THE•MOON");
  assert.equal(o.etching.divisibility, 5);
  assert.equal(o.etching.symbol, "🐕");
  assert.equal(o.supply.maxSupply, "100000000000");
  assert.equal(o.supply.premineSharePct, 100);
  assert.equal(o.validity.verdict, "valid");
  assert.equal(o.redFlags.level, "high");
  assert.equal(o.redFlags.flags[0].code, "large-premine");
});

// Z•Z•Z•Z•Z•FEHU•Z•Z•Z•Z•Z, rune 840000:1: open mint terms and turbo.
await call("stele/rune-etching", { txid: "2bb85f4b004be6da54f766c17c1e855187327112c231ef2ff35ebad0ea67c69e" }, (o) => ({ reading: o.reading, summary: o.summary, etching: o.etching, supply: o.supply, validity: o.validity, redFlags: o.redFlags }), (r) => {
  const o = ok(r);
  assert.equal(o.etching.runeId, "840000:1");
  assert.equal(o.etching.spacedName, "Z•Z•Z•Z•Z•FEHU•Z•Z•Z•Z•Z");
  assert.equal(o.etching.turbo, true);
  assert.equal(o.etching.terms.cap, "1111111");
  assert.equal(o.supply.maxSupply, "111111111");
});

// A transaction with no runestone (inscription 0's reveal).
await call("stele/rune-etching", { txid: "6fb976ab49dcec017f1e201e84395983204ae1a7c2abf7ced0a85d692e442799" }, (o) => ({ summary: o.summary, found: o.found }), (r) => {
  const o = ok(r);
  assert.equal(o.found, false);
});

// The full examples last: 18 inscriptions, about 13.5 MB of hex, the Brok weights.
// onchain-model-audit: the 18 pieces of Brok's model.ordw against the hash and parameter count in its manifest.
await call("stele/onchain-model-audit", skill("stele/onchain-model-audit").example, (o) => ({ reading: o.reading, summary: o.summary, verdict: o.verdict, file: o.file, paramCheck: o.paramCheck, issues: o.issues, pieces: o.pieces.length }), (r) => {
  const o = ok(r);
  assert.equal(o.verdict, "verified");
  assert.equal(o.file.bytes, 6744952);
  assert.equal(o.file.sha256, "be6284721005b36fa6b1def3ec5d01be7970b796ea76d8350bb59357356df5a7");
  assert.equal(o.file.format, "ordw");
  assert.equal(o.file.parameterCount, 15735168);
  assert.equal(o.paramCheck.withinRounding, true);
  assert.deepEqual(o.issues, []);
  assert.equal(o.file.sanity.looksLikeWeights, true);
  assert.ok(o.file.sanity.byteEntropy > 7.5);
});

// The same audit driven by the on-chain manifest, which also supplies per-piece hashes.
await call("stele/onchain-model-audit", { manifest: { inscriptionId: "a43cad713d9babab21955e9ccf25b4aaa72fff20673246103e31492d4709fcdci0", file: "model.ordw" } }, (o) => ({ reading: o.reading, summary: o.summary, verdict: o.verdict, claimsFrom: o.claimsFrom, paramCheck: o.paramCheck, manifestCheck: o.manifestCheck, nameCheck: o.file.nameCheck, issues: o.issues }), (r) => {
  const o = ok(r);
  assert.equal(o.verdict, "verified");
  assert.equal(o.paramCheck.claimed, 15735168);
  assert.equal(o.paramCheck.exact, true);
  assert.ok(o.pieces.every((p: any) => p.matchesExpected === true));
  assert.deepEqual(o.manifestCheck.mismatches, []);
  assert.equal(o.manifestCheck.checked.length, 7, "bytes and six config fields");
  assert.equal(o.file.nameCheck.matches, true);
});

console.log("\nReadings:");
for (const x of readings) console.log(`- ${x.label.slice(0, 90)}\n  ${x.reading}`);
console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);

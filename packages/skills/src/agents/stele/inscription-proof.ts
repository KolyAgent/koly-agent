import { z } from "zod";
import { SkillError, type SkillContext, type SkillDef } from "../../types.ts";
import { decodeBrc20, type Brc20 } from "./brc20.ts";
import { anomalies, decodeBody, inscriptionsOf, parseInscriptionId } from "./envelope.ts";
import { sniff } from "./formats.ts";
import { charmOf, checkContentType, initialSatpoint, MAX_STANDARD_TX_WEIGHT, metadataFacts, propertiesFacts, specialTags, type Satpoint } from "./ordfacts.ts";
import { findRecursion, RECURSIVE_TYPES, type Recursion } from "./recursion.ts";
import { runeName } from "./runes.ts";
import { blockFacts, checkCommit, feeOf, hex, hiroInscription, inscriptionIdInput, iso, sentences, sha256Hex, textPreview } from "./shared.ts";
import { createChain, MAX_TX_BYTES } from "./source.ts";

const input = z
  .object({
    inscriptionId: inscriptionIdInput.describe('Inscription id: the reveal transaction id, "i", and the envelope index, e.g. "6fb976ab…2799i0". A bare txid means index 0.'),
  })
  .strict();

type Input = z.output<typeof input>;

const MAX_DECODED = 16 * 1024 * 1024;
const LOADING_TYPES = /^(text\/html|image\/svg\+xml|text\/javascript|application\/javascript|application\/x-javascript|text\/css)\b/i;

interface ContentOut {
  type: string | null;
  encoding: string | null;
  bytes: number;
  sha256: string;
  decoded: { bytes: number; sha256: string } | { error: string } | null;
  firstBytesHex: string;
  sniffedFormat: string;
  textPreview: string | null;
  pushes: number;
  typeCheck: ReturnType<typeof checkContentType>;
  recursion: Recursion | null;
}

export interface InscriptionFlag {
  code: string;
  severity: "high" | "medium" | "low" | "info";
  detail: string;
}

async function run(inp: Input, ctx: SkillContext) {
  const { txid, index } = parseInscriptionId(inp.inscriptionId)!;
  const chain = createChain(ctx, { maxRequests: 24 });
  const [{ tx }, status, tip] = await Promise.all([chain.tx(txid), chain.status(txid), chain.tipHeight()]);

  const all = inscriptionsOf(tx);
  if (all.length === 0) throw new SkillError("not_found", `Transaction ${txid} carries no ord inscription envelope in any input's taproot script.`);
  const ins = all[index];
  if (!ins) throw new SkillError("not_found", `Transaction ${txid} carries ${all.length} inscription envelope(s) (i0 to i${all.length - 1}); there is no i${index}.`);

  const [commit, fee, hiro] = await Promise.all([checkCommit(chain, tx, ins.input), feeOf(chain, tx), hiroInscription(ctx, inp.inscriptionId)]);
  const block = blockFacts(status, tip);
  const notes: string[] = [];
  const flags: InscriptionFlag[] = [];
  const flag = (code: string, severity: InscriptionFlag["severity"], detail: string) => flags.push({ code, severity, detail });
  const charm = charmOf(ins, block.height);
  const cursed = charm.reasons.length > 0;

  let content: ContentOut | null = null;
  let brc20: Brc20 | null = null;
  let recursion: Recursion | null = null;
  if (ins.body) {
    const decoded = ins.contentEncoding ? decodeBody(ins.body, ins.contentEncoding, MAX_DECODED) : null;
    const plain = decoded?.ok ? decoded.bytes : ins.body;
    const sniffed = sniff(plain);
    const typeCheck = checkContentType(ins.contentType, sniffed);
    if (decoded && !decoded.ok) flag("encoding-broken", "medium", `The body does not decode with its content encoding: ${decoded.reason}.`);
    else if (typeCheck.matches === false) flag("type-mismatch", "medium", typeCheck.note!);
    const usable = !decoded || decoded.ok;
    if (usable && ins.contentType && RECURSIVE_TYPES.test(ins.contentType) && (sniffed === "text" || sniffed === "json")) {
      recursion = findRecursion(new TextDecoder("utf-8", { fatal: false }).decode(plain), inp.inscriptionId);
      // URLs inside JSON or Markdown are data; in HTML, SVG, JavaScript and CSS they are fetches the sandbox blocks.
      if (recursion.externalHosts.length && LOADING_TYPES.test(ins.contentType)) flag("off-chain-urls", "medium", `It links to off-chain hosts (${recursion.externalHosts.slice(0, 5).join(", ")}), which ord's sandbox blocks: that part will not load from Bitcoin.`);
    }
    if (usable && (sniffed === "text" || sniffed === "json")) {
      // Indexers ignore content encoding; the decoded body is read so the problem can be named.
      brc20 = decodeBrc20(ins.contentType, plain, { height: block.height, cursed, encoded: !!ins.contentEncoding, delegated: !!ins.delegate });
      if (brc20?.verdict === "invalid") flag("brc20-invalid", "medium", `It looks like a BRC-20 operation but breaks the indexing rules: ${brc20.problems[0]}`);
    }
    content = {
      type: ins.contentType,
      encoding: ins.contentEncoding,
      bytes: ins.body.length,
      sha256: sha256Hex(ins.body),
      decoded: decoded ? (decoded.ok ? { bytes: decoded.bytes.length, sha256: sha256Hex(decoded.bytes) } : { error: decoded.reason }) : null,
      firstBytesHex: hex(plain.subarray(0, 32)),
      sniffedFormat: sniffed,
      textPreview: decoded && !decoded.ok ? null : textPreview(ins.contentType, plain),
      pushes: ins.bodyPushes,
      typeCheck,
      recursion,
    };
    if (!ins.contentType) notes.push("The envelope has no content type (tag 1); ord serves such content as raw bytes.");
    else if (typeCheck.note && typeCheck.matches !== false) notes.push(typeCheck.note);
    if (ins.delegate) flag("delegate-and-body", "info", "It has both a delegate and a body; ord serves the delegate's content, so this body is not what viewers see.");
  } else {
    notes.push(ins.delegate ? "The envelope has no body; its content comes from the delegate inscription." : "The envelope has no body tag, so the inscription has no content.");
    if (!ins.delegate) flag("no-content", "low", "The envelope has no body and no delegate, so there is nothing to show.");
  }

  const metadata = ins.metadata ? metadataFacts(ins.metadata) : null;
  if (metadata?.error) flag("metadata-undecodable", "low", `The metadata (tag 5) is not clean CBOR: ${metadata.error}.`);
  const properties = ins.properties ? propertiesFacts(ins.properties, ins.propertyEncoding) : null;
  if (properties?.ignoredByOrd) flag("properties-ignored", "low", `ord ignores its properties (tag 17): ${properties.ignoredByOrd}.`);
  else if (properties?.error) flag("properties-undecodable", "low", `The properties (tag 17) do not decode: ${properties.error}.`);
  if (ins.metaprotocol && /[^\x20-\x7e]/.test(ins.metaprotocol)) flag("metaprotocol-binary", "low", "The metaprotocol field (tag 7) is not printable text.");

  // Where the inscription's sat goes, and whether it is bound to one.
  const satpoint: Satpoint | null = fee.inputValues ? initialSatpoint(tx, ins, fee.inputValues) : null;
  const zeroInput = commit.prevoutValueSats === 0;
  const unbound = zeroInput || ins.unrecognizedEvenField;
  if (unbound) flag("unbound", "medium", zeroInput ? "Its input spends a 0-sat output, so ord binds it to no sat: it cannot be owned or moved." : "It has an even tag ord does not know, so ord binds it to no sat: it cannot be owned or moved.");
  else if (satpoint?.lands === "fee") flag("to-miner", "low", "Its sat is spent as fee, so ord places it with the block's miner (in the coinbase), not in this transaction's outputs.");
  for (const t of specialTags(ins)) notes.push(t);

  const weight = tx.weight;
  const standard = weight <= MAX_STANDARD_TX_WEIGHT;
  if (!standard) flag("non-standard-size", "info", `The reveal weighs ${weight.toLocaleString("en-US")} WU, over the ${MAX_STANDARD_TX_WEIGHT.toLocaleString("en-US")} WU nodes relay; a miner must have taken it directly.`);
  if (fee.feeRateSatVb !== null) {
    if (fee.feeSats === 0) flag("zero-fee", "info", "The reveal pays no fee; it can only have reached a block directly through a miner.");
    else if (fee.feeRateSatVb < 0.1) flag("below-relay-floor", "info", `It pays ${fee.feeRateSatVb} sat/vB, under even the 0.1 sat/vB relay floor of current Bitcoin Core; a miner must have taken it directly.`);
    else if (fee.feeRateSatVb < 1) flag("low-fee", "info", `It pays ${fee.feeRateSatVb} sat/vB, under the 1 sat/vB that Bitcoin Core relayed before version 29.1.`);
  }
  if (!commit.looksRight) flag("commit-failed", "high", commit.summary);
  if (charm.status === "cursed") flag("cursed", "info", charm.explanation);
  if (!block.confirmed) flag("unconfirmed", "info", "The reveal is not in a block yet.");

  if (all.length > 1) notes.push(`This transaction reveals ${all.length} inscriptions (i0 to i${all.length - 1}).`);
  if (!block.confirmed) notes.push("The reveal transaction is not confirmed yet; nothing is final until it is in a block.");
  if (fee.feeSats === null) notes.push("The fee is left out: the transaction has too many inputs to fetch every spent output.");
  if (hiro.note) notes.push(hiro.note);

  const weird = anomalies(ins);
  const summary =
    `${inp.inscriptionId}: ${content ? `${content.type ?? "no content type"}, ${content.bytes} bytes, sha256 ${content.sha256.slice(0, 16)}…` : "no body"}` +
    `${block.confirmed ? `, revealed in block ${block.height} (${block.confirmations} confirmations)` : ", not yet confirmed"}. ` +
    (commit.looksRight ? "Commit/reveal structure checks out." : `Commit check failed: ${commit.summary}`);

  const reading = inscriptionReading({ id: inp.inscriptionId, content, delegate: ins.delegate, block, brc20, recursion, metadata, properties, parents: ins.parents, charm: charm.status, flags, commitOk: commit.looksRight });

  return {
    inscriptionId: inp.inscriptionId,
    summary,
    reading,
    revealTx: {
      txid,
      txidVerified: true,
      envelopes: all.length,
      size: tx.size,
      vsize: fee.vsize,
      weight,
      standardSize: standard,
      feeSats: fee.feeSats,
      feeRateSatVb: fee.feeRateSatVb,
      feePerContentByteSats: fee.feeSats !== null && ins.body && ins.body.length ? Math.round((fee.feeSats / ins.body.length) * 1000) / 1000 : null,
      block,
    },
    content,
    brc20,
    envelope: {
      input: ins.input,
      offset: ins.offset,
      pointer: ins.pointer === null ? null : ins.pointer.toString(),
      parents: ins.parents,
      delegate: ins.delegate,
      metaprotocol: ins.metaprotocol,
      metadata: metadata
        ? { bytes: metadata.bytes, firstBytesHex: metadata.firstBytesHex, encoding: metadata.encoding, decoded: metadata.decoded, keys: metadata.keys, name: metadata.name, error: metadata.error }
        : null,
      properties,
      rune: ins.rune ? runeNameFromBytes(ins.rune) : null,
      anomalies: weird,
      charm,
      unbound,
    },
    satpoint,
    flags,
    commit,
    indexer: hiro.data,
    notKnowableHere: [
      "The global inscription number: it depends on every inscription before it and needs a full ord index.",
      "The current owner: transfers after the reveal move the inscription with its sat, and following them needs an index.",
      "Whether parents are proven: ord also requires the parent's sat to be spent in this transaction, which needs the parent's location at that time.",
      "Whether it is a reinscription (its sat already carried an inscription) and the sat's number and rarity: both need ord's sat index.",
      "For BRC-20: whether the ticker was already deployed and whether a mint or transfer is within limits and balances.",
    ],
    limits: `Downloads at most ${MAX_TX_BYTES / 1048576} MiB of transaction data per call. Content is reported as bytes and hashes, never rendered or run.`,
    source: chain.stats().source,
    asOf: iso(ctx.now()),
    basis: "rules" as const,
    notes,
  };
}

function runeNameFromBytes(b: Uint8Array): string | null {
  if (b.length > 16) return null;
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]!);
  return runeName(n);
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Up to three sentences, each built only from fields of the same output. */
function inscriptionReading(x: {
  id: string;
  content: { type: string | null; bytes: number } | null;
  delegate: string | null;
  block: { confirmed: boolean; height: number | null; time: string | null };
  brc20: Brc20 | null;
  recursion: Recursion | null;
  metadata: { bytes: number; keys: string[] | null; name: string | null } | null;
  properties: { galleryItems: number; title: string | null } | null;
  parents: string[];
  charm: string;
  flags: InscriptionFlag[];
  commitOk: boolean;
}): string {
  const short = `${x.id.slice(0, 8)}…${x.id.slice(x.id.indexOf("i"))}`;
  const when = x.block.confirmed ? `revealed in block ${x.block.height}${x.block.time ? ` on ${x.block.time.slice(0, 10)}` : ""}` : "not yet in a block";
  const what = x.content
    ? `a ${x.content.bytes.toLocaleString("en-US")}-byte ${x.content.type ?? "untyped"} inscription`
    : x.delegate
      ? `an inscription with no body that shows the content of ${x.delegate.slice(0, 8)}…`
      : "an inscription with no content";
  const s1 = `${short} is ${what}, ${when}.`;

  let s2: string | null = null;
  if (x.brc20) {
    const b = x.brc20;
    const terms = b.op === "deploy" ? ` (max ${b.max ?? "?"}, ${b.lim ? `limit ${b.lim} per mint` : "no per-mint limit"}${b.dec !== null ? `, ${b.dec} decimals` : ""})` : b.amt ? ` for ${b.amt}` : "";
    s2 = `It is a BRC-20 ${b.op} of "${b.tick}"${terms}, ${b.verdict === "valid" ? "valid by the rules one inscription can be checked against" : `invalid: ${b.problems[0]}`}`;
    if (!/[.!?]$/.test(s2)) s2 += ".";
  } else {
    const bits: string[] = [];
    if (x.recursion && x.recursion.inscriptions.length) bits.push(`loads ${plural(x.recursion.inscriptions.length, "other inscription")} by recursion`);
    else if (x.recursion && x.recursion.refs.length) bits.push(`reads on-chain data through ${plural(x.recursion.refs.length, "recursive endpoint")}`);
    if (x.metadata) bits.push(`carries ${x.metadata.bytes} bytes of CBOR metadata${x.metadata.name ? ` named "${x.metadata.name.slice(0, 60)}"` : x.metadata.keys?.length ? ` (keys: ${x.metadata.keys.slice(0, 4).join(", ")}${x.metadata.keys.length > 4 ? ", …" : ""})` : ""}`);
    if (x.properties?.galleryItems) bits.push(`is a gallery of ${plural(x.properties.galleryItems, "item")}`);
    else if (x.properties?.title) bits.push(`has the title "${x.properties.title.slice(0, 60)}"`);
    if (x.parents.length) bits.push(`names ${plural(x.parents.length, "parent")}`);
    if (bits.length) s2 = `It ${bits.slice(0, -1).join(", ")}${bits.length > 1 ? " and " : ""}${bits[bits.length - 1]}.`;
  }

  const red = x.flags.filter((f) => f.severity !== "info");
  const s3 = red.length
    ? `Flags: ${red.map((f) => f.code).join(", ")}${x.charm !== "blessed" ? `; ord status ${x.charm}` : ""}.`
    : `No red flags: ${x.commitOk ? "the commit checks out" : "see the commit check"}${x.content ? ", the bytes fit the content type" : ""}, and ord status is ${x.charm}.`;
  return sentences(s1, s2, s3);
}

export const inscriptionProof: SkillDef<typeof input> = {
  id: "stele/inscription-proof",
  agent: "stele",
  name: "Inscription proof",
  summary: "Reads an Ordinals inscription straight from its Bitcoin reveal transaction: content, hashes, block, fee, commit check, ord status, BRC-20, recursion and metadata, with a plain-English reading.",
  description:
    "Downloads the reveal transaction from mempool.space, re-hashes it to confirm the txid, and parses the ord envelope (OP_FALSE OP_IF \"ord\" … OP_ENDIF) from the witness the way ord does, including envelopes split over many pushes and several envelopes per transaction. Returns the content type and encoding, byte size, SHA-256 of the body (and of the decoded body for br/gzip), the first 32 bytes as hex, a short text preview for text/* only, and whether the bytes match the declared content type. It decodes CBOR metadata (tag 5) and properties (tag 17: gallery items, title, traits), lists recursive references (/content/<id> and ord's /r/ endpoints) and off-chain URLs in HTML, SVG, JavaScript and CSS, and decodes and checks BRC-20 deploy, mint and transfer JSON against the published indexing rules. It works out ord's curse reasons and what the jubilee at block 824,544 made of them (blessed, cursed or vindicated), whether the inscription is bound to a sat, and its initial satpoint and postage. It downloads the commit transaction and checks that the envelope sits in a taproot script-path spend whose script really is committed in the spent output's key, and reports fee, fee rate and size against relay norms. Every answer has a short reading and a list of flags. Without an ord index it cannot give the inscription number, the current owner, proof of parenthood, reinscription or BRC-20 balances; it says so instead of guessing. Content is never rendered or executed. At most 16 MiB of transaction data per call.",
  priceUsd: "0.005",
  input,
  example: { inscriptionId: "6fb976ab49dcec017f1e201e84395983204ae1a7c2abf7ced0a85d692e442799i0" },
  timeoutMs: 30_000,
  run,
};

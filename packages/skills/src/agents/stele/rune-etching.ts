import { z } from "zod";
import type { SkillContext, SkillDef } from "../../types.ts";
import { bytesToHex, instructions, scriptType, tapscriptOf, type Tx } from "./btc.ts";
import { runeRisk, type RuneRisk } from "./rune-flags.ts";
import { blockFacts, iso, sentences, txidInput, type BlockFacts } from "./shared.ts";
import { createChain, type Chain } from "./source.ts";
import {
  COMMIT_CONFIRMATIONS,
  commitment,
  decipher,
  FLAW_TEXT,
  formatAmount,
  idString,
  minimumAtHeight,
  mintWindow,
  RESERVED,
  reservedRune,
  runeName,
  spacedName,
  supplyOf,
  trailingSpacerBits,
  unlockHeight,
  type Artifact,
  type Etching,
  type Terms,
} from "./runes.ts";

const input = z
  .object({
    txid: txidInput.describe("Bitcoin transaction id (64 hex characters) whose runestone to decode, usually an etching."),
  })
  .strict();

type Input = z.output<typeof input>;

type CommitFinding = {
  input: number;
  commitTxid: string;
  prevoutType: string;
  commitHeight: number | null;
  confirmationsAtReveal: number | null;
  ok: boolean;
};

/** ord's tx_commits_to_rune: an input whose tapscript pushes the rune's commitment, spending a taproot output confirmed 6+ blocks earlier. */
async function commitFindings(chain: Chain, tx: Tx, rune: bigint, revealHeight: number): Promise<CommitFinding[]> {
  const want = bytesToHex(commitment(rune));
  const candidates: number[] = [];
  tx.inputs.forEach((inp, i) => {
    const ts = tapscriptOf(inp.witness);
    if (!ts) return;
    for (const ins of instructions(ts.script)) {
      if (ins.kind === "error") break;
      if (ins.kind === "push" && bytesToHex(ins.data) === want) {
        candidates.push(i);
        break;
      }
    }
  });
  const out: CommitFinding[] = [];
  for (const i of candidates.slice(0, 4)) {
    const inp = tx.inputs[i]!;
    const [{ tx: prev }, status] = await Promise.all([chain.tx(inp.prevTxid), chain.status(inp.prevTxid)]);
    const o = prev.outputs[inp.prevVout];
    const type = o ? scriptType(o.script) : "missing";
    const h = status.confirmed && typeof status.block_height === "number" ? status.block_height : null;
    const conf = h === null ? null : revealHeight - h + 1;
    out.push({ input: i, commitTxid: inp.prevTxid, prevoutType: type, commitHeight: h, confirmationsAtReveal: conf, ok: type === "v1_p2tr" && conf !== null && conf >= COMMIT_CONFIRMATIONS });
  }
  return out;
}

const pct = (part: bigint, whole: bigint) => (whole === 0n ? null : Number((part * 1_000_000n) / whole) / 10_000);

async function hiroRune(ctx: SkillContext, runeId: string): Promise<{ data: Record<string, unknown> | null; note: string | null }> {
  const key = ctx.keys.hiroApiKey;
  if (!key) return { data: null, note: null };
  try {
    const r = await ctx.net.json<Record<string, unknown>>(`https://api.hiro.so/runes/v1/etchings/${runeId}`, { headers: { "x-api-key": key }, timeoutMs: 8_000 });
    const s = (r.supply ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : null);
    return {
      data: {
        source: "Hiro runes API (an indexer; not checked by Stele)",
        number: typeof r.number === "number" ? r.number : null,
        spacedName: typeof r.spaced_name === "string" ? r.spaced_name : null,
        currentSupply: str(s.current),
        minted: str(s.minted),
        totalMints: str(s.total_mints),
        burned: str(s.burned),
        mintable: typeof s.mintable === "boolean" ? s.mintable : null,
      },
      note: null,
    };
  } catch {
    return { data: null, note: "Hiro's runes indexer was asked for mint progress but did not answer; it is left out." };
  }
}

type Check = { check: string; result: "pass" | "fail" | "unknown"; detail: string };

/** Position of the transaction in its block, which with the height makes the rune id. Needs the block's transaction list. */
async function blockPosition(chain: Chain, block: BlockFacts, txid: string): Promise<number | null> {
  if (!block.confirmed || !block.hash) return null;
  const i = (await chain.blockTxids(block.hash)).indexOf(txid);
  return i >= 0 ? i : null;
}

/** ord's rules for a given name: unlocked at this height, not reserved, committed 6+ blocks earlier. */
async function nameChecks(chain: Chain, tx: Tx, rune: bigint, etchHeight: number): Promise<Check[]> {
  const name = runeName(rune);
  const min = minimumAtHeight(etchHeight);
  const tooShort = rune < min;
  const reserved = rune >= RESERVED;
  const found = await commitFindings(chain, tx, rune, etchHeight);
  const ok = found.find((f) => f.ok);
  return [
    {
      check: "name unlocked at this height",
      result: tooShort ? "fail" : "pass",
      detail: tooShort
        ? `${name} is below the minimum name ${runeName(min)} at block ${etchHeight}; it unlocks at block ${unlockHeight(rune) ?? "never"}.`
        : `At block ${etchHeight} the shortest names allowed are ${runeName(min).length} letters (from ${runeName(min)}); ${name} qualifies.`,
    },
    { check: "name not reserved", result: reserved ? "fail" : "pass", detail: reserved ? "Names this long are reserved for etchings that give no name." : "Not in the reserved range." },
    {
      check: `commitment ${COMMIT_CONFIRMATIONS}+ blocks old`,
      result: ok ? "pass" : "fail",
      detail: ok
        ? `Input ${ok.input} reveals the name's commitment from taproot output ${ok.commitTxid}, confirmed at block ${ok.commitHeight}, ${ok.confirmationsAtReveal} confirmations before the etching.`
        : found.length
          ? `The name's commitment is pushed in input ${found[0]!.input}, but the spent output is ${found[0]!.prevoutType} with ${found[0]!.confirmationsAtReveal ?? "no"} confirmation(s) at the etching; ${COMMIT_CONFIRMATIONS} on a taproot output are needed.`
          : "No input's tapscript pushes the name's commitment, so the etching does not commit to its name.",
    },
    { check: "name not already etched", result: "unknown", detail: "Needs a runes index; a name etched before wins and this etching then creates nothing." },
  ];
}

const UNNAMED_CHECK: Check = {
  check: "name",
  result: "pass",
  detail: "No name was given, so the protocol assigns a reserved name from the block and position; there is nothing to commit to.",
};

function validityOf(checks: Check[], cenotaph: boolean, confirmed: boolean, named: boolean) {
  const nameFail = checks.some((c) => c.result === "fail" && c.check !== "not a cenotaph");
  return {
    verdict: nameFail ? "invalid" : !confirmed ? "pending" : cenotaph ? "cenotaph" : "valid",
    meaning: nameFail
      ? "No rune is created by this transaction."
      : !confirmed
        ? "Not in a block yet."
        : cenotaph
          ? "The rune is created, but with no supply and no mint."
          : "The rune is created with the terms below.",
    caveat: named && !nameFail ? "Unless an earlier etching took the same name, which needs a runes index to rule out." : null,
    checks,
  };
}

function mintStatus(terms: Terms, etchBlock: number | null, tip: number, startH: bigint | null, endH: bigint | null): string {
  if ((terms.cap ?? 0n) === 0n || (terms.amount ?? 0n) === 0n) return "terms set, but cap or amount is zero, so nothing can be minted";
  if (etchBlock === null && (terms.offsetStart !== null || terms.offsetEnd !== null)) return "the window counts from the etching block, which is not known yet";
  if (startH !== null && BigInt(tip + 1) < startH) return `not open yet: opens at block ${startH}`;
  if (endH !== null && BigInt(tip + 1) >= endH) return `closed by height: the last mint block was ${endH - 1n}`;
  return `open by height at block ${tip + 1}${endH !== null ? `, until block ${endH - 1n}` : ", with no end height"}; how many of the ${terms.cap} mints are used needs a runes index`;
}

/** Where premined units land: edicts for this rune (id 0:0) place them first, the rest goes to the pointer or the first non-OP_RETURN output. */
function premineDestination(art: Artifact, tx: Tx) {
  const edictOutputs = [...new Set(art.edicts.filter((ed) => ed.id.block === 0n && ed.id.tx === 0n).map((ed) => ed.output))];
  const firstSpendable = tx.outputs.findIndex((o) => scriptType(o.script) !== "op_return");
  const remainderTo = art.pointer ?? (firstSpendable >= 0 ? firstSpendable : null);
  return {
    edictOutputs,
    remainderTo,
    note: edictOutputs.length
      ? `Edicts send premined units to output(s) ${edictOutputs.join(", ")}; whatever they leave goes to output ${remainderTo ?? "none (burned)"}.`
      : `The whole premine goes to output ${remainderTo ?? "none (burned)"}${art.pointer !== null ? " (set by the pointer)" : ", the first output that is not OP_RETURN"}.`,
  };
}

interface EtchingContext {
  tx: Tx;
  art: Artifact;
  e: Etching;
  block: BlockFacts;
  tip: number;
  etchHeight: number;
  runeId: string | null;
  name: string | null;
  spaced: string | null;
  verdict: string;
}

/** An etching that is not a cenotaph: its terms, supply, mint window, red flags and where the premine goes. */
function openEtching(x: EtchingContext) {
  const { e, block, tip } = x;
  const terms = e.terms;
  const divisibility = e.divisibility ?? 0;
  const max = supplyOf(e)!;
  const premine = e.premine ?? 0n;
  const mintable = terms ? (terms.cap ?? 0n) * (terms.amount ?? 0n) : 0n;
  const window = terms ? mintWindow(terms, block.height) : null;
  const startH = window?.start ?? null;
  const endH = window?.end ?? null;
  const supply = {
    maxSupply: formatAmount(max, divisibility),
    maxSupplyRaw: max.toString(),
    premine: formatAmount(premine, divisibility),
    premineSharePct: pct(premine, max),
    mintableSupply: formatAmount(mintable, divisibility),
    perMint: terms?.amount != null ? formatAmount(terms.amount, divisibility) : null,
    mintWindow: terms
      ? { firstBlock: startH?.toString() ?? null, lastBlock: endH === null ? null : (endH - 1n).toString(), status: mintStatus(terms, block.height, tip, startH, endH) }
      : null,
    formula: "max supply = premine + cap × amount",
  };
  const etching = {
    runeId: x.runeId,
    name: x.name,
    spacedName: x.spaced,
    nameGiven: e.rune !== null,
    spacersRaw: e.spacers?.toString() ?? null,
    divisibility,
    symbol: e.symbol,
    symbolShown: e.symbol ?? "¤",
    premineRaw: e.premine?.toString() ?? null,
    terms: terms
      ? {
          amountRaw: terms.amount?.toString() ?? null,
          cap: terms.cap?.toString() ?? null,
          heightStart: terms.heightStart?.toString() ?? null,
          heightEnd: terms.heightEnd?.toString() ?? null,
          offsetStart: terms.offsetStart?.toString() ?? null,
          offsetEnd: terms.offsetEnd?.toString() ?? null,
        }
      : null,
    turbo: e.turbo,
  };
  const risk = runeRisk({
    validityVerdict: x.verdict,
    cenotaph: false,
    premineSharePct: supply.premineSharePct,
    hasTerms: !!terms,
    cap: terms?.cap ?? null,
    amount: terms?.amount ?? null,
    windowStart: startH,
    windowEnd: endH,
    etchHeight: x.etchHeight,
    turbo: e.turbo,
    opReturnScriptBytes: x.tx.outputs[x.art.vout]!.script.length,
  });
  return { etching, supply, risk, premineTo: premine > 0n ? premineDestination(x.art, x.tx) : null };
}

/** An etching inside a cenotaph keeps only its name: no supply and no mint. */
function cenotaphEtching(x: EtchingContext) {
  return {
    etching: { runeId: x.runeId, name: x.name, spacedName: x.spaced, nameGiven: x.e.rune !== null, note: "On a cenotaph only the name is kept; the rune gets no supply and cannot be minted." },
    supply: null,
    risk: runeRisk({
      validityVerdict: x.verdict,
      cenotaph: true,
      premineSharePct: null,
      hasTerms: false,
      cap: null,
      amount: null,
      windowStart: null,
      windowEnd: null,
      etchHeight: x.etchHeight,
      turbo: false,
      opReturnScriptBytes: x.tx.outputs[x.art.vout]!.script.length,
    }),
    premineTo: null,
  };
}

async function etchingFacts(
  ctx: SkillContext,
  chain: Chain,
  at: { tx: Tx; art: Artifact; e: Etching; block: BlockFacts; tip: number; txIndex: number | null; runeId: string | null },
  notes: string[],
) {
  const { tx, art, e, block, tip, txIndex, runeId } = at;
  const etchHeight = block.height ?? tip + 1;
  const rune = e.rune ?? (block.height !== null && txIndex !== null ? reservedRune(block.height, txIndex) : null);
  const name = rune === null ? null : runeName(rune);
  const spacers = e.spacers ?? 0n;

  const checks = e.rune !== null ? await nameChecks(chain, tx, e.rune, etchHeight) : [UNNAMED_CHECK];
  if (art.cenotaph) checks.push({ check: "not a cenotaph", result: "fail", detail: `Cenotaph: ${FLAW_TEXT[art.flaw!]}. If the name is valid it is still etched, but with no premine and no open mint terms.` });
  if (!block.confirmed) checks.push({ check: "confirmed", result: "unknown", detail: "The transaction is not in a block yet; the checks above use the next block's height." });
  const validity = validityOf(checks, art.cenotaph, block.confirmed, e.rune !== null);

  const spaced = name === null ? null : spacedName(name, spacers);
  if (name !== null && trailingSpacerBits(name, spacers)) notes.push("The spacers field has bits at or past the last letter; ord ignores them when it shows the name.");
  const x: EtchingContext = { tx, art, e, block, tip, etchHeight, runeId, name, spaced, verdict: validity.verdict };
  const parts = art.cenotaph ? cenotaphEtching(x) : openEtching(x);

  const hiro = runeId ? await hiroRune(ctx, runeId) : { data: null, note: null };
  if (hiro.note) notes.push(hiro.note);
  return { ...parts, validity, indexer: hiro.data };
}

function edictRows(art: Artifact, tx: Tx, runeId: string | null) {
  return art.edicts.map((ed) => ({
    runeId: ed.id.block === 0n && ed.id.tx === 0n ? (runeId ?? "this etching") : idString(ed.id),
    amountRaw: ed.amount.toString(),
    output: ed.output,
    target: ed.output === tx.outputs.length ? "split across all non-OP_RETURN outputs" : scriptType(tx.outputs[ed.output]!.script),
  }));
}

function summaryOf(art: Artifact, facts: Awaited<ReturnType<typeof etchingFacts>> | null, runeId: string | null, edictCount: number): string {
  if (art.etching && facts) {
    const n = facts.etching.spacedName ?? "(reserved name, needs the block position)";
    const supply = facts.supply ? `Max supply ${facts.supply.maxSupply}, premine ${facts.supply.premineSharePct ?? 0}%.` : "";
    return `${art.cenotaph ? "Cenotaph etching" : "Etching"} of ${n}${runeId ? ` (rune id ${runeId})` : ""}. ${supply} Validity: ${facts.validity.verdict}.`;
  }
  if (art.mint) return `${art.cenotaph ? "Cenotaph with a" : "A"} mint of rune ${idString(art.mint)}${edictCount ? ` and ${edictCount} edict(s)` : ""}.`;
  return `${art.cenotaph ? `Cenotaph (${FLAW_TEXT[art.flaw!]})` : "Runestone"} with ${edictCount} edict(s) and no etching.`;
}

async function run(inp: Input, ctx: SkillContext) {
  const chain = createChain(ctx, { maxRequests: 20 });
  const [{ tx }, status, tip] = await Promise.all([chain.tx(inp.txid), chain.status(inp.txid), chain.tipHeight()]);
  const block = blockFacts(status, tip);
  const art = decipher(tx);
  const base = { txid: inp.txid, txidVerified: true, block };

  if (!art) {
    return {
      ...base,
      summary: "No runestone: no output starts with OP_RETURN OP_13.",
      reading: sentences(`Transaction ${inp.txid.slice(0, 12)}… carries no runestone: no output starts with OP_RETURN OP_13.`, "Any runes in its inputs move to its first output that is not OP_RETURN."),
      found: false,
      kind: null,
      asOf: iso(ctx.now()),
      source: chain.stats().source,
      basis: "rules" as const,
      notes: ["Without a runestone, the protocol moves any runes in the inputs to the first non-OP_RETURN output."],
    };
  }

  // Rune id = block:index of the etching transaction.
  const txIndex = art.etching ? await blockPosition(chain, block, inp.txid) : null;
  const runeId = block.height !== null && txIndex !== null ? `${block.height}:${txIndex}` : null;
  const notes: string[] = [];
  const facts = art.etching ? await etchingFacts(ctx, chain, { tx, art, e: art.etching, block, tip, txIndex, runeId }, notes) : null;
  const etching = facts?.etching ?? null;
  const supply = facts?.supply ?? null;
  const validity = facts?.validity ?? null;
  const risk = facts?.risk ?? null;

  const edicts = edictRows(art, tx, runeId);
  const fail = validity?.checks.find((c) => c.result === "fail" && c.check !== "not a cenotaph") ?? null;
  const reading = runeReading({
    txid: inp.txid,
    art,
    spacedName: etching?.spacedName ?? null,
    symbol: etching && "symbol" in etching ? etching.symbol : null,
    cap: etching && "terms" in etching ? (etching.terms?.cap ?? null) : null,
    maxSupply: supply?.maxSupply ?? null,
    premineSharePct: supply?.premineSharePct ?? null,
    perMint: supply?.perMint ?? null,
    mintStatus: supply?.mintWindow?.status ?? null,
    verdict: validity?.verdict ?? null,
    fail: fail ? `${fail.check}: ${fail.detail}` : null,
    risk,
    runeId,
    block,
    edictCount: edicts.length,
  });

  if (edicts.some((e) => e.runeId !== runeId)) notes.push("Edict amounts for other runes are raw integers; their divisibility is set in their own etchings.");
  notes.push("A runestone is read the same way by every indexer, but whether an etching takes effect also depends on the commit transaction being 6+ blocks deep and on the name being free; the checks say which of these could be confirmed here.");

  return {
    ...base,
    summary: summaryOf(art, facts, runeId, edicts.length),
    reading,
    found: true,
    kind: art.cenotaph ? "cenotaph" : "runestone",
    runestoneOutput: art.vout,
    payloadHex: bytesToHex(art.payload).slice(0, 400),
    etching,
    supply,
    validity,
    redFlags: risk,
    premineTo: facts?.premineTo ?? null,
    mint: art.mint ? idString(art.mint) : null,
    pointer: art.pointer,
    edicts,
    cenotaph: art.cenotaph
      ? {
          flaw: art.flaw,
          explanation: FLAW_TEXT[art.flaw!],
          effect: "All runes in the inputs are burned. A mint in a cenotaph still counts against the cap but its runes are burned; an etching in one creates the rune with no supply.",
        }
      : null,
    unknownTags: art.unknownTags,
    indexer: facts?.indexer ?? null,
    notKnowableHere: ["How many times the rune has been minted, and so the current supply.", "Which runes the inputs held, and so what moved or burned.", "Whether another etching took this name first."],
    source: chain.stats().source,
    asOf: iso(ctx.now()),
    basis: "rules" as const,
    notes,
  };
}

/** Up to three sentences, each built only from fields of the same output. */
function runeReading(x: {
  txid: string;
  art: NonNullable<ReturnType<typeof decipher>>;
  spacedName: string | null;
  symbol: string | null;
  cap: string | null;
  maxSupply: string | null;
  premineSharePct: number | null;
  perMint: string | null;
  mintStatus: string | null;
  verdict: string | null;
  fail: string | null;
  risk: RuneRisk | null;
  runeId: string | null;
  block: { confirmed: boolean; height: number | null };
  edictCount: number;
}): string {
  const { art, risk } = x;
  const where = x.block.confirmed ? `in block ${x.block.height}` : "in a transaction not yet in a block";
  if (art.etching) {
    const name = x.spacedName ?? "A rune with a reserved name";
    const id = x.runeId ? ` (rune id ${x.runeId})` : "";
    if (x.verdict === "invalid") return sentences(`${name}${id} was etched ${where}, but the etching is invalid and creates no rune.`, x.fail ? `Failed check, ${x.fail}` : null);
    if (art.cenotaph || x.maxSupply === null) return sentences(`${name}${id} was etched ${where} in a cenotaph, so the rune exists with no supply and cannot be minted.`, `The flaw: ${FLAW_TEXT[art.flaw!]}.`);
    const sym = x.symbol ? ` ${x.symbol}` : "";
    const s1 = `${name}${id} was etched ${where} with a max supply of ${x.maxSupply}${sym}, ${x.premineSharePct ?? 0}% of it premined.`;
    const s2 = x.mintStatus
      ? `Open mint: up to ${x.cap ?? "0"} mints of ${x.perMint ?? "0"} each; status: ${x.mintStatus}.`
      : "There is no open mint.";
    const s3 = risk
      ? risk.flags.filter((f) => f.points > 0).length
        ? `Red-flag score ${risk.score}/100 (${risk.level}): ${risk.flags.filter((f) => f.points > 0).map((f) => f.code).join(", ")}.`
        : `Red-flag score 0/100: no red flags in its terms${risk.flags.length ? ` (notes: ${risk.flags.map((f) => f.code).join(", ")})` : ""}.`
      : null;
    return sentences(s1, s2, s3);
  }
  if (art.mint) return sentences(`Transaction ${x.txid.slice(0, 12)}… ${art.cenotaph ? "is a cenotaph that mints" : "mints"} rune ${idString(art.mint)}${x.edictCount ? ` and carries ${x.edictCount} edict(s)` : ""}.`, art.cenotaph ? `Because of the flaw (${FLAW_TEXT[art.flaw!]}), the minted units and all input runes are burned.` : null);
  if (art.cenotaph) return sentences(`Transaction ${x.txid.slice(0, 12)}… carries a cenotaph: ${FLAW_TEXT[art.flaw!]}.`, "Every rune in its inputs is burned.");
  return sentences(`Transaction ${x.txid.slice(0, 12)}… carries a runestone with ${x.edictCount} edict(s) and no etching or mint.`);
}

export const runeEtching: SkillDef<typeof input> = {
  id: "stele/rune-etching",
  agent: "stele",
  name: "Rune etching decoder",
  summary: "Decodes a transaction's runestone: the rune's name, divisibility, symbol, premine and mint terms, supply facts, edicts and cenotaph flaws, and scores the terms for red flags.",
  description:
    "Downloads the transaction from mempool.space, re-hashes it, and decodes the runestone (OP_RETURN OP_13) by the runes rules ord uses: LEB128 integers, tag/value fields, flags for etching, terms and turbo, delta-encoded edicts, mint and pointer. For an etching it gives the rune id (block:position), the name with its spacers shown as •, divisibility, symbol, premine and terms, and works out max supply (premine + cap × amount), the premine's share, where the premine goes and the mint window, and scores the terms for red flags with fixed thresholds (large premine, tiny cap, short or impossible mint window, terms that mint nothing, cenotaph), plus a plain-English reading. It checks what it can of the etching's validity: the name is long enough for its block, not reserved, and committed in a taproot input confirmed 6+ blocks earlier. Malformed runestones are reported as cenotaphs with the exact flaw. It cannot tell how much has been minted, whether the name was already taken, or which runes the inputs held; those need a runes index.",
  priceUsd: "0.005",
  input,
  example: { txid: "e79134080a83fe3e0e06ed6990c5a9b63b362313341745707a2bff7d788a1375" },
  timeoutMs: 30_000,
  run,
};

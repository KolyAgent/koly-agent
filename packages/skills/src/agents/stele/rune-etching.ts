import { z } from "zod";
import type { SkillContext, SkillDef } from "../../types.ts";
import { bytesToHex, instructions, scriptType, tapscriptOf, type Tx } from "./btc.ts";
import { runeRisk, type RuneRisk } from "./rune-flags.ts";
import { blockFacts, iso, sentences, txidInput } from "./shared.ts";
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

async function run(inp: Input, ctx: SkillContext) {
  const chain = createChain(ctx, { maxRequests: 20 });
  const [{ tx }, status, tip] = await Promise.all([chain.tx(inp.txid), chain.status(inp.txid), chain.tipHeight()]);
  const block = blockFacts(status, tip);
  const art = decipher(tx);
  const notes: string[] = [];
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

  // Rune id = block:index of the etching transaction. Needs the block's transaction list.
  let txIndex: number | null = null;
  if (art.etching && block.confirmed && block.hash) {
    const ids = await chain.blockTxids(block.hash);
    const i = ids.indexOf(inp.txid);
    txIndex = i >= 0 ? i : null;
  }
  const runeId = block.height !== null && txIndex !== null ? `${block.height}:${txIndex}` : null;
  const etchHeight = block.height ?? tip + 1;

  let etching = null;
  let validity = null;
  let supply = null;
  let hiro: { data: Record<string, unknown> | null; note: string | null } = { data: null, note: null };
  let risk: RuneRisk | null = null;
  let premineTo: { edictOutputs: number[]; remainderTo: number | null; note: string } | null = null;
  const opReturnScriptBytes = tx.outputs[art.vout]!.script.length;
  if (art.etching) {
    const e = art.etching;
    const named = e.rune !== null;
    const rune = e.rune ?? (block.height !== null && txIndex !== null ? reservedRune(block.height, txIndex) : null);
    const name = rune === null ? null : runeName(rune);
    const spacers = e.spacers ?? 0n;
    const divisibility = e.divisibility ?? 0;

    const checks: { check: string; result: "pass" | "fail" | "unknown"; detail: string }[] = [];
    if (named) {
      const min = minimumAtHeight(etchHeight);
      const tooShort = e.rune! < min;
      checks.push({
        check: "name unlocked at this height",
        result: tooShort ? "fail" : "pass",
        detail: tooShort
          ? `${name} is below the minimum name ${runeName(min)} at block ${etchHeight}; it unlocks at block ${unlockHeight(e.rune!) ?? "never"}.`
          : `At block ${etchHeight} the shortest names allowed are ${runeName(min).length} letters (from ${runeName(min)}); ${name} qualifies.`,
      });
      const reserved = e.rune! >= RESERVED;
      checks.push({ check: "name not reserved", result: reserved ? "fail" : "pass", detail: reserved ? "Names this long are reserved for etchings that give no name." : "Not in the reserved range." });
      const found = await commitFindings(chain, tx, e.rune!, etchHeight);
      const ok = found.find((f) => f.ok);
      checks.push({
        check: `commitment ${COMMIT_CONFIRMATIONS}+ blocks old`,
        result: ok ? "pass" : "fail",
        detail: ok
          ? `Input ${ok.input} reveals the name's commitment from taproot output ${ok.commitTxid}, confirmed at block ${ok.commitHeight}, ${ok.confirmationsAtReveal} confirmations before the etching.`
          : found.length
            ? `The name's commitment is pushed in input ${found[0]!.input}, but the spent output is ${found[0]!.prevoutType} with ${found[0]!.confirmationsAtReveal ?? "no"} confirmation(s) at the etching; ${COMMIT_CONFIRMATIONS} on a taproot output are needed.`
            : "No input's tapscript pushes the name's commitment, so the etching does not commit to its name.",
      });
      checks.push({ check: "name not already etched", result: "unknown", detail: "Needs a runes index; a name etched before wins and this etching then creates nothing." });
    } else {
      checks.push({ check: "name", result: "pass", detail: "No name was given, so the protocol assigns a reserved name from the block and position; there is nothing to commit to." });
    }
    if (art.cenotaph) checks.push({ check: "not a cenotaph", result: "fail", detail: `Cenotaph: ${FLAW_TEXT[art.flaw!]}. If the name is valid it is still etched, but with no premine and no open mint terms.` });
    if (!block.confirmed) checks.push({ check: "confirmed", result: "unknown", detail: "The transaction is not in a block yet; the checks above use the next block's height." });

    const nameFail = checks.some((c) => c.result === "fail" && c.check !== "not a cenotaph");
    validity = {
      verdict: nameFail ? "invalid" : !block.confirmed ? "pending" : art.cenotaph ? "cenotaph" : "valid",
      meaning: nameFail
        ? "No rune is created by this transaction."
        : !block.confirmed
          ? "Not in a block yet."
          : art.cenotaph
            ? "The rune is created, but with no supply and no mint."
            : "The rune is created with the terms below.",
      caveat: named && !nameFail ? "Unless an earlier etching took the same name, which needs a runes index to rule out." : null,
      checks,
    };

    const spaced = name === null ? null : spacedName(name, spacers);
    if (name !== null && trailingSpacerBits(name, spacers)) notes.push("The spacers field has bits at or past the last letter; ord ignores them when it shows the name.");
    if (!art.cenotaph) {
      const terms = e.terms;
      const max = supplyOf(e)!;
      const premine = e.premine ?? 0n;
      const mintable = terms ? (terms.cap ?? 0n) * (terms.amount ?? 0n) : 0n;
      const window = terms ? mintWindow(terms, block.height) : null;
      const startH = window?.start ?? null;
      const endH = window?.end ?? null;
      let mintStatus: string;
      if (!terms) mintStatus = "no open mint: the whole supply is the premine";
      else if ((terms.cap ?? 0n) === 0n || (terms.amount ?? 0n) === 0n) mintStatus = "terms set, but cap or amount is zero, so nothing can be minted";
      else if (block.height === null && (terms.offsetStart !== null || terms.offsetEnd !== null)) mintStatus = "the window counts from the etching block, which is not known yet";
      else if (startH !== null && BigInt(tip + 1) < startH) mintStatus = `not open yet: opens at block ${startH}`;
      else if (endH !== null && BigInt(tip + 1) >= endH) mintStatus = `closed by height: the last mint block was ${endH - 1n}`;
      else mintStatus = `open by height at block ${tip + 1}${endH !== null ? `, until block ${endH - 1n}` : ", with no end height"}; how many of the ${terms.cap} mints are used needs a runes index`;
      supply = {
        maxSupply: formatAmount(max, divisibility),
        maxSupplyRaw: max.toString(),
        premine: formatAmount(premine, divisibility),
        premineSharePct: pct(premine, max),
        mintableSupply: formatAmount(mintable, divisibility),
        perMint: terms?.amount != null ? formatAmount(terms.amount, divisibility) : null,
        mintWindow: terms ? { firstBlock: startH?.toString() ?? null, lastBlock: endH === null ? null : (endH - 1n).toString(), status: mintStatus } : null,
        formula: "max supply = premine + cap × amount",
      };
      etching = {
        runeId,
        name,
        spacedName: spaced,
        nameGiven: named,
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
      risk = runeRisk({
        validityVerdict: validity.verdict,
        cenotaph: false,
        premineSharePct: supply.premineSharePct,
        hasTerms: !!terms,
        cap: terms?.cap ?? null,
        amount: terms?.amount ?? null,
        windowStart: startH,
        windowEnd: endH,
        etchHeight,
        turbo: e.turbo,
        opReturnScriptBytes,
      });
      if (premine > 0n) {
        // Premined units are unallocated: edicts for this rune (id 0:0) place them first, the rest goes to the pointer or the first non-OP_RETURN output.
        const edictOutputs = [...new Set(art.edicts.filter((ed) => ed.id.block === 0n && ed.id.tx === 0n).map((ed) => ed.output))];
        const firstSpendable = tx.outputs.findIndex((o) => scriptType(o.script) !== "op_return");
        const remainderTo = art.pointer ?? (firstSpendable >= 0 ? firstSpendable : null);
        premineTo = {
          edictOutputs,
          remainderTo,
          note: edictOutputs.length
            ? `Edicts send premined units to output(s) ${edictOutputs.join(", ")}; whatever they leave goes to output ${remainderTo ?? "none (burned)"}.`
            : `The whole premine goes to output ${remainderTo ?? "none (burned)"}${art.pointer !== null ? " (set by the pointer)" : ", the first output that is not OP_RETURN"}.`,
        };
      }
    } else {
      etching = { runeId, name, spacedName: spaced, nameGiven: named, note: "On a cenotaph only the name is kept; the rune gets no supply and cannot be minted." };
      risk = runeRisk({ validityVerdict: validity.verdict, cenotaph: true, premineSharePct: null, hasTerms: false, cap: null, amount: null, windowStart: null, windowEnd: null, etchHeight, turbo: false, opReturnScriptBytes });
    }
    if (runeId) hiro = await hiroRune(ctx, runeId);
    if (hiro.note) notes.push(hiro.note);
  }

  const edicts = art.edicts.map((ed) => ({
    runeId: ed.id.block === 0n && ed.id.tx === 0n ? (runeId ?? "this etching") : idString(ed.id),
    amountRaw: ed.amount.toString(),
    output: ed.output,
    target: ed.output === tx.outputs.length ? "split across all non-OP_RETURN outputs" : scriptType(tx.outputs[ed.output]!.script),
  }));
  const kind = art.cenotaph ? "cenotaph" : "runestone";
  const cenotaph = art.cenotaph
    ? {
        flaw: art.flaw,
        explanation: FLAW_TEXT[art.flaw!],
        effect: "All runes in the inputs are burned. A mint in a cenotaph still counts against the cap but its runes are burned; an etching in one creates the rune with no supply.",
      }
    : null;

  let summary: string;
  if (art.etching && etching) {
    const n = etching.spacedName ?? "(reserved name, needs the block position)";
    summary = `${art.cenotaph ? "Cenotaph etching" : "Etching"} of ${n}${runeId ? ` (rune id ${runeId})` : ""}. ${supply ? `Max supply ${supply.maxSupply}, premine ${supply.premineSharePct ?? 0}%.` : ""} Validity: ${validity!.verdict}.`;
  } else if (art.mint) summary = `${art.cenotaph ? "Cenotaph with a" : "A"} mint of rune ${idString(art.mint)}${edicts.length ? ` and ${edicts.length} edict(s)` : ""}.`;
  else summary = `${art.cenotaph ? `Cenotaph (${FLAW_TEXT[art.flaw!]})` : "Runestone"} with ${edicts.length} edict(s) and no etching.`;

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
    summary,
    reading,
    found: true,
    kind,
    runestoneOutput: art.vout,
    payloadHex: bytesToHex(art.payload).slice(0, 400),
    etching,
    supply,
    validity,
    redFlags: risk,
    premineTo,
    mint: art.mint ? idString(art.mint) : null,
    pointer: art.pointer,
    edicts,
    cenotaph,
    unknownTags: art.unknownTags,
    indexer: hiro.data,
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

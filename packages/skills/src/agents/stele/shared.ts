import { z } from "zod";
import { SkillError, type SkillContext } from "../../types.ts";
import { bytesToHex, checkTaprootScriptPath, scriptType, sha256, tapscriptOf, type Tx } from "./btc.ts";
import { parseInscriptionId } from "./envelope.ts";
import type { Chain, TxStatus } from "./source.ts";

export const iso = (ms: number): string => new Date(ms).toISOString();

/** Joins up to three template sentences into a reading, skipping empty ones. */
export function sentences(...parts: (string | null | undefined | false)[]): string {
  return parts.filter((p): p is string => typeof p === "string" && p.length > 0).slice(0, 3).join(" ");
}

export const txidInput = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{64}$/, "must be a 64-character hex transaction id")
  .transform((v) => v.toLowerCase());

export const inscriptionIdInput = z
  .string()
  .trim()
  .refine((v) => parseInscriptionId(v) !== null, "must be an inscription id: <64 hex txid>i<index>, e.g. 6fb9…2799i0")
  .transform((v) => {
    const p = parseInscriptionId(v)!;
    return `${p.txid}i${p.index}`;
  });

export const hex = (b: Uint8Array) => bytesToHex(b);
export const sha256Hex = (b: Uint8Array) => bytesToHex(sha256(b));

/** A short text preview for text/* content only: control characters removed, length capped. Never rendered. */
export function textPreview(contentType: string | null, body: Uint8Array, max = 280): string | null {
  if (!contentType || !/^text\//i.test(contentType.trim())) return null;
  const s = new TextDecoder("utf-8", { fatal: false }).decode(body.subarray(0, max * 4));
  // eslint-disable-next-line no-control-regex
  const clean = s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "");
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : clean;
}

export interface BlockFacts {
  confirmed: boolean;
  height: number | null;
  hash: string | null;
  time: string | null;
  confirmations: number;
}

export function blockFacts(status: TxStatus, tip: number): BlockFacts {
  if (!status.confirmed || typeof status.block_height !== "number") return { confirmed: false, height: null, hash: null, time: null, confirmations: 0 };
  return {
    confirmed: true,
    height: status.block_height,
    hash: status.block_hash ?? null,
    time: typeof status.block_time === "number" ? iso(status.block_time * 1000) : null,
    confirmations: Math.max(0, tip - status.block_height + 1),
  };
}

export interface CommitCheck {
  input: number;
  spends: string;
  prevoutType: string;
  prevoutValueSats: number;
  /** The input's witness has a script and a control block, as a script-path spend does. */
  scriptPathSpend: boolean;
  controlBlockValid: boolean;
  leafVersion: string | null;
  /** The script and control block tweak to exactly the taproot key of the spent output (BIP 341). */
  scriptCommittedInOutput: boolean;
  commitTx: { txid: string; confirmed: boolean; height: number | null };
  looksRight: boolean;
  summary: string;
}

/**
 * Checks that input `i` of `tx` is a taproot script-path spend of the output it spends: downloads the commit
 * transaction, re-hashes it, and recomputes the output key from the script and control block.
 */
export async function checkCommit(chain: Chain, tx: Tx, i: number): Promise<CommitCheck> {
  const input = tx.inputs[i]!;
  const [{ tx: prev }, status] = await Promise.all([chain.tx(input.prevTxid), chain.status(input.prevTxid)]);
  const out = prev.outputs[input.prevVout];
  if (!out) throw new SkillError("upstream_unavailable", `Commit transaction ${input.prevTxid} has no output ${input.prevVout}.`);
  const type = scriptType(out.script);
  const ts = tapscriptOf(input.witness);
  const tr = ts ? checkTaprootScriptPath(ts.script, ts.controlBlock, out.script) : null;
  const looksRight = type === "v1_p2tr" && !!tr?.controlBlockValid && !!tr.commitsToOutputKey;
  let summary: string;
  if (looksRight) summary = `Input ${i} spends a taproot output by script path, and the envelope's script is committed in that output's key: it was fixed when the commit transaction was made.`;
  else if (type !== "v1_p2tr") summary = `Input ${i} spends a ${type} output, not a taproot one; ord ignores envelopes that are not in a taproot script-path spend.`;
  else if (!tr?.controlBlockValid) summary = `Input ${i} spends a taproot output, but its witness does not end in a valid control block.`;
  else summary = `Input ${i} spends a taproot output, but its script and control block do not tweak to that output's key.`;
  return {
    input: i,
    spends: `${input.prevTxid}:${input.prevVout}`,
    prevoutType: type,
    prevoutValueSats: Number(out.value),
    scriptPathSpend: !!ts,
    controlBlockValid: !!tr?.controlBlockValid,
    leafVersion: tr?.leafVersion == null ? null : `0x${tr.leafVersion.toString(16)}`,
    scriptCommittedInOutput: !!tr?.commitsToOutputKey,
    commitTx: { txid: input.prevTxid, confirmed: status.confirmed, height: status.confirmed ? (status.block_height ?? null) : null },
    looksRight,
    summary,
  };
}

/** The fee, from the spent outputs, when every input's previous transaction was downloaded. */
export async function feeOf(
  chain: Chain,
  tx: Tx,
  maxInputs = 8,
): Promise<{ feeSats: number | null; feeRateSatVb: number | null; vsize: number; inputValues: bigint[] | null }> {
  const vsize = Math.ceil(tx.weight / 4);
  const none = { feeSats: null, feeRateSatVb: null, vsize, inputValues: null };
  if (tx.inputs.length > maxInputs || tx.inputs.some((i) => /^0{64}$/.test(i.prevTxid))) return none;
  const prevs = await Promise.all(tx.inputs.map((inp) => chain.tx(inp.prevTxid)));
  const inputValues: bigint[] = [];
  for (let i = 0; i < tx.inputs.length; i++) {
    const o = prevs[i]!.tx.outputs[tx.inputs[i]!.prevVout];
    if (!o) return none;
    inputValues.push(o.value);
  }
  const inSum = inputValues.reduce((s, v) => s + v, 0n);
  const outSum = tx.outputs.reduce((s, o) => s + o.value, 0n);
  const fee = Number(inSum - outSum);
  return { feeSats: fee, feeRateSatVb: Math.round((fee / vsize) * 100) / 100, vsize, inputValues };
}

/** Optional: Hiro's ordinals indexer, only when a key is configured. Never required; failures become a note. */
export async function hiroInscription(ctx: SkillContext, id: string): Promise<{ data: Record<string, unknown> | null; note: string | null }> {
  const key = ctx.keys.hiroApiKey;
  if (!key) return { data: null, note: null };
  try {
    const r = await ctx.net.json<Record<string, unknown>>(`https://api.hiro.so/ordinals/v1/inscriptions/${id}`, { headers: { "x-api-key": key }, timeoutMs: 8_000 });
    const pick = (k: string, t: "number" | "string") => (typeof r[k] === t ? r[k] : null);
    return {
      data: {
        source: "Hiro ordinals API (an indexer; not checked by Stele)",
        number: pick("number", "number"),
        currentAddress: pick("address", "string"),
        currentLocation: pick("location", "string"),
        satOrdinal: pick("sat_ordinal", "string"),
        satRarity: pick("sat_rarity", "string"),
        genesisAddress: pick("genesis_address", "string"),
        curseType: pick("curse_type", "string"),
      },
      note: null,
    };
  } catch {
    return { data: null, note: "Hiro's indexer was asked for the inscription number and current owner but did not answer; those are left out." };
  }
}

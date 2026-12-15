// BRC-20, read from an inscription's body by the indexing rules the BRC-20 indexers publish (Layer 1 Foundation
// "BRC-20 indexing" and "documentation" pages, Best in Slot's OPI). Only the rules that can be checked from the one
// inscription are applied; anything that needs the token's history (was the ticker already deployed, is the mint
// within the deploy's limit, does the sender hold the balance) is listed as needing an index.

export const BRC20_SELF_MINT_HEIGHT = 837_090; // 5-byte tickers and self_mint
export const BRC20_PROG_HEIGHT = 912_690; // BRC2.0 (programmable module); 6-byte tickers live in that namespace
export const UINT64_MAX = (1n << 64n) - 1n;

export interface Brc20 {
  op: string;
  tick: string;
  /** UTF-8 byte length of the ticker; that, not the character count, is what the rules measure. */
  tickBytes: number;
  /** The ticker as indexers key it: lowercased. */
  tickKey: string;
  max: string | null;
  lim: string | null;
  dec: string | null;
  amt: string | null;
  selfMint: boolean;
  /** "valid" when every single-inscription rule passes; "invalid" when one fails. History still decides the effect. */
  verdict: "valid" | "invalid";
  problems: string[];
  /** What the verdict cannot say without a BRC-20 index. */
  needsIndex: string[];
  /** For a deploy: max as a share of uint64 max, and how many mints the max needs at lim per mint. */
  mintsToFill: string | null;
}

/** True when the body looks like a BRC-20 operation at all: JSON with "p": "brc-20" (any case, any type). */
export function looksBrc20(text: string): boolean {
  return /"p"\s*:\s*"brc-20"/i.test(text);
}

const NUM = /^(?:\d+|\d+\.\d+)$/;

/** A decimal string as an integer count of 10^-18 units, or null if it is not a valid BRC-20 number. */
function units(s: string): bigint | null {
  if (!NUM.test(s)) return null;
  const [i, f = ""] = s.split(".");
  if (f.length > 18) return null;
  return BigInt(i!) * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18));
}

const decimals = (s: string) => (s.includes(".") ? s.split(".")[1]!.length : 0);

/**
 * Decodes and checks a BRC-20 operation. Returns null if the body is not a BRC-20 JSON object at all (no "p": "brc-20").
 * `cursed` is true when the envelope has any of ord's curse reasons: BRC-20 indexers do not recognize such inscriptions,
 * before or after the jubilee.
 */
export function decodeBrc20(contentType: string | null, body: Uint8Array, opts: { height: number | null; cursed: boolean; encoded: boolean; delegated: boolean }): Brc20 | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return null;
  }
  if (!looksBrc20(text)) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ""));
  } catch {
    return {
      op: "?",
      tick: "",
      tickBytes: 0,
      tickKey: "",
      max: null,
      lim: null,
      dec: null,
      amt: null,
      selfMint: false,
      verdict: "invalid",
      problems: ["The body mentions brc-20 but is not valid JSON (indexers accept strict JSON only; a trailing comma is enough to fail)."],
      needsIndex: [],
      mintsToFill: null,
    };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const d = doc as Record<string, unknown>;
  if (d.p !== "brc-20") return null;

  const problems: string[] = [];
  const needsIndex: string[] = [];
  const str = (k: string): string | null => (typeof d[k] === "string" ? (d[k] as string) : null);
  const ct = (contentType ?? "").split(";")[0]!;
  if (ct !== "text/plain" && ct !== "application/json") problems.push(`The content type is "${(contentType ?? "none").slice(0, 60)}"; indexers accept only text/plain or application/json.`);
  if (opts.cursed) problems.push("The envelope has one of ord's curse reasons; BRC-20 indexers do not recognize such inscriptions, even when the jubilee made them positive-numbered.");
  if (opts.encoded) problems.push("The body has a content encoding; BRC-20 indexers ignore the encoding feature, so they do not read it as this JSON.");
  if (opts.delegated) problems.push("The inscription has a delegate; BRC-20 indexers ignore delegation.");

  const op = typeof d.op === "string" ? d.op : "";
  if (!["deploy", "mint", "transfer"].includes(op)) problems.push(`"op" is ${JSON.stringify(d.op ?? null).slice(0, 40)}; it must be deploy, mint or transfer, in lower case.`);
  const tick = typeof d.tick === "string" ? d.tick : "";
  const tickBytes = new TextEncoder().encode(tick).length;
  if (typeof d.tick !== "string") problems.push('"tick" is missing or not a string.');
  const selfMint = d.self_mint === "true";
  const h = opts.height;
  if (tickBytes === 5) {
    if (h !== null && h < BRC20_SELF_MINT_HEIGHT) problems.push(`A 5-byte ticker is valid only from block ${BRC20_SELF_MINT_HEIGHT}.`);
    if (op === "deploy" && !selfMint) problems.push('A 5-byte ticker can only be deployed with "self_mint": "true".');
  } else if (tickBytes === 6) {
    needsIndex.push(`A 6-byte ticker belongs to the BRC2.0 programmable namespace (from about block ${BRC20_PROG_HEIGHT}); its rules are not checked here.`);
  } else if (tickBytes !== 4) {
    problems.push(`The ticker is ${tickBytes} UTF-8 bytes; it must be 4 (or 5 with self_mint).`);
  }
  if (op === "deploy" && selfMint && tickBytes === 4) problems.push("self_mint is not available to 4-byte tickers.");

  const numField = (k: string, required: boolean): string | null => {
    if (!(k in d)) {
      if (required) problems.push(`"${k}" is required for ${op}.`);
      return null;
    }
    const v = str(k);
    if (v === null) {
      problems.push(`"${k}" must be a JSON string, not ${typeof d[k]}.`);
      return null;
    }
    const u = units(v);
    if (u === null) problems.push(`"${k}" is "${v.slice(0, 40)}": digits with at most one decimal point and no sign, spaces or leading/trailing dot.`);
    else if (u === 0n && !(k === "max" && selfMint)) problems.push(`"${k}" is zero.`);
    else if (u > UINT64_MAX * 10n ** 18n) problems.push(`"${k}" is above uint64 max.`);
    return v;
  };

  let max: string | null = null;
  let lim: string | null = null;
  let dec: string | null = null;
  let amt: string | null = null;
  let mintsToFill: string | null = null;
  if (op === "deploy") {
    max = numField("max", true);
    lim = numField("lim", false);
    if ("dec" in d) {
      dec = str("dec");
      if (dec === null || !/^\d+$/.test(dec)) problems.push('"dec" must be a string of digits.');
      else if (Number(dec) > 18) problems.push(`"dec" is ${dec}; at most 18.`);
    }
    const places = dec !== null && /^\d+$/.test(dec) ? Number(dec) : 18;
    for (const [k, v] of [["max", max], ["lim", lim]] as const) if (v && decimals(v) > places) problems.push(`"${k}" has ${decimals(v)} decimal places; the ticker allows ${places}.`);
    const mu = max ? units(max) : null;
    const lu = lim ? units(lim) : mu;
    if (mu && lu && lu > mu) problems.push(`"lim" (${lim}) is above "max" (${max}).`);
    if (mu && lu && lu > 0n) mintsToFill = ((mu + lu - 1n) / lu).toString();
    needsIndex.push("Whether this ticker was already deployed: only the first valid deploy of a ticker (case-insensitive) counts.");
  } else if (op === "mint" || op === "transfer") {
    amt = numField("amt", true);
    needsIndex.push(op === "mint" ? "Whether the ticker is deployed, the mint is within its per-mint limit and decimals, and supply is left." : "Whether the sender holds the balance; a transfer inscription is spent by its first move.");
    if (op === "mint" && tickBytes === 5) needsIndex.push("For a self_mint ticker, the mint is valid only if the deploy inscription is its parent.");
  }
  for (const k of Object.keys(d)) if (k !== k.toLowerCase() && ["P", "OP", "TICK", "MAX", "LIM", "DEC", "AMT"].includes(k.toUpperCase())) problems.push(`The field "${k}" must be lower case.`);

  return {
    op: op || "?",
    tick,
    tickBytes,
    tickKey: tick.toLowerCase(),
    max,
    lim,
    dec,
    amt,
    selfMint,
    verdict: problems.length ? "invalid" : "valid",
    problems,
    needsIndex,
    mintsToFill,
  };
}

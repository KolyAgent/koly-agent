// Red flags in a rune etching's terms, scored with fixed thresholds. The thresholds and their sources are in
// docs/research/stele-rules.md. A flag is a fact about the terms that analysts treat as a risk to buyers or minters,
// not a verdict on the project: a 100% premine, for example, is how airdropped runes are made.

export const PREMINE_HIGH_PCT = 50;
export const PREMINE_MEDIUM_PCT = 20;
export const PREMINE_LOW_PCT = 10;
export const CAP_TINY = 100;
export const CAP_SMALL = 1_000;
/** About how many mint transactions fit in one block: ~1,000,000 vB of space over ~230 vB per mint. */
export const MINTS_PER_BLOCK = 4_000;
export const WINDOW_HOUR = 6;
export const WINDOW_DAY = 144;
/** ord's MAX_STANDARD_OP_RETURN_SIZE: bigger OP_RETURN scripts did not relay before Bitcoin Core 30. */
export const OP_RETURN_STANDARD_BYTES = 83;

export type Severity = "critical" | "high" | "medium" | "low" | "info";

export interface RedFlag {
  code: string;
  severity: Severity;
  points: number;
  detail: string;
}

export interface RuneRisk {
  score: number;
  level: "none" | "low" | "medium" | "high" | "invalid";
  flags: RedFlag[];
  thresholds: string;
}

export interface RuneRiskInput {
  validityVerdict: string | null;
  cenotaph: boolean;
  premineSharePct: number | null;
  hasTerms: boolean;
  cap: bigint | null;
  amount: bigint | null;
  windowStart: bigint | null;
  windowEnd: bigint | null;
  /** Height of the etching block, or the next block if unconfirmed. */
  etchHeight: number;
  turbo: boolean;
  opReturnScriptBytes: number;
}

const fmt = (n: bigint | number) => n.toLocaleString("en-US");

export function runeRisk(r: RuneRiskInput): RuneRisk {
  const flags: RedFlag[] = [];
  const add = (code: string, severity: Severity, points: number, detail: string) => flags.push({ code, severity, points, detail });

  if (r.validityVerdict === "invalid") add("no-rune", "critical", 100, "The etching does not create a rune (see the validity checks).");
  if (r.cenotaph) add("cenotaph", "critical", 100, "The runestone is a cenotaph: the rune, if created, has no supply and cannot be minted.");

  const p = r.premineSharePct;
  if (!r.cenotaph && p !== null) {
    if (p >= PREMINE_HIGH_PCT) add("large-premine", "high", 40, `${p}% of the max supply is premined to the etcher${p === 100 ? ": there is no open mint, so every unit starts with the etcher" : ""}.`);
    else if (p >= PREMINE_MEDIUM_PCT) add("premine", "medium", 20, `${p}% of the max supply is premined to the etcher (at or above ${PREMINE_MEDIUM_PCT}%).`);
    else if (p >= PREMINE_LOW_PCT) add("premine", "low", 10, `${p}% of the max supply is premined (at or above ${PREMINE_LOW_PCT}%; community launches usually keep it under 5–10%).`);
  }

  if (!r.cenotaph && r.hasTerms) {
    const cap = r.cap ?? 0n;
    const amount = r.amount ?? 0n;
    if (cap === 0n || amount === 0n) add("nothing-mintable", "high", 25, `Mint terms are set, but ${cap === 0n ? "the cap" : "the amount per mint"} is zero, so nothing can be minted.`);
    else if (cap < BigInt(CAP_TINY)) add("tiny-cap", "high", 20, `Only ${fmt(cap)} mints are allowed: a handful of transactions take the whole open mint.`);
    else if (cap < BigInt(CAP_SMALL)) add("small-cap", "medium", 10, `Only ${fmt(cap)} mints are allowed (under ${fmt(CAP_SMALL)}).`);
    else if (cap <= BigInt(MINTS_PER_BLOCK)) add("one-block-cap", "low", 5, `All ${fmt(cap)} mints fit in about one block (~${fmt(MINTS_PER_BLOCK)} mint transactions per block).`);

    const start = r.windowStart ?? BigInt(r.etchHeight);
    const end = r.windowEnd;
    if (end !== null) {
      if (end <= start || end <= BigInt(r.etchHeight)) add("closed-window", "high", 25, `The mint window ends at block ${end} before it opens (block ${start}), so nothing can be minted.`);
      else {
        const len = end - start;
        if (len < BigInt(WINDOW_HOUR)) add("short-window", "high", 20, `The mint is open for only ${len} block(s), about ${Number(len) * 10} minutes.`);
        else if (len < BigInt(WINDOW_DAY)) add("short-window", "medium", 10, `The mint is open for only ${len} blocks, under a day.`);
      }
    }
  }
  if (r.turbo) add("turbo", "info", 0, "The etching sets turbo: it opts into future protocol changes, which the spec warns may be costly to validate or degenerate.");
  if (r.opReturnScriptBytes > OP_RETURN_STANDARD_BYTES) add("large-op-return", "info", 0, `The runestone's OP_RETURN script is ${r.opReturnScriptBytes} bytes; Bitcoin Core before version 30 did not relay OP_RETURN scripts over ${OP_RETURN_STANDARD_BYTES} bytes.`);

  const score = Math.min(100, flags.reduce((s, f) => s + f.points, 0));
  const level = flags.some((f) => f.severity === "critical") ? "invalid" : score >= 40 ? "high" : score >= 15 ? "medium" : score > 0 ? "low" : "none";
  return {
    score,
    level,
    flags,
    thresholds: `premine ≥${PREMINE_LOW_PCT}/${PREMINE_MEDIUM_PCT}/${PREMINE_HIGH_PCT}% = 10/20/40 points; cap <${CAP_TINY} = 20, <${fmt(CAP_SMALL)} = 10, ≤${fmt(MINTS_PER_BLOCK)} = 5; window <${WINDOW_HOUR} blocks = 20, <${WINDOW_DAY} = 10; terms that mint nothing = 25. Level: ≥40 high, ≥15 medium, >0 low.`,
  };
}

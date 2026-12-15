import { EMOJI, ENGLISH_MARKERS, FOREIGN_MARKERS, INTENSIFIERS, NEGATORS, NOT_SHOUTING, PHRASES, SARCASM_PATTERNS, WORDS } from "./lexicon.ts";

// Market tone of short texts, by rules only. A lexicon pass with negation, intensifiers, contrast ("but"), emphasis
// (caps, "!") and emoji gives every text a score from -1 (bearish) to 1 (bullish), a confidence and flags that say
// where the rules are weak (no signal words, mixed signals, sarcasm markers, not English).

export type Label = "bearish" | "neutral" | "bullish";

export type Flag = "no_signal_words" | "mixed_signals" | "negation" | "sarcasm_markers" | "non_english" | "very_short";

export interface RuleScore {
  score: number;
  label: Label;
  confidence: number;
  flags: Flag[];
  /** The words, phrases and emoji that moved the score, with their final weight. */
  signals: string[];
  /** True when the rules alone should not be trusted for this text. */
  weak: boolean;
}

const BULL = 0.15;
export const labelOf = (score: number): Label => (score >= BULL ? "bullish" : score <= -BULL ? "bearish" : "neutral");

const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

interface Token {
  raw: string;
  low: string;
  /** Punctuation that ends a clause: negation and intensifiers do not reach across it. */
  stop: boolean;
}

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  for (const m of text.replace(/[’‘]/g, "'").matchAll(/\$?[\p{L}\p{N}][\p{L}\p{N}']*|[.,;:!?]+/gu)) {
    const raw = m[0];
    const stop = /^[.,;:!?]+$/.test(raw);
    out.push({ raw, low: raw.toLowerCase().replace(/^\$/, ""), stop });
  }
  return out;
}

const PHRASE_TOKENS: { tokens: string[]; valence: number; text: string }[] = PHRASES.map(([p, v]) => ({ tokens: tokenize(p.replace(/-/g, " ")).map((t) => t.low), valence: v, text: p })).sort(
  (a, b) => b.tokens.length - a.tokens.length,
);

const CONTRAST = new Set(["but", "however", "yet", "although", "though"]);

function looksNonEnglish(text: string, tokens: Token[]): boolean {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  if (letters === 0) return false;
  const foreign = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Devanagari}\p{Script=Greek}]/gu)?.length ?? 0;
  if (foreign / letters > 0.3) return true;
  // Latin-script languages: compare common function words of English with those of other languages.
  const words = tokens.filter((t) => !t.stop && /\p{L}/u.test(t.low));
  if (words.length < 4) return false;
  const en = words.filter((t) => ENGLISH_MARKERS.has(t.low)).length;
  const other = words.filter((t) => FOREIGN_MARKERS.has(t.low)).length;
  return other >= 2 && other > en * 1.5;
}

/** Scores one text with the rules only. Pure and fast; used by every Pheme skill that needs a mood. */
export function scoreText(text: string): RuleScore {
  const tokens = tokenize(text);
  const flags = new Set<Flag>();
  const signals: string[] = [];
  const letters = text.match(/\p{L}/gu) ?? [];
  const upper = text.match(/\p{Lu}/gu) ?? [];
  const allCaps = letters.length >= 8 && upper.length / letters.length > 0.85;

  const lastContrast = tokens.reduce((acc, t, i) => (CONTRAST.has(t.low) ? i : acc), -1);
  let pos = 0;
  let neg = 0;
  let hits = 0;
  let sum = 0;

  const add = (i: number, span: number, base: number, label: string) => {
    let v = base;
    // Negation within three words before, not across punctuation.
    let negated = false;
    for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
      const t = tokens[j]!;
      if (t.stop) break;
      if (NEGATORS.has(t.low) || t.low.endsWith("n't")) {
        negated = true;
        break;
      }
    }
    // Intensifiers and diminishers within two words before.
    for (let j = i - 1; j >= Math.max(0, i - 2); j--) {
      const t = tokens[j]!;
      if (t.stop) break;
      const f = INTENSIFIERS[t.low];
      if (f !== undefined) v *= f;
    }
    const raw = tokens.slice(i, i + span).map((t) => t.raw).join(" ");
    if (!allCaps && raw.length >= 3 && raw === raw.toUpperCase() && /\p{Lu}/u.test(raw) && !NOT_SHOUTING.has(raw.replace(/^\$/, ""))) v *= 1.3;
    if (lastContrast >= 0) v *= i > lastContrast ? 1.4 : 0.6;
    if (negated) {
      v *= -0.6;
      flags.add("negation");
    }
    hits++;
    if (v > 0) pos += v;
    else neg += -v;
    sum += v;
    signals.push(`${negated ? "not " : ""}${label} (${v > 0 ? "+" : ""}${round(v, 1)})`);
  };

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.stop) continue;
    const phrase = PHRASE_TOKENS.find((p) => p.tokens.every((w, k) => tokens[i + k]?.low === w));
    if (phrase) {
      add(i, phrase.tokens.length, phrase.valence, phrase.text);
      i += phrase.tokens.length - 1;
      continue;
    }
    const v = WORDS[tokens[i]!.low];
    if (v !== undefined && v !== 0) add(i, 1, v, tokens[i]!.low);
  }

  for (const [e, v] of Object.entries(EMOJI)) {
    let count = 0;
    let from = 0;
    for (;;) {
      const at = text.indexOf(e, from);
      if (at < 0) break;
      count++;
      from = at + e.length;
    }
    if (count === 0) continue;
    const w = v * Math.min(1 + 0.3 * (count - 1), 1.6); // repeated emoji add emphasis, not linear weight
    hits++;
    if (w > 0) pos += w;
    else neg += -w;
    sum += w;
    signals.push(`${e} (${w > 0 ? "+" : ""}${round(w, 1)})`);
  }

  if (sum !== 0) {
    const bangs = Math.min((text.match(/!/g) ?? []).length, 4);
    sum *= 1 + 0.06 * bangs;
    if (allCaps) sum *= 1.15;
  }

  const score = sum / Math.sqrt(sum * sum + 15);
  const agreement = pos + neg === 0 ? 1 : Math.abs(pos - neg) / (pos + neg);
  let confidence: number;
  if (hits === 0) {
    confidence = 0.35;
    flags.add("no_signal_words");
  } else {
    confidence = (0.4 + 0.12 * Math.min(hits, 5)) * (0.45 + 0.55 * agreement);
    if (agreement < 0.5) flags.add("mixed_signals");
  }
  if (flags.has("negation")) confidence *= 0.85;
  if (SARCASM_PATTERNS.some((re) => re.test(text))) {
    flags.add("sarcasm_markers");
    confidence *= 0.6;
  }
  if (looksNonEnglish(text, tokens)) {
    flags.add("non_english");
    confidence *= 0.5;
  }
  const wordCount = tokens.filter((t) => !t.stop).length;
  if (wordCount < 3) {
    flags.add("very_short");
    confidence *= 0.85;
  }
  confidence = clamp(confidence, 0.05, 0.95);
  const weak = confidence < 0.5 || flags.has("sarcasm_markers") || flags.has("non_english");
  return { score: round(score, 3), label: labelOf(score), confidence: round(confidence, 2), flags: [...flags], signals: signals.slice(0, 8), weak };
}

export interface MoodSummary {
  score: number;
  label: Label;
  counts: Record<Label, number>;
}

/** Weighted mean of scores. Weights default to each text's confidence. */
export function aggregate(items: { score: number; label: Label; confidence: number }[], weights?: number[]): MoodSummary {
  const counts: Record<Label, number> = { bearish: 0, neutral: 0, bullish: 0 };
  let num = 0;
  let den = 0;
  items.forEach((it, i) => {
    counts[it.label]++;
    const w = Math.max(0.05, it.confidence) * (weights?.[i] ?? 1);
    num += it.score * w;
    den += w;
  });
  const score = den === 0 ? 0 : num / den;
  return { score: round(score, 3), label: labelOf(score), counts };
}


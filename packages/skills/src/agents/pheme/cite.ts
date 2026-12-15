// Checks on model-written text. The model only rewords material Pheme collected, and each sentence it writes must
// say which items it rests on. A sentence is kept only when (1) it cites at least one item that exists and belongs to
// the subject, and (2) every number in it can be found in the material it cites (after rounding to the precision
// the sentence uses). Everything else is dropped and counted, never repaired.

const NUMBER = /\d[\d,]*(?:\.\d+)?/g;

interface Num {
  value: number;
  decimals: number;
}

function numbersOf(text: string): Num[] {
  const out: Num[] = [];
  for (const m of text.matchAll(NUMBER)) {
    const raw = m[0].replace(/,/g, "");
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    const dot = raw.indexOf(".");
    out.push({ value, decimals: dot < 0 ? 0 : raw.length - dot - 1 });
  }
  return out;
}

const roundTo = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

/** Numbers in `sentence` that the material does not support. Small whole numbers (0-12) are ignored: they are
 *  usually counts or words like "two", and checking them would reject harmless sentences. */
export function unsupportedNumbers(sentence: string, material: string): number[] {
  const have = numbersOf(material);
  const bad: number[] = [];
  for (const n of numbersOf(sentence)) {
    if (n.decimals === 0 && n.value <= 12) continue;
    // Rounded or cut to the sentence's precision: 62.658 supports "62.66", "62.7", "62.65" and "63".
    if (!have.some((m) => roundTo(m.value, n.decimals) === n.value || Math.trunc(m.value * 10 ** n.decimals) / 10 ** n.decimals === n.value)) bad.push(n.value);
  }
  return bad;
}

/** The cited indices that exist in `allowed`, without repeats, and how many did not. */
export function checkCites(list: readonly number[], allowed: ReadonlySet<number>): { kept: number[]; dropped: number } {
  const kept: number[] = [];
  let dropped = 0;
  for (const i of list) {
    if (Number.isInteger(i) && allowed.has(i)) {
      if (!kept.includes(i)) kept.push(i);
    } else dropped++;
  }
  return { kept, dropped };
}

export interface CitedSentence {
  text: string;
  cites: { news: number[]; posts: number[]; market: boolean };
}

export interface CheckResult {
  kept: CitedSentence[];
  /** Sentences removed: no valid citation, or a number that the cited material does not contain. */
  droppedSentences: number;
  /** Citations removed because they pointed to no item (or to an item about another coin). */
  droppedCites: number;
}

/**
 * Applies the rules above to model sentences. `newsText` / `postText` give the material of each citable index;
 * `marketText`, when given, is the market block a sentence may cite with market: true. `contextText` is material
 * whose numbers a sentence may repeat without it counting as a citation (the move being explained, for instance).
 */
export function checkSentences(
  sentences: readonly { text: string; news: readonly number[]; posts: readonly number[]; market?: boolean }[],
  newsText: ReadonlyMap<number, string>,
  postText: ReadonlyMap<number, string>,
  marketText: string | null = null,
  contextText = "",
): CheckResult {
  const out: CheckResult = { kept: [], droppedSentences: 0, droppedCites: 0 };
  const newsIds = new Set(newsText.keys());
  const postIds = new Set(postText.keys());
  for (const s of sentences) {
    const text = s.text.trim().replace(/\s+/g, " ");
    const news = checkCites(s.news, newsIds);
    const posts = checkCites(s.posts, postIds);
    out.droppedCites += news.dropped + posts.dropped;
    const market = Boolean(s.market) && marketText !== null;
    if (!text || (news.kept.length + posts.kept.length === 0 && !market)) {
      out.droppedSentences++;
      continue;
    }
    const cited = [...news.kept.map((i) => newsText.get(i)!), ...posts.kept.map((i) => postText.get(i)!), ...(market ? [marketText!] : []), contextText].join("\n");
    if (unsupportedNumbers(text, cited).length > 0) {
      out.droppedSentences++;
      continue;
    }
    out.kept.push({ text, cites: { news: news.kept, posts: posts.kept, market } });
  }
  return out;
}

export function wordCount(s: string): number {
  return s.trim() === "" ? 0 : s.trim().split(/\s+/).length;
}

/** Keeps whole sentences while the running total stays within `maxWords`. */
export function capSentences<T extends { text: string }>(sentences: readonly T[], maxWords: number): T[] {
  const out: T[] = [];
  let words = 0;
  for (const s of sentences) {
    const w = wordCount(s.text);
    if (words + w > maxWords) break;
    out.push(s);
    words += w;
  }
  return out;
}

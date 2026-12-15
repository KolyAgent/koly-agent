import { SkillError, type SkillContext } from "../../types.ts";
import type { CoinMatcher } from "./coins.ts";
import { looksLikeFeed, NEWS_FEEDS, parseFeed, type FeedEntry, type FeedSource } from "./feeds.ts";
import { truncate } from "./text.ts";

// Headlines from the newsrooms' public RSS/Atom feeds. Feeds are read once per run (and reused for two minutes),
// then matched against as many coins as the skill needs. Matching looks at the headline, the feed's summary and its
// tags, whole words only (see coins.ts); article bodies are not used, since nearly every crypto story names Bitcoin.

export interface SourceStatus {
  name: string;
  ok: boolean;
  detail?: string;
}

export const errText = (e: unknown) => truncate(String((e as Error)?.message ?? e), 120);

export interface Headline {
  title: string;
  url: string;
  source: string;
  publishedAt: string;
  snippet: string;
  matchedIn: "title" | "summary";
}

export interface LoadedFeeds {
  feeds: { source: FeedSource; entries: FeedEntry[] }[];
  sources: SourceStatus[];
}

const FEED_ACCEPT = "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5";
const CACHE_MS = 120_000;
// Keyed on ctx.chains, which the runtime shares across runs (ctx.net is wrapped anew for every run).
const feedCache = new WeakMap<object, Map<string, { at: number; entries: FeedEntry[] }>>();

async function loadFeed(feed: FeedSource, ctx: SkillContext): Promise<FeedEntry[]> {
  let cache = feedCache.get(ctx.chains);
  if (!cache) {
    cache = new Map();
    feedCache.set(ctx.chains, cache);
  }
  const hit = cache.get(feed.url);
  if (hit && ctx.now() - hit.at < CACHE_MS) return hit.entries;
  const res = await ctx.net.fetchText(feed.url, { accept: FEED_ACCEPT, timeoutMs: 10_000, maxBytes: 3_000_000 });
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  if (!looksLikeFeed(res.body)) throw new Error("the answer is not an RSS or Atom feed");
  const entries = parseFeed(res.body);
  if (entries.length === 0) throw new Error("the feed has no items");
  cache.set(feed.url, { at: ctx.now(), entries });
  return entries;
}

/** Reads every feed in parallel. Never throws: a feed that fails is reported in `sources`. */
export async function loadFeeds(ctx: SkillContext, feeds: FeedSource[] = NEWS_FEEDS): Promise<LoadedFeeds> {
  const settled = await Promise.allSettled(feeds.map((f) => loadFeed(f, ctx)));
  if (ctx.signal.aborted) throw new SkillError("timeout", "The request was cancelled.");
  const out: LoadedFeeds = { feeds: [], sources: [] };
  settled.forEach((r, i) => {
    const source = feeds[i]!;
    if (r.status === "fulfilled") {
      out.feeds.push({ source, entries: r.value });
      out.sources.push({ name: source.name, ok: true, detail: `${r.value.length} items in the feed` });
    } else out.sources.push({ name: source.name, ok: false, detail: errText(r.reason) });
  });
  return out;
}

/** Drops tracking parameters (utm_*, ref) that feeds append to links. */
export function cleanLink(u: string): string {
  try {
    const x = new URL(u);
    for (const k of [...x.searchParams.keys()]) if (/^(utm_|ref$|ref_|mc_|fbclid$|gclid$)/i.test(k)) x.searchParams.delete(k);
    return x.toString();
  } catch {
    return u;
  }
}

/** The string without trailing slashes. A loop rather than /\/+$/, which backtracks on long runs of slashes. */
function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}

function normUrl(u: string): string {
  try {
    const x = new URL(u);
    return `${x.hostname.replace(/^www\./, "").toLowerCase()}${trimTrailingSlashes(x.pathname)}`;
  } catch {
    return u.toLowerCase();
  }
}

const normTitle = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Headlines naming the coin in the last `sinceHours`, newest first, without duplicate links or titles. */
export function matchHeadlines(loaded: LoadedFeeds, matcher: Pick<CoinMatcher, "test">, opts: { sinceHours: number; limit: number; nowMs: number }): { items: Headline[]; total: number } {
  const cutoff = opts.nowMs - opts.sinceHours * 3_600_000;
  const future = opts.nowMs + 3_600_000; // tolerate clock skew, drop obviously wrong dates
  const found: (Headline & { ms: number })[] = [];
  for (const { source, entries } of loaded.feeds) {
    for (const e of entries) {
      if (e.publishedMs === null || e.publishedMs < cutoff || e.publishedMs > future) continue;
      const matchedIn = matcher.test(e.title) ? "title" : matcher.test(`${e.summary}\n${e.categories.join("\n")}`) ? "summary" : null;
      if (!matchedIn) continue;
      found.push({ title: e.title, url: cleanLink(e.url), source: source.name, publishedAt: new Date(e.publishedMs).toISOString(), snippet: truncate(e.summary, 240), matchedIn, ms: e.publishedMs });
    }
  }
  found.sort((a, b) => b.ms - a.ms);
  const seenUrl = new Set<string>();
  const seenTitle = new Set<string>();
  const unique: Headline[] = [];
  for (const h of found) {
    const u = normUrl(h.url);
    const t = normTitle(h.title);
    if (seenUrl.has(u) || seenTitle.has(t)) continue;
    seenUrl.add(u);
    seenTitle.add(t);
    const { ms: _ms, ...rest } = h;
    unique.push(rest);
  }
  return { items: unique.slice(0, opts.limit), total: unique.length };
}

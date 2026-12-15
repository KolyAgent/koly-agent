import type { Chains } from "../src/chains.ts";
import { NetError, type FetchResult, type Net } from "../src/net.ts";
import type { SkillContext } from "../src/types.ts";
import { NEWS_FEEDS } from "../src/agents/pheme/feeds.ts";

// Test doubles for Pheme: a Net that answers from a routing table, Chains whose hlInfo answers by request type,
// and builders for Hyperliquid, RSS and Bluesky payloads.

export type TextRoute = Partial<FetchResult> | Error;
export type JsonRoute = unknown | Error | ((init: { method?: string; body?: unknown; headers?: Record<string, string> } | undefined, url: string) => unknown);

export interface FakeNet extends Net {
  textCalls: string[];
  jsonCalls: { url: string; body?: unknown; headers?: Record<string, string> }[];
}

export function fakeNet(text: Record<string, TextRoute> = {}, json: Record<string, JsonRoute> = {}): FakeNet {
  const textCalls: string[] = [];
  const jsonCalls: FakeNet["jsonCalls"] = [];
  const pick = <T>(table: Record<string, T>, url: string): T | undefined => {
    if (url in table) return table[url];
    const prefix = Object.keys(table).find((k) => k.endsWith("*") && url.startsWith(k.slice(0, -1)));
    return prefix === undefined ? undefined : table[prefix];
  };
  return {
    textCalls,
    jsonCalls,
    async fetchText(url) {
      textCalls.push(url);
      const r = pick(text, url);
      if (r === undefined) throw new NetError("unreachable", `no route for ${url}`);
      if (r instanceof Error) throw r;
      return { url, status: 200, contentType: "application/rss+xml", body: "", truncated: false, ...r };
    },
    async json<T>(url: string, init?: { method?: "GET" | "POST"; body?: unknown; headers?: Record<string, string> }) {
      jsonCalls.push({ url, body: init?.body, headers: init?.headers });
      const r = pick(json, url);
      if (r === undefined) throw new NetError("bad_status", `no route for ${url}`);
      if (r instanceof Error) throw r;
      return (typeof r === "function" ? (r as (i: unknown, u: string) => unknown)(init, url) : r) as T;
    },
  };
}

export type HlRoute = unknown | Error | ((body: Record<string, unknown>) => unknown);

export interface FakeChains extends Chains {
  hlCalls: Record<string, unknown>[];
}

/** hlInfo answers from `routes[body.type]`. */
export function fakeChains(routes: Record<string, HlRoute>): FakeChains {
  const hlCalls: Record<string, unknown>[] = [];
  return {
    hlCalls,
    evm: () => {
      throw new Error("no EVM in Pheme tests");
    },
    async hlInfo<T>(body: Record<string, unknown>): Promise<T> {
      hlCalls.push(body);
      const r = routes[String(body.type)];
      if (r === undefined) throw new NetError("bad_status", `no hl route for ${String(body.type)}`);
      if (r instanceof Error) throw r;
      return (typeof r === "function" ? (r as (b: Record<string, unknown>) => unknown)(body) : r) as T;
    },
    explorerAddress: (_c, a) => `https://explorer.test/address/${a}`,
    explorerTx: (_c, h) => `https://explorer.test/tx/${h}`,
  };
}

export const NOW = Date.parse("2026-12-14T12:00:00Z");

export function ctxWith(net: Net, keys: Record<string, string | undefined> = {}, chains: Chains = fakeChains({})): SkillContext {
  return { net, chains, now: () => NOW, signal: new AbortController().signal, keys };
}

export const deps = (net: Net, chains: Chains, keys: Record<string, string | undefined> = {}) => ({ net, chains, now: () => NOW, keys });

export const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000);

// Hyperliquid payloads

export interface PerpSpec {
  name: string;
  markPx: number;
  prevDayPx: number;
  volume: number;
  /** Open interest in USD; converted to coins with markPx. */
  oiUsd: number;
  /** Hourly funding rate (fraction). Default: the 0.0000125 baseline. */
  funding?: number;
  premium?: number;
  delisted?: boolean;
}

export function metaAndAssetCtxs(perps: PerpSpec[]): unknown {
  return [
    { universe: perps.map((p) => ({ name: p.name, szDecimals: 2, maxLeverage: 10, marginTableId: 10, ...(p.delisted ? { isDelisted: true } : {}) })), marginTables: [], collateralToken: 0 },
    perps.map((p) =>
      p.delisted
        ? { funding: "0.0", openInterest: "0.0", prevDayPx: String(p.prevDayPx), dayNtlVlm: "0.0", premium: null, oraclePx: String(p.markPx), markPx: String(p.markPx), midPx: null, impactPxs: null, dayBaseVlm: "0.0" }
        : {
            funding: String(p.funding ?? 0.0000125),
            openInterest: String(p.oiUsd / p.markPx),
            prevDayPx: String(p.prevDayPx),
            dayNtlVlm: String(p.volume),
            premium: String(p.premium ?? 0),
            oraclePx: String(p.markPx),
            markPx: String(p.markPx),
            midPx: String(p.markPx),
            impactPxs: [String(p.markPx), String(p.markPx)],
            dayBaseVlm: String(p.volume / p.markPx),
          },
    ),
  ];
}

export interface SpotSpec {
  pair: string;
  base: string;
  quote?: string;
  fullName?: string | null;
  markPx: number;
  prevDayPx?: number;
  volume: number;
  circ?: number;
}

/** Builds spotMetaAndAssetCtxs with contexts in a different order from the universe, plus an unrelated extra context, like the live API. */
export function spotMetaAndAssetCtxs(pairs: SpotSpec[]): unknown {
  const names = new Map<string, { index: number; fullName: string | null }>([["USDC", { index: 0, fullName: null }]]);
  for (const p of pairs) {
    for (const [n, full] of [[p.base, p.fullName ?? null], [p.quote ?? "USDC", null]] as const) if (!names.has(n)) names.set(n, { index: names.size, fullName: full });
  }
  const tokens = [...names.entries()].map(([name, t]) => ({ name, index: t.index, fullName: t.fullName, szDecimals: 2, weiDecimals: 8, isCanonical: false }));
  const universe = pairs.map((p, i) => ({ name: p.pair, tokens: [names.get(p.base)!.index, names.get(p.quote ?? "USDC")!.index], index: i, isCanonical: false }));
  const ctxs = [...pairs].reverse().map((p) => ({ coin: p.pair, markPx: String(p.markPx), prevDayPx: String(p.prevDayPx ?? p.markPx), dayNtlVlm: String(p.volume), midPx: String(p.markPx), circulatingSupply: String(p.circ ?? 0), totalSupply: String(p.circ ?? 0), dayBaseVlm: "0" }));
  ctxs.push({ coin: "#99999", markPx: "0.5", prevDayPx: "0.5", dayNtlVlm: "1000", midPx: "0.5", circulatingSupply: "0", totalSupply: "0", dayBaseVlm: "0" });
  return [{ universe, tokens }, ctxs];
}

/** Daily candles: `days` complete days of `dailyNotional` before today, then today's open candle. */
export function dailyCandles(coin: string, dailyNotional: number, days = 7, px = 10): unknown[] {
  const today = Math.floor(NOW / 86_400_000) * 86_400_000;
  const out = [];
  for (let d = days; d >= 1; d--) out.push({ t: today - d * 86_400_000, T: today - (d - 1) * 86_400_000 - 1, s: coin, i: "1d", o: String(px), c: String(px), h: String(px), l: String(px), v: String(dailyNotional / px), n: 100 });
  out.push({ t: today, T: today + 86_400_000 - 1, s: coin, i: "1d", o: String(px), c: String(px), h: String(px), l: String(px), v: String((dailyNotional * 9) / px), n: 999 });
  return out;
}

// Feeds and posts

export const rss = (items: string) => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Feed</title>${items}</channel></rss>`;
export const rssItem = (o: { title: string; link: string; date: Date; desc?: string; body?: string; cats?: string[] }) =>
  `<item><title><![CDATA[${o.title}]]></title><link>${o.link}</link><pubDate>${o.date.toUTCString()}</pubDate><description><![CDATA[${o.desc ?? ""}]]></description>${o.body ? `<content:encoded><![CDATA[${o.body}]]></content:encoded>` : ""}${(o.cats ?? []).map((c) => `<category>${c}</category>`).join("")}</item>`;

/** Text routes for every news feed: the first feed carries `items`, the others are empty-but-valid unless given. */
export function feedRoutes(byFeed: (string | Error)[]): Record<string, TextRoute> {
  const out: Record<string, TextRoute> = {};
  NEWS_FEEDS.forEach((f, i) => {
    const v = byFeed[i];
    out[f.url] = v instanceof Error ? v : { body: rss(v ?? rssItem({ title: "Unrelated market wrap", link: `https://news.test/${i}/wrap`, date: hoursAgo(1) })) };
  });
  return out;
}

export interface PostSpec {
  text: string;
  author: string;
  hoursAgo?: number;
  likes?: number;
  id?: string;
}

let postSeq = 0;
export function bskyPost(p: PostSpec): unknown {
  const id = p.id ?? `p${++postSeq}`;
  return {
    uri: `at://did:plc:${p.author}/app.bsky.feed.post/${id}`,
    author: { handle: `${p.author}.bsky.social`, did: `did:plc:${p.author}` },
    record: { text: p.text, createdAt: hoursAgo(p.hoursAgo ?? 1).toISOString() },
    likeCount: p.likes ?? 0,
    repostCount: 0,
    replyCount: 0,
    quoteCount: 0,
  };
}

/** A Bluesky route answering by query: `byQuery[q]` is the post list for that search term (case-insensitive). */
export function bskyRoute(byQuery: Record<string, unknown[] | Error>): JsonRoute {
  return (_init: unknown, url: string) => {
    const q = (new URL(url).searchParams.get("q") ?? "").toLowerCase();
    const hit = Object.entries(byQuery).find(([k]) => k.toLowerCase() === q)?.[1];
    if (hit instanceof Error) throw hit;
    return { posts: hit ?? [], hitsTotal: (hit ?? []).length };
  };
}

export const BSKY = "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts*";
export const BSKY_FALLBACK = "https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts*";

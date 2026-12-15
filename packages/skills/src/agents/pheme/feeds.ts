import { decodeEntities, toPlainText, unwrapCdata } from "./text.ts";

// A small RSS 2.0 / RSS 1.0 (RDF) / Atom reader. It does not validate XML; it pulls the fields news needs out of
// each <item> or <entry> and tolerates the usual feed sloppiness (CDATA, escaped HTML, namespaced tags).

export interface FeedSource {
  name: string;
  url: string;
}

/** Public crypto news feeds checked on 2026-12-14: each answered 200 with current items. (Blockworks' feed still
 *  answers but stopped updating in January 2026, CryptoSlate's sits behind a bot challenge; both are left out.) */
export const NEWS_FEEDS: FeedSource[] = [
  { name: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
  { name: "Cointelegraph", url: "https://cointelegraph.com/rss" },
  { name: "Decrypt", url: "https://decrypt.co/feed" },
  { name: "The Block", url: "https://www.theblock.co/rss.xml" },
  { name: "The Defiant", url: "https://thedefiant.io/api/feed" },
  { name: "DL News", url: "https://www.dlnews.com/arc/outboundfeeds/rss/" },
];

export interface FeedEntry {
  title: string;
  url: string;
  /** Milliseconds since the epoch, or null when the feed gave no usable date. */
  publishedMs: number | null;
  summary: string;
  /** Full article text when the feed carries it (content:encoded), capped; used for matching only. */
  body: string;
  categories: string[];
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  if (!m) return null;
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? "");
}

/** Inner content of the first matching element. `names` may carry a namespace prefix ("dc:date"). */
function inner(block: string, names: string[]): string | null {
  for (const name of names) {
    const re = new RegExp(`<${name.replace(":", "\\:")}(?:\\s[^>]*)?(?<!/)>([\\s\\S]*?)</${name.replace(":", "\\:")}\\s*>`, "i");
    const m = re.exec(block);
    if (m && m[1] !== undefined && m[1].trim() !== "") return m[1];
  }
  return null;
}

function allInner(block: string, name: string): string[] {
  const re = new RegExp(`<${name.replace(":", "\\:")}(?:\\s[^>]*)?(?<!/)>([\\s\\S]*?)</${name.replace(":", "\\:")}\\s*>`, "gi");
  const out: string[] = [];
  for (const m of block.matchAll(re)) if (m[1]) out.push(m[1]);
  return out;
}

function parseDate(raw: string | null): number | null {
  if (!raw) return null;
  const s = toPlainText(raw);
  let t = Date.parse(s);
  if (Number.isNaN(t)) {
    // Some feeds write zone names Date.parse does not know ("EST", "CEST"); retry without the zone, as UTC.
    t = Date.parse(s.replace(/\s+[A-Z]{2,5}$/, " GMT"));
  }
  return Number.isNaN(t) ? null : t;
}

function cleanUrl(raw: string | null): string {
  if (!raw) return "";
  const s = decodeEntities(unwrapCdata(raw).text).trim();
  return /^https?:\/\//i.test(s) ? s : "";
}

function linkOf(block: string, isAtom: boolean): string {
  // Atom: <link rel="alternate" href="…"/> (rel defaults to alternate).
  const linkTags = block.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    const href = attr(tag, "href");
    if (!href) continue;
    const rel = (attr(tag, "rel") ?? "alternate").toLowerCase();
    if (rel === "alternate") return cleanUrl(href);
  }
  if (!isAtom) {
    const rss = cleanUrl(inner(block, ["link"]));
    if (rss) return rss;
    const guid = /<guid\b([^>]*)>([\s\S]*?)<\/guid>/i.exec(block);
    if (guid && !/isPermaLink\s*=\s*["']false["']/i.test(guid[1] ?? "")) {
      const g = cleanUrl(guid[2] ?? null);
      if (g) return g;
    }
  }
  for (const tag of linkTags) {
    const href = attr(tag, "href");
    if (href) return cleanUrl(href);
  }
  return cleanUrl(inner(block, ["feedburner:origLink", "id"]));
}

export function parseFeed(xml: string): FeedEntry[] {
  const isAtom = /<feed\b[^>]*xmlns\s*=\s*["']http:\/\/www\.w3\.org\/2005\/Atom/i.test(xml) || (!/<rss\b|<rdf:RDF\b/i.test(xml) && /<feed\b/i.test(xml));
  const blocks = xml.match(isAtom ? /<entry\b[\s\S]*?<\/entry\s*>/gi : /<item\b[\s\S]*?<\/item\s*>/gi) ?? [];
  const out: FeedEntry[] = [];
  for (const block of blocks) {
    const title = toPlainText(inner(block, ["title"]) ?? "");
    const url = linkOf(block, isAtom);
    if (!title || !url) continue;
    const publishedMs = parseDate(inner(block, isAtom ? ["published", "updated", "dc:date"] : ["pubDate", "dc:date", "published", "updated", "a10:updated"]));
    const summary = toPlainText(inner(block, isAtom ? ["summary", "content"] : ["description", "content:encoded", "summary", "media:description"]) ?? "");
    const bodyRaw = inner(block, isAtom ? ["content"] : ["content:encoded"]);
    const body = bodyRaw ? toPlainText(bodyRaw).slice(0, 20_000) : "";
    const categories = [
      ...allInner(block, "category").map(toPlainText),
      ...(block.match(/<category\b[^>]*\bterm\s*=\s*["'][^"']*["'][^>]*>/gi) ?? []).map((t) => attr(t, "term") ?? ""),
    ].filter(Boolean);
    out.push({ title, url, publishedMs, summary, body, categories });
  }
  return out;
}

export function looksLikeFeed(body: string): boolean {
  const head = body.slice(0, 2000);
  return /<rss\b|<feed\b|<rdf:RDF\b/i.test(head) || (/^\s*<\?xml/i.test(head) && /<(item|entry)\b/i.test(body));
}

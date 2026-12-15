import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

// Outbound HTTP for skills. Every URL a caller supplies is checked: http(s) only, no credentials in the URL, and
// the host must resolve to public addresses only. The connection is pinned to the checked address, so a DNS answer
// cannot change between the check and the connect. Redirects are followed by hand and each hop is checked again.

export interface FetchResult {
  url: string;
  status: number;
  contentType: string;
  body: string;
  truncated: boolean;
}

export interface Net {
  /** For caller-supplied URLs. Throws NetError on anything unsafe or unreachable. */
  fetchText(url: string, opts?: { maxBytes?: number; timeoutMs?: number; accept?: string; signal?: AbortSignal }): Promise<FetchResult>;
  /** For fixed, known APIs (Hyperliquid, RSS feeds, Bluesky). */
  json<T = unknown>(url: string, init?: { method?: "GET" | "POST"; body?: unknown; headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
}

/** The same Net, with every request also cancelled when `signal` fires (the runtime passes each run's deadline). */
export function netWithSignal(net: Net, signal: AbortSignal): Net {
  const both = (s?: AbortSignal) => (s ? AbortSignal.any([s, signal]) : signal);
  return {
    fetchText: (url, opts = {}) => net.fetchText(url, { ...opts, signal: both(opts.signal) }),
    json: (url, init = {}) => net.json(url, { ...init, signal: both(init.signal) }),
  };
}

export class NetError extends Error {
  readonly reason: "blocked" | "unreachable" | "too_large" | "bad_status" | "bad_url";
  constructor(reason: NetError["reason"], message: string) {
    super(message);
    this.reason = reason;
  }
}

export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
    if (a === 169 && b === 254) return false; // link-local, cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a >= 224) return false; // multicast, reserved, broadcast
    return true;
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x === "::" || x === "::1") return false;
    if (x.startsWith("fe8") || x.startsWith("fe9") || x.startsWith("fea") || x.startsWith("feb")) return false; // link-local
    if (x.startsWith("fc") || x.startsWith("fd")) return false; // unique local
    if (x.startsWith("ff")) return false; // multicast
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPublicAddress(mapped[1]!);
    return true;
  }
  return false;
}

export function checkUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new NetError("bad_url", "not a valid URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new NetError("blocked", "only http and https URLs are fetched");
  if (u.username || u.password) throw new NetError("blocked", "URLs with credentials are not fetched");
  if (u.port && !["80", "443", "8080", "8443"].includes(u.port)) throw new NetError("blocked", `port ${u.port} is not fetched`);
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new NetError("blocked", "local hosts are not fetched");
  return u;
}

async function resolvePublic(host: string): Promise<{ address: string; family: 4 | 6 }> {
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare)) {
    if (!isPublicAddress(bare)) throw new NetError("blocked", "private or reserved address");
    return { address: bare, family: isIP(bare) as 4 | 6 };
  }
  let answers: { address: string; family: number }[];
  try {
    answers = await lookup(bare, { all: true, verbatim: true });
  } catch {
    throw new NetError("unreachable", `cannot resolve ${bare}`);
  }
  if (answers.length === 0) throw new NetError("unreachable", `cannot resolve ${bare}`);
  if (answers.some((a) => !isPublicAddress(a.address))) throw new NetError("blocked", "the host resolves to a private or reserved address");
  return { address: answers[0]!.address, family: answers[0]!.family as 4 | 6 };
}

const UA = "KolyBot/0.1 (+https://kolyagent.com/bot)";

async function readCapped(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks)), truncated };
}

export function createNet(options: { userAgent?: string } = {}): Net {
  const ua = options.userAgent ?? UA;
  return {
    async fetchText(raw, opts = {}) {
      const maxBytes = opts.maxBytes ?? 1_500_000;
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? 12_000);
      const deadline = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
      let url = checkUrl(raw);
      for (let hop = 0; hop < 5; hop++) {
        const pinned = await resolvePublic(url.hostname);
        const dispatcher = new Agent({
          connect: { lookup: (_h, _o, cb) => cb(null, [{ address: pinned.address, family: pinned.family }]) },
          headersTimeout: 10_000,
          bodyTimeout: 10_000,
        });
        try {
          const res = (await undiciFetch(url, {
            dispatcher,
            redirect: "manual",
            signal: deadline,
            headers: { "user-agent": ua, accept: opts.accept ?? "text/html,application/xhtml+xml,text/plain,application/xml;q=0.9,*/*;q=0.5" },
          })) as unknown as Response;
          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("location");
            await res.body?.cancel().catch(() => {});
            if (!loc) throw new NetError("bad_status", `redirect without a location (HTTP ${res.status})`);
            url = checkUrl(new URL(loc, url).toString());
            continue;
          }
          const { text, truncated } = await readCapped(res, maxBytes);
          return { url: url.toString(), status: res.status, contentType: res.headers.get("content-type") ?? "", body: text, truncated };
        } catch (e) {
          if (e instanceof NetError) throw e;
          throw new NetError("unreachable", `could not fetch ${url.hostname}: ${(e as Error).message?.slice(0, 80)}`);
        } finally {
          dispatcher.close().catch(() => {});
        }
      }
      throw new NetError("bad_status", "too many redirects");
    },

    async json<T>(url: string, init: { method?: "GET" | "POST"; body?: unknown; headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {}) {
      const res = await fetch(url, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: { "user-agent": ua, accept: "application/json", ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: init.signal ? AbortSignal.any([AbortSignal.timeout(init.timeoutMs ?? 10_000), init.signal]) : AbortSignal.timeout(init.timeoutMs ?? 10_000),
      });
      if (!res.ok) throw new NetError("bad_status", `${new URL(url).hostname} answered HTTP ${res.status}`);
      return (await res.json()) as T;
    },
  };
}

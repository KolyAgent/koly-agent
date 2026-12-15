import { NetError } from "../../net.ts";
import { SkillError, type SkillContext } from "../../types.ts";
import { hexToBytes, parseTx, type Tx } from "./btc.ts";

// Bitcoin data for Stele, from mempool.space's public REST API (no key). Every call of a skill gets its own Chain:
// at most 4 requests in flight, a cap on the number of requests, and a cap on the bytes downloaded. Raw
// transactions are always re-hashed, so a wrong or tampered answer is caught rather than reported.
//
// mempool.emzy.de, a public instance of the same open-source mempool backend with the same API, is used when
// mempool.space cannot be reached or answers 429/5xx.

export const API_BASES = ["https://mempool.space/api", "https://mempool.emzy.de/api"] as const;

/** Total raw transaction data one call may download: 16 MiB (hex on the wire is twice that). */
export const MAX_TX_BYTES = 16 * 1024 * 1024;
/** Largest single transaction Bitcoin allows is 4 MB of weight; its hex is under 8 MB. */
const MAX_ONE_TX_HEX = 8_000_100;

export interface TxStatus {
  confirmed: boolean;
  block_height?: number;
  block_hash?: string;
  block_time?: number;
}

export interface TxJsonVin {
  txid: string;
  vout: number;
  is_coinbase?: boolean;
  prevout?: { scriptpubkey: string; scriptpubkey_type: string; scriptpubkey_address?: string; value: number } | null;
}

export interface TxJson {
  txid: string;
  vin: TxJsonVin[];
  vout: { scriptpubkey: string; scriptpubkey_type: string; scriptpubkey_address?: string; value: number }[];
  size: number;
  weight: number;
  fee: number;
  status: TxStatus;
}

export interface ChainLimits {
  maxRequests: number;
  maxTxBytes?: number;
  concurrency?: number;
}

export interface Chain {
  tx(txid: string): Promise<{ tx: Tx; raw: Uint8Array }>;
  txJson(txid: string): Promise<TxJson>;
  status(txid: string): Promise<TxStatus>;
  tipHeight(): Promise<number>;
  blockHashAt(height: number): Promise<string>;
  blockTxids(hash: string): Promise<string[]>;
  /** Which API answered, and how much was used. */
  stats(): { source: string; requests: number; txBytes: number };
}

// After mempool.space fails to connect, try the other instance first for a while, so one run does not wait out a
// timeout on every request.
let preferFallbackUntil = 0;

/** For tests: forget that mempool.space failed recently. */
export function resetSourcePreference(): void {
  preferFallbackUntil = 0;
}

export function createChain(ctx: SkillContext, limits: ChainLimits): Chain {
  const maxTxBytes = limits.maxTxBytes ?? MAX_TX_BYTES;
  const concurrency = limits.concurrency ?? 4;
  let requests = 0;
  let txBytes = 0;
  let lastSource = "";
  let active = 0;
  const queue: (() => void)[] = [];
  const txCache = new Map<string, Promise<{ tx: Tx; raw: Uint8Array }>>();

  async function slot<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= concurrency) await new Promise<void>((r) => queue.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  }

  async function get(path: string, opts: { maxBytes: number; accept: string }): Promise<string> {
    if (requests >= limits.maxRequests) throw new SkillError("invalid_input", `This call would need more than ${limits.maxRequests} requests to the Bitcoin API; ask for fewer items.`);
    requests++;
    return slot(async () => {
      const order = ctx.now() < preferFallbackUntil ? [API_BASES[1], API_BASES[0]] : [API_BASES[0], API_BASES[1]];
      const problems: string[] = [];
      for (const base of order) {
        const host = new URL(base).hostname;
        // One polite retry after a 429 (and, on the fallback instance, after a dropped connection), then move on.
        for (let attempt = 0; attempt < 2; attempt++) {
          let res;
          try {
            res = await ctx.net.fetchText(`${base}${path}`, { maxBytes: opts.maxBytes, timeoutMs: opts.maxBytes > 1_000_000 ? 60_000 : 15_000, accept: opts.accept });
          } catch (e) {
            if (ctx.signal.aborted) throw new SkillError("timeout", "The call ran out of time while reading the Bitcoin API.");
            problems.push(e instanceof NetError ? e.message : `${host}: request failed`);
            if (base === API_BASES[0]) {
              preferFallbackUntil = ctx.now() + 10 * 60_000;
              break;
            }
            if (attempt === 0) continue; // the fallback instance gets one retry after a dropped connection
            break;
          }
          if (res.status === 429 && attempt === 0) {
            await new Promise((r) => setTimeout(r, 1_500));
            continue;
          }
          if (res.status === 404 || res.status === 400) throw new SkillError("not_found", notFoundMessage(path, res.body));
          if (res.status !== 200) {
            problems.push(`${host} answered HTTP ${res.status}`);
            break;
          }
          if (res.truncated) throw new SkillError("invalid_input", `The answer for ${path} is larger than the ${opts.maxBytes}-byte cap for this call.`);
          lastSource = host;
          return res.body;
        }
      }
      throw new SkillError("upstream_unavailable", `The Bitcoin API (mempool.space) is not answering right now (${problems.join("; ")}). Try again shortly.`);
    });
  }

  async function json<T>(path: string, maxBytes = 2_000_000): Promise<T> {
    const body = await get(path, { maxBytes, accept: "application/json" });
    try {
      return JSON.parse(body) as T;
    } catch {
      throw new SkillError("upstream_unavailable", `The Bitcoin API sent an unreadable answer for ${path}.`);
    }
  }

  async function loadTx(txid: string): Promise<{ tx: Tx; raw: Uint8Array }> {
    const remaining = maxTxBytes - txBytes;
    if (remaining <= 0) throw new SkillError("invalid_input", `This call reached its cap of ${Math.round(maxTxBytes / 1048576)} MiB of transaction data; ask for fewer or smaller inscriptions.`);
    const body = await get(`/tx/${txid}/hex`, { maxBytes: Math.min(MAX_ONE_TX_HEX, remaining * 2 + 2), accept: "text/plain" });
    let raw: Uint8Array;
    try {
      raw = hexToBytes(body);
    } catch {
      throw new SkillError("upstream_unavailable", `The Bitcoin API sent something other than hex for transaction ${txid}.`);
    }
    txBytes += raw.length;
    if (txBytes > maxTxBytes) throw new SkillError("invalid_input", `This call reached its cap of ${Math.round(maxTxBytes / 1048576)} MiB of transaction data; ask for fewer or smaller inscriptions.`);
    let tx: Tx;
    try {
      tx = parseTx(raw);
    } catch (e) {
      throw new SkillError("upstream_unavailable", `Transaction ${txid} as sent by the API does not parse (${(e as Error).message}).`);
    }
    if (tx.txid !== txid) throw new SkillError("upstream_unavailable", `The API sent a transaction that hashes to ${tx.txid}, not the requested ${txid}; refusing to use it.`);
    return { tx, raw };
  }

  return {
    tx(txid) {
      const id = txid.toLowerCase();
      let p = txCache.get(id);
      if (!p) {
        p = loadTx(id);
        txCache.set(id, p);
      }
      return p;
    },
    txJson: (txid) => json<TxJson>(`/tx/${txid.toLowerCase()}`, 8_000_000),
    status: (txid) => json<TxStatus>(`/tx/${txid.toLowerCase()}/status`, 10_000),
    async tipHeight() {
      const body = await get("/blocks/tip/height", { maxBytes: 100, accept: "text/plain" });
      const n = Number(body.trim());
      if (!Number.isInteger(n) || n <= 0) throw new SkillError("upstream_unavailable", "The Bitcoin API sent an unreadable tip height.");
      return n;
    },
    async blockHashAt(height) {
      const body = (await get(`/block-height/${height}`, { maxBytes: 200, accept: "text/plain" })).trim();
      if (!/^[0-9a-f]{64}$/.test(body)) throw new SkillError("upstream_unavailable", "The Bitcoin API sent an unreadable block hash.");
      return body;
    },
    async blockTxids(hash) {
      const ids = await json<unknown>(`/block/${hash}/txids`, 2_000_000);
      if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string")) throw new SkillError("upstream_unavailable", "The Bitcoin API sent an unreadable transaction list.");
      return ids as string[];
    },
    stats: () => ({ source: lastSource || API_BASES[0].replace(/^https:\/\/|\/api$/g, ""), requests, txBytes }),
  };
}

function notFoundMessage(path: string, body: string): string {
  const what = /^\/tx\/([0-9a-f]{64})/.exec(path);
  if (what) return `Transaction ${what[1]} was not found on Bitcoin mainnet (or in the mempool).`;
  return `Not found: ${path} (${body.trim().slice(0, 80)}).`;
}

export const TXID = /^[0-9a-fA-F]{64}$/;

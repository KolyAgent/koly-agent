import { readFileSync } from "node:fs";
import { bytesToHex, compactSize, OP, parseTx, pushData, sha256 } from "../src/agents/stele/btc.ts";
import { encodeVarint } from "../src/agents/stele/runes.ts";
import { resetSourcePreference } from "../src/agents/stele/source.ts";
import type { Chains } from "../src/chains.ts";
import type { FetchResult, Net } from "../src/net.ts";
import { NetError } from "../src/net.ts";
import type { SkillContext } from "../src/types.ts";

// Fakes and builders for Stele's tests. Real transactions come from test/fixtures/stele/<txid>.hex, captured from
// mempool.space on 2026-12-14; synthetic ones are built here byte by byte.

export const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
export const TIP = 980_148;

export function fixtureHex(txid: string): string {
  return readFileSync(new URL(`./fixtures/stele/${txid}.hex`, import.meta.url), "utf8").trim();
}

const enc = new TextEncoder();
export const utf8 = (s: string) => enc.encode(s);
const cat = (...parts: (Uint8Array | number[])[]) => Uint8Array.from(parts.flatMap((p) => [...p]));

function u32le(n: number) {
  return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
}
function u64le(n: bigint) {
  const out: number[] = [];
  for (let i = 0; i < 8; i++) out.push(Number((n >> BigInt(8 * i)) & 0xffn));
  return out;
}
const varBytes = (b: Uint8Array) => cat(compactSize(b.length), b);

export interface BuildInput {
  prevTxid?: string;
  prevVout?: number;
  witness?: Uint8Array[];
}

/** Serializes a segwit transaction. Returns its hex and recomputed txid. */
export function buildTx(inputs: BuildInput[], outputs: { value?: bigint; script: Uint8Array }[]): { hex: string; txid: string } {
  const parts: (Uint8Array | number[])[] = [u32le(2), [0x00, 0x01], compactSize(inputs.length)];
  inputs.forEach((inp, i) => {
    const prev = Buffer.from(inp.prevTxid ?? (i + 1).toString(16).padStart(64, "a"), "hex").reverse();
    parts.push(prev, u32le(inp.prevVout ?? 0), [0x00], u32le(0xffffffff));
  });
  parts.push(compactSize(outputs.length));
  for (const o of outputs) parts.push(u64le(o.value ?? 546n), varBytes(o.script));
  for (const inp of inputs) {
    const w = inp.witness ?? [];
    parts.push(compactSize(w.length));
    for (const item of w) parts.push(varBytes(item));
  }
  parts.push(u32le(0));
  const raw = cat(...parts);
  return { hex: bytesToHex(raw), txid: parseTx(raw).txid };
}

export const P2TR = cat([0x51, 0x20], new Uint8Array(32).fill(7));

/** Script bytes from a list of pushes (Uint8Array) and opcodes (number). */
export function script(...items: (Uint8Array | number)[]): Uint8Array {
  return cat(...items.map((x) => (typeof x === "number" ? [x] : pushData(x))));
}

/** OP_FALSE OP_IF "ord" <fields...> [OP_0 <body pushes...>] OP_ENDIF */
export function envelope(fields: [number | Uint8Array, Uint8Array][], body?: Uint8Array[]): (Uint8Array | number)[] {
  const items: (Uint8Array | number)[] = [OP.OP_0, OP.OP_IF, utf8("ord")];
  for (const [tag, value] of fields) items.push(typeof tag === "number" ? Uint8Array.of(tag) : tag, value);
  if (body) items.push(OP.OP_0, ...body);
  items.push(OP.OP_ENDIF);
  return items;
}

/** A reveal-shaped witness: signature, the tapscript, a 33-byte control block. */
export function revealWitness(tapscript: Uint8Array): Uint8Array[] {
  return [new Uint8Array(64).fill(1), tapscript, cat([0xc0], new Uint8Array(32).fill(2))];
}

/** One-input reveal transaction with the given envelopes in its tapscript. The witness is not part of the txid, so the spent outpoint is derived from the script to keep txids distinct. */
export function revealTx(...envelopes: (Uint8Array | number)[][]) {
  const ts = script(new Uint8Array(32).fill(9), 0xac, ...envelopes.flat());
  return buildTx([{ prevTxid: bytesToHex(sha256(ts)), witness: revealWitness(ts) }], [{ script: P2TR }]);
}

/** OP_RETURN OP_13 <payload of varints>. */
export function runestoneScript(ints: (bigint | number)[]): Uint8Array {
  const payload = Uint8Array.from(ints.flatMap((n) => encodeVarint(BigInt(n))));
  return cat([OP.OP_RETURN, OP.OP_13], pushData(payload));
}

// ---------------------------------------------------------------------------------------------------------------
// A fake mempool.space

export interface FakeChainData {
  txs: Map<string, string>;
  status: Map<string, { confirmed: boolean; block_height?: number; block_hash?: string; block_time?: number }>;
  blocks: Map<string, string[]>;
  heights: Map<number, string>;
  /** Make a host fail: "throw" (connect error) or an HTTP status. */
  fail?: Partial<Record<string, "throw" | number>>;
  /** Serve this hex instead of the real one for a txid (tampering test). */
  swap?: Map<string, string>;
}

export function fakeData(): FakeChainData {
  return { txs: new Map(), status: new Map(), blocks: new Map(), heights: new Map() };
}

export function addTx(d: FakeChainData, hex: string, status: { confirmed: boolean; block_height?: number; block_hash?: string; block_time?: number } = { confirmed: true, block_height: 979_800, block_hash: "00".repeat(32), block_time: 1797070974 }) {
  const txid = parseTx(Uint8Array.from(Buffer.from(hex, "hex"))).txid;
  d.txs.set(txid, hex);
  d.status.set(txid, status);
  return txid;
}

export function fakeNet(d: FakeChainData, log: string[] = []): Net {
  const res = (url: string, status: number, body: string, contentType = "text/plain"): FetchResult => ({ url, status, body, contentType, truncated: false });
  return {
    async fetchText(url, opts = {}) {
      log.push(url);
      const u = new URL(url);
      const mode = d.fail?.[u.hostname];
      if (mode === "throw") throw new NetError("unreachable", `could not fetch ${u.hostname}: fetch failed`);
      if (typeof mode === "number") return res(url, mode, "busy");
      const path = u.pathname.replace(/^\/api/, "");
      let m: RegExpExecArray | null;
      if (path === "/blocks/tip/height") return res(url, 200, String(TIP));
      if ((m = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(path))) {
        const hex = d.swap?.get(m[1]!) ?? d.txs.get(m[1]!);
        if (!hex) return res(url, 404, "Transaction not found");
        const max = opts.maxBytes ?? Infinity;
        return { ...res(url, 200, hex.slice(0, max)), truncated: hex.length > max };
      }
      if ((m = /^\/tx\/([0-9a-f]{64})\/status$/.exec(path))) {
        const s = d.status.get(m[1]!);
        return s ? res(url, 200, JSON.stringify(s), "application/json") : res(url, 404, "Transaction not found");
      }
      if ((m = /^\/block-height\/(\d+)$/.exec(path))) {
        const h = d.heights.get(Number(m[1]));
        return h ? res(url, 200, h) : res(url, 404, "Block not found");
      }
      if ((m = /^\/block\/([0-9a-f]{64})\/txids$/.exec(path))) {
        const ids = d.blocks.get(m[1]!);
        return ids ? res(url, 200, JSON.stringify(ids), "application/json") : res(url, 404, "Block not found");
      }
      return res(url, 404, "not found");
    },
    json: () => Promise.reject(new Error("Stele uses fetchText only")),
  };
}

export function ctxFor(d: FakeChainData, log: string[] = [], keys: Record<string, string | undefined> = {}): SkillContext {
  resetSourcePreference();
  return {
    net: fakeNet(d, log),
    chains: {} as Chains,
    now: () => NOW,
    signal: new AbortController().signal,
    keys,
  };
}

export function depsFor(d: FakeChainData, log: string[] = []) {
  resetSourcePreference();
  return { net: fakeNet(d, log), chains: {} as Chains, now: () => NOW };
}

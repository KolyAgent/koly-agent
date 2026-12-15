import { createHash } from "node:crypto";

// Bitcoin primitives for Stele: raw transaction parsing, script tokenizing, txid computation, and the taproot
// script-path commitment check (BIP 341). Written here so no on-chain data has to be trusted to a third-party
// parser, and so the txid of every transaction is recomputed from the bytes that were actually downloaded.

export function hexToBytes(hex: string): Uint8Array {
  const h = hex.trim();
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) throw new Error("not a hex string");
  return Uint8Array.from(Buffer.from(h, "hex"));
}

export function bytesToHex(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("hex");
}

export function sha256(...parts: Uint8Array[]): Uint8Array {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}

export function sha256d(b: Uint8Array): Uint8Array {
  return sha256(sha256(b));
}

/** BIP 340 tagged hash: sha256(sha256(tag) || sha256(tag) || data...). */
export function taggedHash(tag: string, ...data: Uint8Array[]): Uint8Array {
  const t = sha256(new TextEncoder().encode(tag));
  return sha256(t, t, ...data);
}

/** Byte-reversed hex, the way txids and block hashes are displayed. */
export function reversedHex(b: Uint8Array): string {
  return bytesToHex(Uint8Array.from(b).reverse());
}

// ---------------------------------------------------------------------------------------------------------------
// Transactions

export interface TxInput {
  prevTxid: string;
  prevVout: number;
  scriptSig: Uint8Array;
  sequence: number;
  witness: Uint8Array[];
}

export interface TxOutput {
  /** Satoshis, as a bigint so very large values stay exact. */
  value: bigint;
  script: Uint8Array;
}

export interface Tx {
  txid: string;
  version: number;
  segwit: boolean;
  inputs: TxInput[];
  outputs: TxOutput[];
  locktime: number;
  /** Serialized size in bytes, witness included. */
  size: number;
  /** BIP 141 weight. */
  weight: number;
}

class Reader {
  pos = 0;
  readonly b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  need(n: number) {
    if (n < 0 || this.pos + n > this.b.length) throw new Error("transaction is truncated");
  }
  u8(): number {
    this.need(1);
    return this.b[this.pos++]!;
  }
  u32(): number {
    this.need(4);
    const v = (this.b[this.pos]! | (this.b[this.pos + 1]! << 8) | (this.b[this.pos + 2]! << 16) | (this.b[this.pos + 3]! << 24)) >>> 0;
    this.pos += 4;
    return v;
  }
  u64(): bigint {
    const lo = BigInt(this.u32());
    const hi = BigInt(this.u32());
    return (hi << 32n) | lo;
  }
  compact(): number {
    const first = this.u8();
    if (first < 0xfd) return first;
    if (first === 0xfd) {
      this.need(2);
      const v = this.b[this.pos]! | (this.b[this.pos + 1]! << 8);
      this.pos += 2;
      return v;
    }
    if (first === 0xfe) return this.u32();
    const v = this.u64();
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("length out of range");
    return Number(v);
  }
  bytes(n: number): Uint8Array {
    this.need(n);
    const out = this.b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  varBytes(): Uint8Array {
    return this.bytes(this.compact());
  }
}

/** Parses a serialized transaction and recomputes its txid from the non-witness serialization. */
export function parseTx(raw: Uint8Array): Tx {
  const { tx, end } = parseTxAt(raw, 0);
  if (end !== raw.length) throw new Error("trailing bytes after the transaction");
  return tx;
}

/** Parses one transaction that starts at `start` (e.g. inside a raw block) and says where it ends. */
export function parseTxAt(buf: Uint8Array, start: number): { tx: Tx; end: number } {
  const r = new Reader(buf);
  r.pos = start;
  const version = r.u32();
  let segwit = false;
  if (buf[r.pos] === 0x00 && buf[r.pos + 1] === 0x01) {
    segwit = true;
    r.pos += 2;
  }
  const inStart = r.pos;
  const nIn = r.compact();
  if (nIn > 100_000) throw new Error("too many inputs");
  const inputs: TxInput[] = [];
  for (let i = 0; i < nIn; i++) {
    const prev = r.bytes(32);
    const prevVout = r.u32();
    const scriptSig = r.varBytes();
    const sequence = r.u32();
    inputs.push({ prevTxid: reversedHex(prev), prevVout, scriptSig, sequence, witness: [] });
  }
  const nOut = r.compact();
  if (nOut > 100_000) throw new Error("too many outputs");
  const outputs: TxOutput[] = [];
  for (let i = 0; i < nOut; i++) outputs.push({ value: r.u64(), script: r.varBytes() });
  const ioEnd = r.pos;
  if (segwit) {
    for (const input of inputs) {
      const n = r.compact();
      if (n > 100_000) throw new Error("too many witness items");
      for (let j = 0; j < n; j++) input.witness.push(r.varBytes());
    }
  }
  const lockStart = r.pos;
  const locktime = r.u32();
  const end = r.pos;
  const size = end - start;

  // txid = sha256d(version || inputs || outputs || locktime), without marker, flag and witness.
  const stripped = new Uint8Array(4 + (ioEnd - inStart) + 4);
  stripped.set(buf.subarray(start, start + 4), 0);
  stripped.set(buf.subarray(inStart, ioEnd), 4);
  stripped.set(buf.subarray(lockStart, lockStart + 4), 4 + (ioEnd - inStart));
  const baseSize = stripped.length;
  const tx: Tx = {
    txid: reversedHex(sha256d(stripped)),
    version,
    segwit,
    inputs,
    outputs,
    locktime,
    size,
    weight: baseSize * 3 + size,
  };
  return { tx, end };
}

// ---------------------------------------------------------------------------------------------------------------
// Scripts

export const OP = {
  OP_0: 0x00,
  OP_PUSHDATA1: 0x4c,
  OP_PUSHDATA2: 0x4d,
  OP_PUSHDATA4: 0x4e,
  OP_1NEGATE: 0x4f,
  OP_1: 0x51,
  OP_13: 0x5d,
  OP_16: 0x60,
  OP_IF: 0x63,
  OP_ENDIF: 0x68,
  OP_RETURN: 0x6a,
} as const;

export type Instruction = { kind: "push"; data: Uint8Array; at: number } | { kind: "op"; op: number; at: number };

/**
 * Splits a script into pushes and opcodes, like rust-bitcoin's non-minimal `instructions()`. Yields an `error`
 * instruction and stops at a push that runs past the end of the script.
 */
export function* instructions(script: Uint8Array): Generator<Instruction | { kind: "error"; at: number }> {
  let i = 0;
  while (i < script.length) {
    const at = i;
    const op = script[i++]!;
    let len = -1;
    if (op === OP.OP_0) len = 0;
    else if (op < OP.OP_PUSHDATA1) len = op;
    else if (op === OP.OP_PUSHDATA1) {
      if (i + 1 > script.length) return yield { kind: "error", at };
      len = script[i]!;
      i += 1;
    } else if (op === OP.OP_PUSHDATA2) {
      if (i + 2 > script.length) return yield { kind: "error", at };
      len = script[i]! | (script[i + 1]! << 8);
      i += 2;
    } else if (op === OP.OP_PUSHDATA4) {
      if (i + 4 > script.length) return yield { kind: "error", at };
      len = (script[i]! | (script[i + 1]! << 8) | (script[i + 2]! << 16) | (script[i + 3]! << 24)) >>> 0;
      i += 4;
    }
    if (len < 0) {
      yield { kind: "op", op, at };
      continue;
    }
    if (i + len > script.length) return yield { kind: "error", at };
    yield { kind: "push", data: script.subarray(i, i + len), at };
    i += len;
  }
}

export function isP2tr(script: Uint8Array): boolean {
  return script.length === 34 && script[0] === 0x51 && script[1] === 0x20;
}

/** The output type, in mempool.space's names. */
export function scriptType(s: Uint8Array): string {
  if (isP2tr(s)) return "v1_p2tr";
  if (s.length === 22 && s[0] === 0x00 && s[1] === 0x14) return "v0_p2wpkh";
  if (s.length === 34 && s[0] === 0x00 && s[1] === 0x20) return "v0_p2wsh";
  if (s.length === 25 && s[0] === 0x76 && s[1] === 0xa9 && s[2] === 0x14 && s[23] === 0x88 && s[24] === 0xac) return "p2pkh";
  if (s.length === 23 && s[0] === 0xa9 && s[1] === 0x14 && s[22] === 0x87) return "p2sh";
  if (s.length > 0 && s[0] === OP.OP_RETURN) return "op_return";
  if (s.length === 4 && s[0] === 0x51 && s[1] === 0x02 && s[2] === 0x4e && s[3] === 0x73) return "anchor";
  return "unknown";
}

/**
 * The leaf script and control block of a taproot script-path spend, found the way ord finds them: the last witness
 * item is the control block (or the annex, if it starts with 0x50, with the control block before it), and the item
 * before the control block is the script. Says nothing about whether the spent output really was taproot.
 */
export function tapscriptOf(witness: Uint8Array[]): { script: Uint8Array; controlBlock: Uint8Array; annex: boolean } | null {
  const n = witness.length;
  if (n < 2) return null;
  const annex = witness[n - 1]!.length > 0 && witness[n - 1]![0] === 0x50;
  if (annex && n < 3) return null;
  const cb = annex ? witness[n - 2]! : witness[n - 1]!;
  const script = annex ? witness[n - 3]! : witness[n - 2]!;
  return { script, controlBlock: cb, annex };
}

// ---------------------------------------------------------------------------------------------------------------
// secp256k1, just enough for the BIP 341 output-key check: Q = P + t·G.

// The curve constants go through BigInt() rather than 256-bit literals, which static analysers misread.
const P = BigInt("0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f");
const N = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");
const GX = BigInt("0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
const GY = BigInt("0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8");

const mod = (a: bigint, m = P) => {
  const r = a % m;
  return r >= 0n ? r : r + m;
};

function powMod(b: bigint, e: bigint, m = P): bigint {
  let r = 1n;
  b = mod(b, m);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

const inv = (a: bigint) => powMod(a, P - 2n);

type Jac = [bigint, bigint, bigint]; // X, Y, Z; Z = 0 is infinity

function jDouble([x, y, z]: Jac): Jac {
  if (z === 0n || y === 0n) return [0n, 1n, 0n];
  const ysq = mod(y * y);
  const s = mod(4n * x * ysq);
  const m = mod(3n * x * x);
  const nx = mod(m * m - 2n * s);
  const ny = mod(m * (s - nx) - 8n * ysq * ysq);
  const nz = mod(2n * y * z);
  return [nx, ny, nz];
}

function jAdd(a: Jac, b: Jac): Jac {
  if (a[2] === 0n) return b;
  if (b[2] === 0n) return a;
  const z1z1 = mod(a[2] * a[2]);
  const z2z2 = mod(b[2] * b[2]);
  const u1 = mod(a[0] * z2z2);
  const u2 = mod(b[0] * z1z1);
  const s1 = mod(a[1] * b[2] * z2z2);
  const s2 = mod(b[1] * a[2] * z1z1);
  if (u1 === u2) return s1 === s2 ? jDouble(a) : [0n, 1n, 0n];
  const h = mod(u2 - u1);
  const r = mod(s2 - s1);
  const h2 = mod(h * h);
  const h3 = mod(h * h2);
  const nx = mod(r * r - h3 - 2n * u1 * h2);
  const ny = mod(r * (u1 * h2 - nx) - s1 * h3);
  const nz = mod(h * a[2] * b[2]);
  return [nx, ny, nz];
}

function jMul(k: bigint, pt: Jac): Jac {
  let r: Jac = [0n, 1n, 0n];
  let q = pt;
  while (k > 0n) {
    if (k & 1n) r = jAdd(r, q);
    q = jDouble(q);
    k >>= 1n;
  }
  return r;
}

function toAffine([x, y, z]: Jac): [bigint, bigint] | null {
  if (z === 0n) return null;
  const zi = inv(z);
  const zi2 = mod(zi * zi);
  return [mod(x * zi2), mod(y * zi2 * zi)];
}

const big = (b: Uint8Array) => BigInt("0x" + (bytesToHex(b) || "0"));

/** BIP 340 lift_x: the point with this x coordinate and an even y, or null if there is none. */
function liftX(x: bigint): Jac | null {
  if (x >= P) return null;
  const c = mod(x * x * x + 7n);
  const y = powMod(c, (P + 1n) / 4n);
  if (mod(y * y) !== c) return null;
  return [x, y % 2n === 0n ? y : P - y, 1n];
}

function compactSize(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  return Uint8Array.of(0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff);
}

export interface TaprootCheck {
  /** Control block has a valid length: 33 + 32·m bytes, m ≤ 128. */
  controlBlockValid: boolean;
  leafVersion: number | null;
  /** Depth of the script in the taproot tree. */
  merkleDepth: number | null;
  /** The internal key, tapleaf hash and merkle path tweak to exactly the output key of the spent output. */
  commitsToOutputKey: boolean;
  internalKey: string | null;
}

/** Checks that `script` with `controlBlock` is a valid BIP 341 script-path spend of the taproot output key in `prevScript`. */
export function checkTaprootScriptPath(script: Uint8Array, controlBlock: Uint8Array, prevScript: Uint8Array): TaprootCheck {
  const cbLen = controlBlock.length;
  const valid = cbLen >= 33 && (cbLen - 33) % 32 === 0 && (cbLen - 33) / 32 <= 128;
  if (!valid) return { controlBlockValid: false, leafVersion: null, merkleDepth: null, commitsToOutputKey: false, internalKey: null };
  const leafVersion = controlBlock[0]! & 0xfe;
  const parity = controlBlock[0]! & 1;
  const internal = controlBlock.subarray(1, 33);
  const depth = (cbLen - 33) / 32;
  const base = { controlBlockValid: true, leafVersion, merkleDepth: depth, internalKey: bytesToHex(internal) };
  if (!isP2tr(prevScript)) return { ...base, commitsToOutputKey: false };

  let k = taggedHash("TapLeaf", Uint8Array.of(leafVersion), compactSize(script.length), script);
  for (let i = 0; i < depth; i++) {
    const e = controlBlock.subarray(33 + 32 * i, 65 + 32 * i);
    k = Buffer.compare(Buffer.from(k), Buffer.from(e)) < 0 ? taggedHash("TapBranch", k, e) : taggedHash("TapBranch", e, k);
  }
  const t = big(taggedHash("TapTweak", internal, k));
  const p = liftX(big(internal));
  if (!p || t >= N) return { ...base, commitsToOutputKey: false };
  const q = toAffine(jAdd(p, jMul(t, [GX, GY, 1n])));
  if (!q) return { ...base, commitsToOutputKey: false };
  const outKey = big(prevScript.subarray(2, 34));
  return { ...base, commitsToOutputKey: q[0] === outKey && Number(q[1] & 1n) === parity };
}

/** Compact-size prefix, exported for tests that build scripts. */
export { compactSize };

/** Builds a minimal push for `data`, for tests and fixtures. */
export function pushData(data: Uint8Array): Uint8Array {
  const n = data.length;
  let head: number[];
  if (n < OP.OP_PUSHDATA1) head = [n];
  else if (n <= 0xff) head = [OP.OP_PUSHDATA1, n];
  else if (n <= 0xffff) head = [OP.OP_PUSHDATA2, n & 0xff, n >> 8];
  else head = [OP.OP_PUSHDATA4, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
  const out = new Uint8Array(head.length + n);
  out.set(head, 0);
  out.set(data, head.length);
  return out;
}

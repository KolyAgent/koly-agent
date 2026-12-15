import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { instructions, OP, reversedHex, tapscriptOf, type Tx } from "./btc.ts";

// Ord inscription envelopes, parsed the way ord parses them (ord/src/inscriptions/envelope.rs, tag.rs):
//
//   OP_FALSE OP_IF "ord" <tag> <value> <tag> <value> ... OP_0 <body push> <body push> ... OP_ENDIF
//
// Every input's tapscript is searched; each envelope found gets the next index in the transaction, which is the
// `i<n>` of its inscription id. A script that fails to parse yields no envelopes for that input, as in ord.

export const TAG = {
  contentType: 1,
  pointer: 2,
  parent: 3,
  metadata: 5,
  metaprotocol: 7,
  contentEncoding: 9,
  delegate: 11,
  rune: 13,
  note: 15,
  properties: 17,
  propertyEncoding: 19,
} as const;

export interface RawEnvelope {
  input: number;
  /** Position among the envelopes of the same input. */
  offset: number;
  payload: Uint8Array[];
  /** An OP_1..OP_16 or OP_1NEGATE was used as a push. */
  pushnum: boolean;
  /** The envelope followed a false start (OP_FALSE OP_FALSE OP_IF ...). */
  stutter: boolean;
}

export interface Inscription {
  /** Index in the reveal transaction: the `n` of `<txid>i<n>`. */
  index: number;
  input: number;
  offset: number;
  /** Null when the envelope has no body tag at all. */
  body: Uint8Array | null;
  /** How many pushes the body was split across. */
  bodyPushes: number;
  contentType: string | null;
  contentEncoding: string | null;
  /** Pointer to the sat offset in the outputs that receives the inscription. */
  pointer: bigint | null;
  parents: string[];
  /** Parent values that are not valid inscription ids, as hex. */
  invalidParents: string[];
  delegate: string | null;
  metadata: Uint8Array | null;
  metaprotocol: string | null;
  properties: Uint8Array | null;
  /** Tag 19: how the properties are compressed ("br" is the only one ord accepts). */
  propertyEncoding: Uint8Array | null;
  /** Tag 13: the rune this inscription names, as raw little-endian bytes. */
  rune: Uint8Array | null;
  duplicateField: boolean;
  incompleteField: boolean;
  unrecognizedEvenField: boolean;
  /** Tags that ord does not know, odd or even. */
  unknownTags: number[];
  /** Tag 66 is present: ord leaves the inscription unbound on purpose. */
  unboundTag: boolean;
  pushnum: boolean;
  stutter: boolean;
}

function eq(a: Uint8Array, b: readonly number[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

const ORD = [0x6f, 0x72, 0x64];

function envelopesFromTapscript(script: Uint8Array, input: number): RawEnvelope[] {
  const out: RawEnvelope[] = [];
  const it = instructions(script);
  // A one-instruction lookahead, like Peekable in ord.
  let peeked: ReturnType<typeof it.next> | null = null;
  const next = () => {
    if (peeked) {
      const p = peeked;
      peeked = null;
      return p;
    }
    return it.next();
  };
  const peek = () => (peeked ??= it.next());
  const isEmptyPush = (r: ReturnType<typeof it.next>) => !r.done && r.value.kind === "push" && r.value.data.length === 0;

  let stuttered = false;
  for (;;) {
    const r = next();
    if (r.done) return out;
    if (r.value.kind === "error") throw new Error("invalid script");
    if (!(r.value.kind === "push" && r.value.data.length === 0)) continue;

    // OP_FALSE seen; try OP_IF "ord".
    let p = peek();
    if (!p.done && p.value.kind === "error") throw new Error("invalid script");
    if (!(!p.done && p.value.kind === "op" && p.value.op === OP.OP_IF)) {
      stuttered = isEmptyPush(p);
      continue;
    }
    next();
    p = peek();
    if (!p.done && p.value.kind === "error") throw new Error("invalid script");
    if (!(!p.done && p.value.kind === "push" && eq(p.value.data, ORD))) {
      stuttered = isEmptyPush(p);
      continue;
    }
    next();

    const payload: Uint8Array[] = [];
    let pushnum = false;
    let done = false;
    for (;;) {
      const x = next();
      if (x.done) return out; // unterminated: no envelope, and nothing after it
      const v = x.value;
      if (v.kind === "error") throw new Error("invalid script");
      if (v.kind === "push") {
        payload.push(v.data);
        continue;
      }
      if (v.op === OP.OP_ENDIF) {
        done = true;
        break;
      }
      if (v.op === OP.OP_1NEGATE) {
        pushnum = true;
        payload.push(Uint8Array.of(0x81));
        continue;
      }
      if (v.op >= OP.OP_1 && v.op <= OP.OP_16) {
        pushnum = true;
        payload.push(Uint8Array.of(v.op - OP.OP_1 + 1));
        continue;
      }
      break; // any other opcode: not an envelope
    }
    if (done) out.push({ input, offset: out.length, payload, pushnum, stutter: stuttered });
    else stuttered = false; // as in ord, a found envelope leaves the flag alone; a failed one clears it
  }
}

/** All raw envelopes of a transaction, in inscription-index order. */
export function rawEnvelopes(tx: Tx): RawEnvelope[] {
  const all: RawEnvelope[] = [];
  tx.inputs.forEach((input, i) => {
    const ts = tapscriptOf(input.witness);
    if (!ts) return;
    try {
      all.push(...envelopesFromTapscript(ts.script, i));
    } catch {
      // ord drops every envelope of an input whose script does not parse
    }
  });
  return all;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** ord's binary inscription id: 32-byte txid (internal order) then the index, little-endian, trailing zeros trimmed. */
export function decodeInscriptionIdField(v: Uint8Array): string | null {
  if (v.length < 32 || v.length > 36) return null;
  const idx = v.subarray(32);
  if (idx.length > 0 && idx[idx.length - 1] === 0) return null;
  let n = 0;
  for (let i = idx.length - 1; i >= 0; i--) n = n * 256 + idx[i]!;
  return `${reversedHex(v.subarray(0, 32))}i${n}`;
}

function pointerValue(v: Uint8Array): bigint | null {
  if (v.subarray(8).some((b) => b !== 0)) return null;
  let n = 0n;
  for (let i = Math.min(8, v.length) - 1; i >= 0; i--) n = (n << 8n) | BigInt(v[i]!);
  return n;
}

const utf8 = (b: Uint8Array | null) => (b === null ? null : new TextDecoder("utf-8", { fatal: false }).decode(b));

export function parseEnvelope(raw: RawEnvelope, index: number): Inscription {
  const pl = raw.payload;
  let bodyAt = -1;
  for (let i = 0; i < pl.length; i += 2) {
    if (pl[i]!.length === 0) {
      bodyAt = i;
      break;
    }
  }
  const fieldEnd = bodyAt === -1 ? pl.length : bodyAt;
  // Keys are byte strings in ord; a tag is normally one byte. Keep the hex of the key to stay exact.
  const fields = new Map<string, Uint8Array[]>();
  let incompleteField = false;
  for (let i = 0; i < fieldEnd; i += 2) {
    if (i + 1 >= fieldEnd) {
      incompleteField = true;
      break;
    }
    const key = Buffer.from(pl[i]!).toString("hex");
    const list = fields.get(key) ?? [];
    list.push(pl[i + 1]!);
    fields.set(key, list);
  }
  const duplicateField = [...fields.values()].some((v) => v.length > 1);
  const keyOf = (tag: number) => tag.toString(16).padStart(2, "0");

  const take = (tag: number): Uint8Array | null => {
    const k = keyOf(tag);
    const list = fields.get(k);
    if (!list || list.length === 0) return null;
    const v = list.shift()!;
    if (list.length === 0) fields.delete(k);
    return v;
  };
  const takeChunked = (tag: number): Uint8Array | null => {
    const k = keyOf(tag);
    const list = fields.get(k);
    fields.delete(k);
    return list && list.length ? concat(list) : null;
  };
  const takeArray = (tag: number): Uint8Array[] => {
    const k = keyOf(tag);
    const list = fields.get(k) ?? [];
    fields.delete(k);
    return list;
  };

  const contentEncoding = take(TAG.contentEncoding);
  const contentType = take(TAG.contentType);
  const delegate = take(TAG.delegate);
  const metadata = takeChunked(TAG.metadata);
  const metaprotocol = take(TAG.metaprotocol);
  const parentsRaw = takeArray(TAG.parent);
  const pointer = take(TAG.pointer);
  const properties = takeChunked(TAG.properties);
  const propertyEncoding = take(TAG.propertyEncoding);
  const rune = take(TAG.rune);

  const leftover = [...fields.keys()].map((k) => Buffer.from(k, "hex"));
  const unrecognizedEvenField = leftover.some((k) => k.length > 0 && k[0]! % 2 === 0);
  // 66 (unbound) and 255 (no-op) are defined by ord but carry no value it reads.
  const unknownTags = leftover.filter((k) => k.length === 1 && !Object.values(TAG).includes(k[0]! as never) && k[0] !== 66 && k[0] !== 255).map((k) => k[0]!);
  const unboundTag = leftover.some((k) => k.length === 1 && k[0] === 66);

  const parents: string[] = [];
  const invalidParents: string[] = [];
  for (const p of parentsRaw) {
    const id = decodeInscriptionIdField(p);
    if (id) parents.push(id);
    else invalidParents.push(Buffer.from(p).toString("hex"));
  }

  const bodyParts = bodyAt === -1 ? [] : pl.slice(bodyAt + 1);
  return {
    index,
    input: raw.input,
    offset: raw.offset,
    body: bodyAt === -1 ? null : concat(bodyParts),
    bodyPushes: bodyParts.length,
    contentType: utf8(contentType),
    contentEncoding: utf8(contentEncoding),
    pointer: pointer === null ? null : pointerValue(pointer),
    parents,
    invalidParents,
    delegate: delegate === null ? null : decodeInscriptionIdField(delegate),
    metadata,
    metaprotocol: utf8(metaprotocol),
    properties,
    propertyEncoding,
    rune,
    duplicateField,
    incompleteField,
    unrecognizedEvenField,
    unknownTags,
    unboundTag,
    pushnum: raw.pushnum,
    stutter: raw.stutter,
  };
}

export function inscriptionsOf(tx: Tx): Inscription[] {
  return rawEnvelopes(tx).map((e, i) => parseEnvelope(e, i));
}

/** Parses `<64 hex>i<n>`; a bare txid means index 0. */
export function parseInscriptionId(s: string): { txid: string; index: number } | null {
  const m = /^([0-9a-fA-F]{64})(?:i(\d{1,6}))?$/.exec(s.trim());
  if (!m) return null;
  return { txid: m[1]!.toLowerCase(), index: m[2] === undefined ? 0 : Number(m[2]) };
}

/** Plain-words list of what is unusual about an envelope. Before the jubilee (block 824,544) these made it "cursed". */
export function anomalies(ins: Inscription): string[] {
  const a: string[] = [];
  if (ins.input !== 0) a.push(`The envelope is in input ${ins.input}, not input 0.`);
  if (ins.offset !== 0) a.push(`It is envelope ${ins.offset} of its input, not the first.`);
  if (ins.pointer !== null) a.push(`It sets a pointer (tag 2) to sat ${ins.pointer} of the outputs.`);
  if (ins.duplicateField) a.push("A field appears more than once.");
  if (ins.incompleteField) a.push("A field tag has no value.");
  if (ins.unboundTag) a.push("It sets tag 66, which tells ord to leave the inscription unbound (on no sat).");
  else if (ins.unrecognizedEvenField) a.push("It has an unrecognized even tag, which ord treats as a reason not to bind the inscription to a sat normally.");
  if (ins.pushnum) a.push("It uses OP_1..OP_16 or OP_1NEGATE as data pushes.");
  if (ins.stutter) a.push("It follows a false start (a repeated OP_FALSE).");
  if (ins.invalidParents.length) a.push(`${ins.invalidParents.length} parent value(s) are not valid inscription ids and are ignored.`);
  if (ins.unknownTags.length) a.push(`Tags ord does not define: ${ins.unknownTags.join(", ")}.`);
  return a;
}

export type Decoded = { ok: true; bytes: Uint8Array } | { ok: false; reason: string };

/**
 * Undoes the content encoding (br, gzip, deflate), with an output cap so a small compressed body cannot expand into
 * gigabytes. Identity or no encoding returns the body as is.
 */
export function decodeBody(body: Uint8Array, encoding: string | null, maxOut: number): Decoded {
  const enc = (encoding ?? "").trim().toLowerCase();
  if (enc === "" || enc === "identity") return { ok: true, bytes: body };
  try {
    const opts = { maxOutputLength: maxOut };
    if (enc === "br") return { ok: true, bytes: new Uint8Array(brotliDecompressSync(body, opts)) };
    if (enc === "gzip" || enc === "x-gzip") return { ok: true, bytes: new Uint8Array(gunzipSync(body, opts)) };
    if (enc === "deflate") return { ok: true, bytes: new Uint8Array(inflateSync(body, opts)) };
  } catch (e) {
    const msg = (e as Error).message ?? "";
    return { ok: false, reason: /maxOutputLength|buffer/i.test(msg) ? `decoded size exceeds ${maxOut} bytes` : `${enc} data does not decode` };
  }
  return { ok: false, reason: `unknown content encoding "${enc.slice(0, 40)}"` };
}

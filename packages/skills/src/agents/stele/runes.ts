import { instructions, OP, type Tx } from "./btc.ts";

// Runestones, decoded the way ord decodes them (crates/ordinals/src/runestone.rs and friends): the first output
// whose script is OP_RETURN OP_13 carries a payload of LEB128 integers, read as tag/value pairs until tag 0 (the
// body), after which come edicts, four integers each. Anything malformed makes the runestone a cenotaph; this
// module reports the flaw instead of throwing.

export const U128_MAX = (1n << 128n) - 1n;
const U64_MAX = (1n << 64n) - 1n;
const U32_MAX = (1n << 32n) - 1n;

export const MAX_DIVISIBILITY = 38n;
export const MAX_SPACERS = 0b00000111_11111111_11111111_11111111n;
export const COMMIT_CONFIRMATIONS = 6;
export const FIRST_RUNE_HEIGHT = 840_000;
const HALVING = 210_000;
const UNLOCKED = 12;
const UNLOCK_INTERVAL = HALVING / 12; // 17,500 blocks
export const RESERVED = 6402364363415443603228541259936211926n;

const STEPS = [
  0n, 26n, 702n, 18278n, 475254n, 12356630n, 321272406n, 8353082582n, 217180147158n, 5646683826134n, 146813779479510n,
  3817158266467286n, 99246114928149462n, 2580398988131886038n, 67090373691429037014n, 1744349715977154962390n,
  45353092615406029022166n, 1179180408000556754576342n, 30658690608014475618984918n, 797125955808376366093607894n,
  20725274851017785518433805270n, 538857146126462423479278937046n, 14010285799288023010461252363222n,
  364267430781488598271992561443798n, 9470953200318703555071806597538774n, 246244783208286292431866971536008150n,
  6402364363415443603228541259936211926n, 166461473448801533683942072758341510102n,
];

export const TAG = {
  body: 0n,
  divisibility: 1n,
  flags: 2n,
  spacers: 3n,
  rune: 4n,
  symbol: 5n,
  premine: 6n,
  cap: 8n,
  amount: 10n,
  heightStart: 12n,
  heightEnd: 14n,
  offsetStart: 16n,
  offsetEnd: 18n,
  mint: 20n,
  pointer: 22n,
  cenotaph: 126n,
  nop: 127n,
} as const;

const FLAG = { etching: 1n << 0n, terms: 1n << 1n, turbo: 1n << 2n } as const;

export type Flaw =
  | "edict-output"
  | "edict-rune-id"
  | "invalid-script"
  | "opcode"
  | "supply-overflow"
  | "trailing-integers"
  | "truncated-field"
  | "unrecognized-even-tag"
  | "unrecognized-flag"
  | "varint";

export const FLAW_TEXT: Record<Flaw, string> = {
  "edict-output": "an edict names an output past the end of the transaction",
  "edict-rune-id": "an edict has an invalid rune id",
  "invalid-script": "the OP_RETURN script does not parse",
  opcode: "the OP_RETURN script contains an opcode that is not a data push",
  "supply-overflow": "premine + cap × amount overflows 128 bits",
  "trailing-integers": "the edict list ends with an incomplete edict",
  "truncated-field": "a tag has no value",
  "unrecognized-even-tag": "the runestone has an even tag this version of the protocol does not know",
  "unrecognized-flag": "the flags field has a bit set that the protocol does not define",
  varint: "an integer in the payload is not valid LEB128 (unterminated, too long or over 128 bits)",
};

// ---------------------------------------------------------------------------------------------------------------
// Varints

export type VarintResult = { ok: true; value: bigint; length: number } | { ok: false; error: "overlong" | "overflow" | "unterminated" };

/** LEB128 as ord reads it: 7 bits per byte, low first, at most 19 bytes, and the value must fit in 128 bits. */
export function decodeVarint(buf: Uint8Array, start = 0): VarintResult {
  let n = 0n;
  for (let i = 0; start + i < buf.length; i++) {
    if (i > 18) return { ok: false, error: "overlong" };
    const byte = buf[start + i]!;
    const value = BigInt(byte & 0x7f);
    if (i === 18 && (value & 0b0111_1100n) !== 0n) return { ok: false, error: "overflow" };
    n |= value << BigInt(7 * i);
    if ((byte & 0x80) === 0) return { ok: true, value: n, length: i + 1 };
  }
  return { ok: false, error: "unterminated" };
}

export function encodeVarint(n: bigint): number[] {
  const out: number[] = [];
  while (n >> 7n > 0n) {
    out.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  out.push(Number(n));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Names

/** The rune's letters from its integer (modified base-26: 0 = A, 25 = Z, 26 = AA, ...). */
export function runeName(n: bigint): string {
  if (n === U128_MAX) return "BCGDENLQRQWDSLRUGSNLBTMFIJAV";
  let x = n + 1n;
  let s = "";
  while (x > 0n) {
    s = String.fromCharCode(65 + Number((x - 1n) % 26n)) + s;
    x = (x - 1n) / 26n;
  }
  return s;
}

export function runeFromName(name: string): bigint | null {
  let x = 0n;
  const letters = name.replace(/[•.]/g, "");
  if (!/^[A-Z]{1,28}$/.test(letters)) return null;
  for (let i = 0; i < letters.length; i++) {
    if (i > 0) x += 1n;
    x = x * 26n + BigInt(letters.charCodeAt(i) - 65);
    if (x > U128_MAX) return null;
  }
  return x;
}

/** Inserts "•" after letter i wherever bit i of `spacers` is set (never after the last letter). */
export function spacedName(name: string, spacers: bigint): string {
  let out = "";
  for (let i = 0; i < name.length; i++) {
    out += name[i];
    if (i < name.length - 1 && (spacers & (1n << BigInt(i))) !== 0n) out += "•";
  }
  return out;
}

/** Spacer bits that point at or past the last letter, which ord ignores when it displays the name. */
export function trailingSpacerBits(name: string, spacers: bigint): boolean {
  return spacers >> BigInt(Math.max(0, name.length - 1)) !== 0n;
}

/** The shortest names allowed at a height: 13 letters at block 840,000, one letter fewer every 17,500 blocks. */
export function minimumAtHeight(height: number): bigint {
  const offset = height + 1;
  const start = FIRST_RUNE_HEIGHT;
  const end = start + HALVING;
  if (offset < start) return STEPS[UNLOCKED]!;
  if (offset >= end) return 0n;
  const progress = offset - start;
  const length = UNLOCKED - Math.floor(progress / UNLOCK_INTERVAL);
  const hi = STEPS[length]!;
  const lo = STEPS[length - 1]!;
  const remainder = BigInt(progress % UNLOCK_INTERVAL);
  return hi - ((hi - lo) * remainder) / BigInt(UNLOCK_INTERVAL);
}

/** The first block in which a name may be etched; null for reserved names. */
export function unlockHeight(n: bigint): number | null {
  if (n >= RESERVED) return null;
  if (n >= STEPS[UNLOCKED]!) return 0;
  const i = STEPS.findIndex((s) => n < s);
  const start = STEPS[i]!;
  const end = i > 0 ? STEPS[i - 1]! : 0n;
  const interval = start - end;
  const progress = start - n;
  return FIRST_RUNE_HEIGHT + (UNLOCKED - i) * UNLOCK_INTERVAL + Number((progress * BigInt(UNLOCK_INTERVAL) - 1n) / interval);
}

export function reservedRune(block: number, tx: number): bigint {
  return RESERVED + ((BigInt(block) << 32n) | BigInt(tx));
}

/** The bytes an etching's commit script must push: the rune integer, little-endian, trailing zero bytes trimmed. */
export function commitment(n: bigint): Uint8Array {
  const bytes: number[] = [];
  let x = n;
  while (x > 0n) {
    bytes.push(Number(x & 0xffn));
    x >>= 8n;
  }
  return Uint8Array.from(bytes);
}

/** A u128 amount as a decimal string with `divisibility` decimal places, trailing zeros trimmed. */
export function formatAmount(v: bigint, divisibility: number): string {
  if (divisibility === 0) return v.toString();
  const s = v.toString().padStart(divisibility + 1, "0");
  const int = s.slice(0, s.length - divisibility);
  const frac = s.slice(s.length - divisibility).replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}

// ---------------------------------------------------------------------------------------------------------------
// Runestones

export interface RuneId {
  block: bigint;
  tx: bigint;
}

export interface Edict {
  id: RuneId;
  amount: bigint;
  output: number;
}

export interface Terms {
  amount: bigint | null;
  cap: bigint | null;
  heightStart: bigint | null;
  heightEnd: bigint | null;
  offsetStart: bigint | null;
  offsetEnd: bigint | null;
}

export interface Etching {
  divisibility: number | null;
  premine: bigint | null;
  rune: bigint | null;
  spacers: bigint | null;
  symbol: string | null;
  terms: Terms | null;
  turbo: boolean;
}

export interface Artifact {
  /** Output index of the OP_RETURN that carries the runestone. */
  vout: number;
  payload: Uint8Array;
  cenotaph: boolean;
  flaw: Flaw | null;
  edicts: Edict[];
  /** On a cenotaph, only the rune name survives (the rune is created with no supply). */
  etching: Etching | null;
  mint: RuneId | null;
  pointer: number | null;
  /** Tags left over after decoding (odd ones are ignored; even ones make a cenotaph). */
  unknownTags: string[];
  integers: bigint[];
}

function findPayload(tx: Tx): { vout: number; payload: Uint8Array; flaw: Flaw | null } | null {
  for (let v = 0; v < tx.outputs.length; v++) {
    const it = instructions(tx.outputs[v]!.script);
    const a = it.next();
    if (a.done || a.value.kind !== "op" || a.value.op !== OP.OP_RETURN) continue;
    const b = it.next();
    if (b.done || b.value.kind !== "op" || b.value.op !== OP.OP_13) continue;
    const parts: Uint8Array[] = [];
    for (const ins of it) {
      if (ins.kind === "error") return { vout: v, payload: new Uint8Array(), flaw: "invalid-script" };
      if (ins.kind === "op") return { vout: v, payload: new Uint8Array(), flaw: "opcode" };
      parts.push(ins.data);
    }
    return { vout: v, payload: Uint8Array.from(Buffer.concat(parts)), flaw: null };
  }
  return null;
}

const emptyArtifact = (vout: number, payload: Uint8Array, flaw: Flaw, integers: bigint[] = []): Artifact => ({
  vout,
  payload,
  cenotaph: true,
  flaw,
  edicts: [],
  etching: null,
  mint: null,
  pointer: null,
  unknownTags: [],
  integers,
});

/** The runestone of a transaction, or null if it has none. Never throws on malformed data. */
export function decipher(tx: Tx): Artifact | null {
  const found = findPayload(tx);
  if (!found) return null;
  const { vout, payload } = found;
  if (found.flaw) return emptyArtifact(vout, payload, found.flaw);

  const integers: bigint[] = [];
  for (let i = 0; i < payload.length; ) {
    const r = decodeVarint(payload, i);
    if (!r.ok) return emptyArtifact(vout, payload, "varint", integers);
    integers.push(r.value);
    i += r.length;
  }

  // Message::from_integers
  let flaw: Flaw | null = null;
  const setFlaw = (f: Flaw) => (flaw ??= f);
  const edicts: Edict[] = [];
  const fields = new Map<bigint, bigint[]>();
  for (let i = 0; i < integers.length; i += 2) {
    const tag = integers[i]!;
    if (tag === TAG.body) {
      let id: RuneId = { block: 0n, tx: 0n };
      for (let j = i + 1; j < integers.length; j += 4) {
        if (j + 4 > integers.length) {
          setFlaw("trailing-integers");
          break;
        }
        const [db, dt, amount, output] = [integers[j]!, integers[j + 1]!, integers[j + 2]!, integers[j + 3]!];
        const next = nextId(id, db, dt);
        if (!next) {
          setFlaw("edict-rune-id");
          break;
        }
        if (output > U32_MAX || output > BigInt(tx.outputs.length)) {
          setFlaw("edict-output");
          break;
        }
        id = next;
        edicts.push({ id: next, amount, output: Number(output) });
      }
      break;
    }
    const value = integers[i + 1];
    if (value === undefined) {
      setFlaw("truncated-field");
      break;
    }
    const list = fields.get(tag) ?? [];
    list.push(value);
    fields.set(tag, list);
  }

  // Tag::take: read N values; if `fn` rejects them they stay in place.
  function take<T>(tag: bigint, n: number, fn: (v: bigint[]) => T | null): T | null {
    const list = fields.get(tag);
    if (!list || list.length < n) return null;
    const value = fn(list.slice(0, n));
    if (value === null) return null;
    list.splice(0, n);
    if (list.length === 0) fields.delete(tag);
    return value;
  }
  const u64 = (v: bigint) => (v <= U64_MAX ? v : null);

  let flags = take(TAG.flags, 1, ([f]) => f!) ?? 0n;
  const takeFlag = (mask: bigint) => {
    const set = (flags & mask) !== 0n;
    flags &= ~mask;
    return set;
  };

  let etching: Etching | null = null;
  if (takeFlag(FLAG.etching)) {
    const divisibility = take(TAG.divisibility, 1, ([d]) => (d! <= MAX_DIVISIBILITY ? Number(d) : null));
    const premine = take(TAG.premine, 1, ([p]) => p!);
    const rune = take(TAG.rune, 1, ([r]) => r!);
    const spacers = take(TAG.spacers, 1, ([s]) => (s! <= MAX_SPACERS ? s! : null));
    const symbol = take(TAG.symbol, 1, ([c]) => (c! <= 0x10ffffn && !(c! >= 0xd800n && c! <= 0xdfffn) ? String.fromCodePoint(Number(c)) : null));
    let terms: Terms | null = null;
    if (takeFlag(FLAG.terms)) {
      terms = {
        cap: take(TAG.cap, 1, ([c]) => c!),
        heightStart: take(TAG.heightStart, 1, ([h]) => u64(h!)),
        heightEnd: take(TAG.heightEnd, 1, ([h]) => u64(h!)),
        amount: take(TAG.amount, 1, ([a]) => a!),
        offsetStart: take(TAG.offsetStart, 1, ([o]) => u64(o!)),
        offsetEnd: take(TAG.offsetEnd, 1, ([o]) => u64(o!)),
      };
    }
    const turbo = takeFlag(FLAG.turbo);
    etching = { divisibility, premine, rune, spacers, symbol, terms, turbo };
  }

  const mint = take(TAG.mint, 2, ([b, t]) => {
    if (b! > U64_MAX || t! > U32_MAX) return null;
    if (b === 0n && t! > 0n) return null;
    return { block: b!, tx: t! };
  });
  const pointer = take(TAG.pointer, 1, ([p]) => (p! <= U32_MAX && p! < BigInt(tx.outputs.length) ? Number(p) : null));

  if (etching && supplyOf(etching) === null) setFlaw("supply-overflow");
  if (flags !== 0n) setFlaw("unrecognized-flag");
  if ([...fields.keys()].some((t) => t % 2n === 0n)) setFlaw("unrecognized-even-tag");
  const unknownTags = [...fields.keys()].map((t) => t.toString());

  if (flaw) {
    return {
      vout,
      payload,
      cenotaph: true,
      flaw,
      edicts: [],
      etching: etching ? { divisibility: null, premine: null, rune: etching.rune, spacers: null, symbol: null, terms: null, turbo: false } : null,
      mint,
      pointer: null,
      unknownTags,
      integers,
    };
  }
  return { vout, payload, cenotaph: false, flaw: null, edicts, etching, mint, pointer, unknownTags, integers };
}

function nextId(prev: RuneId, block: bigint, tx: bigint): RuneId | null {
  if (block > U64_MAX) return null;
  const b = prev.block + block;
  if (b > U64_MAX) return null;
  let t: bigint;
  if (block === 0n) {
    t = prev.tx + tx;
    if (tx > U32_MAX || t > U32_MAX) return null;
  } else {
    if (tx > U32_MAX) return null;
    t = tx;
  }
  if (b === 0n && t > 0n) return null;
  return { block: b, tx: t };
}

/** premine + cap × amount, or null if it overflows u128. */
export function supplyOf(e: Etching): bigint | null {
  const premine = e.premine ?? 0n;
  const cap = e.terms?.cap ?? 0n;
  const amount = e.terms?.amount ?? 0n;
  const minted = cap * amount;
  if (minted > U128_MAX) return null;
  const total = premine + minted;
  return total > U128_MAX ? null : total;
}

/** Mint window from the terms, as ord computes it: relative offsets count from the etching block. */
export function mintWindow(terms: Terms, etchBlock: number | null): { start: bigint | null; end: bigint | null } {
  const rel = (o: bigint | null) => (o === null || etchBlock === null ? null : BigInt(etchBlock) + o);
  const rs = rel(terms.offsetStart);
  const re = rel(terms.offsetEnd);
  const as = terms.heightStart;
  const ae = terms.heightEnd;
  const start = rs !== null && as !== null ? (rs > as ? rs : as) : (rs ?? as);
  const end = re !== null && ae !== null ? (re < ae ? re : ae) : (re ?? ae);
  return { start, end };
}

export const idString = (id: RuneId) => `${id.block}:${id.tx}`;

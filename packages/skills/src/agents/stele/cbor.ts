// A small CBOR decoder (RFC 8949) for inscription metadata (tag 5) and properties (tag 17). It reads untrusted bytes,
// so it caps nesting depth, item count and string sizes, and never throws: a problem comes back as `error`.
//
// Values are turned into JSON-safe data: integers beyond 2^53 and bignums (tags 2 and 3) become decimal strings,
// byte strings become { bytes: <hex> }, other tags become { tag, value }, undefined becomes null, and maps keep text
// keys as object keys (other keys are written as their JSON text, the way ord shows them as plain terms).

export type CborValue = null | boolean | number | string | CborValue[] | { [k: string]: CborValue };

export interface CborResult {
  ok: boolean;
  value: CborValue | null;
  /** Bytes after the first complete item; CBOR metadata is one item, so these are a problem. */
  trailingBytes: number;
  /** An indefinite-length item was used; ord's properties field does not allow them. */
  indefinite: boolean;
  /** Tags seen (other than bignums), e.g. 37 for a UUID. */
  tags: number[];
  error: string | null;
}

const MAX_DEPTH = 24;
const MAX_ITEMS = 20_000;

class Fail extends Error {}

const BREAK = Symbol("break");

export function decodeCbor(b: Uint8Array): CborResult {
  let pos = 0;
  let items = 0;
  let indefinite = false;
  const tags = new Set<number>();

  const need = (n: number) => {
    if (n < 0 || pos + n > b.length) throw new Fail("the CBOR data is cut short");
  };
  const u8 = () => {
    need(1);
    return b[pos++]!;
  };
  /** The argument of a head byte; null means indefinite length (additional info 31). */
  const arg = (info: number): bigint | null => {
    if (info < 24) return BigInt(info);
    if (info === 24) return BigInt(u8());
    if (info === 25 || info === 26 || info === 27) {
      const n = info === 25 ? 2 : info === 26 ? 4 : 8;
      need(n);
      let v = 0n;
      for (let i = 0; i < n; i++) v = (v << 8n) | BigInt(b[pos + i]!);
      pos += n;
      return v;
    }
    if (info === 31) return null;
    throw new Fail(`reserved additional information ${info}`);
  };
  const num = (v: bigint): number | string => (v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString());
  const len = (v: bigint): number => {
    if (v > BigInt(b.length - pos)) throw new Fail("a length runs past the end of the data");
    return Number(v);
  };

  const halfFloat = (h: number): number => {
    const e = (h >> 10) & 0x1f;
    const m = h & 0x3ff;
    const s = h & 0x8000 ? -1 : 1;
    if (e === 0) return s * m * 2 ** -24;
    if (e === 31) return m ? NaN : s * Infinity;
    return s * (1 + m / 1024) * 2 ** (e - 15);
  };
  const jsonSafe = (x: number): CborValue => (Number.isFinite(x) ? x : String(x));

  function chunks(major: number): Uint8Array {
    // Indefinite-length byte or text string: definite chunks of the same major type until 0xff.
    indefinite = true;
    const parts: Uint8Array[] = [];
    for (;;) {
      need(1);
      if (b[pos] === 0xff) {
        pos++;
        break;
      }
      const head = u8();
      if (head >> 5 !== major) throw new Fail("an indefinite string holds a chunk of another type");
      const n = arg(head & 0x1f);
      if (n === null) throw new Fail("an indefinite string holds an indefinite chunk");
      const l = len(n);
      parts.push(b.subarray(pos, pos + l));
      pos += l;
    }
    return Uint8Array.from(Buffer.concat(parts));
  }

  function item(depth: number): CborValue | typeof BREAK {
    if (depth > MAX_DEPTH) throw new Fail(`nested more than ${MAX_DEPTH} levels deep`);
    if (++items > MAX_ITEMS) throw new Fail(`more than ${MAX_ITEMS} items`);
    const head = u8();
    const major = head >> 5;
    const info = head & 0x1f;
    switch (major) {
      case 0: {
        const v = arg(info);
        if (v === null) throw new Fail("an integer cannot have indefinite length");
        return num(v);
      }
      case 1: {
        const v = arg(info);
        if (v === null) throw new Fail("an integer cannot have indefinite length");
        const n = -1n - v;
        return n >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(n) : n.toString();
      }
      case 2: {
        const v = arg(info);
        if (v === null) return { bytes: Buffer.from(chunks(2)).toString("hex") };
        const l = len(v);
        const out = { bytes: Buffer.from(b.subarray(pos, pos + l)).toString("hex") };
        pos += l;
        return out;
      }
      case 3: {
        const v = arg(info);
        const raw = v === null ? chunks(3) : b.subarray(pos, pos + len(v));
        if (v !== null) pos += raw.length;
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(raw);
        } catch {
          throw new Fail("a text string is not valid UTF-8");
        }
      }
      case 4: {
        const v = arg(info);
        const out: CborValue[] = [];
        if (v === null) {
          indefinite = true;
          for (;;) {
            const x = item(depth + 1);
            if (x === BREAK) break;
            out.push(x);
          }
        } else {
          const n = len(v);
          for (let i = 0; i < n; i++) {
            const x = item(depth + 1);
            if (x === BREAK) throw new Fail("a break code inside a definite-length array");
            out.push(x);
          }
        }
        return out;
      }
      case 5: {
        const v = arg(info);
        const out: { [k: string]: CborValue } = {};
        const pair = (): boolean => {
          const k = item(depth + 1);
          if (k === BREAK) return false;
          const val = item(depth + 1);
          if (val === BREAK) throw new Fail("a map key has no value");
          const key = typeof k === "string" ? k : JSON.stringify(k);
          if (Object.hasOwn(out, key)) throw new Fail(`the map key ${key.slice(0, 40)} appears twice`);
          out[key] = val;
          return true;
        };
        if (v === null) {
          indefinite = true;
          while (pair());
        } else {
          const n = len(v);
          for (let i = 0; i < n; i++) if (!pair()) throw new Fail("a break code inside a definite-length map");
        }
        return out;
      }
      case 6: {
        const t = arg(info);
        if (t === null) throw new Fail("a tag cannot have indefinite length");
        const inner = item(depth + 1);
        if (inner === BREAK) throw new Fail("a tag has no content");
        // Bignums: tag 2 (positive) and 3 (negative) over a byte string.
        if ((t === 2n || t === 3n) && inner && typeof inner === "object" && !Array.isArray(inner) && typeof inner.bytes === "string") {
          const v = BigInt(`0x${inner.bytes || "0"}`);
          return (t === 2n ? v : -1n - v).toString();
        }
        tags.add(Number(t));
        return { tag: num(t), value: inner };
      }
      default: {
        // major 7: simple values and floats
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        if (info === 24) {
          u8();
          return null;
        }
        if (info === 25) {
          need(2);
          const h = (b[pos]! << 8) | b[pos + 1]!;
          pos += 2;
          return jsonSafe(halfFloat(h));
        }
        if (info === 26 || info === 27) {
          const n = info === 26 ? 4 : 8;
          need(n);
          const dv = new DataView(b.buffer, b.byteOffset + pos, n);
          pos += n;
          return jsonSafe(n === 4 ? dv.getFloat32(0) : dv.getFloat64(0));
        }
        if (info === 31) return BREAK;
        if (info < 20) return null; // unassigned simple values
        throw new Fail(`reserved simple value ${info}`);
      }
    }
  }

  try {
    if (b.length === 0) throw new Fail("the CBOR data is empty");
    const v = item(0);
    if (v === BREAK) throw new Fail("the data starts with a break code");
    return { ok: true, value: v, trailingBytes: b.length - pos, indefinite, tags: [...tags], error: null };
  } catch (e) {
    return { ok: false, value: null, trailingBytes: 0, indefinite, tags: [...tags], error: e instanceof Fail ? e.message : "the CBOR data does not decode" };
  }
}


/** A short, bounded copy of a decoded value for output: long strings and big containers are cut. */
export function clipCbor(v: CborValue, budget = { items: 200 }, depth = 0): CborValue {
  if (budget.items-- <= 0) return "…";
  if (typeof v === "string") return v.length > 300 ? `${v.slice(0, 300)}…` : v;
  if (v === null || typeof v !== "object") return v;
  if (depth > 6) return "…";
  if (Array.isArray(v)) {
    const out = v.slice(0, 50).map((x) => clipCbor(x, budget, depth + 1));
    if (v.length > 50) out.push(`… ${v.length - 50} more`);
    return out;
  }
  const out: { [k: string]: CborValue } = {};
  const entries = Object.entries(v);
  for (const [k, x] of entries.slice(0, 60)) out[k.slice(0, 120)] = clipCbor(x, budget, depth + 1);
  if (entries.length > 60) out["…"] = `${entries.length - 60} more keys`;
  return out;
}

import { brotliDecompressSync } from "node:zlib";
import { scriptType, type Tx } from "./btc.ts";
import { clipCbor, decodeCbor, type CborValue } from "./cbor.ts";
import { decodeInscriptionIdField, type Inscription } from "./envelope.ts";
import type { FormatId } from "./formats.ts";

// Facts about one inscription that follow from ord's rules and the reveal transaction alone, without an ord index:
// its curse reasons and what the jubilee made of them, whether it is bound to a sat, where its sat goes (the initial
// satpoint), whether the declared content type matches the bytes, and the decoded metadata and properties.
// Sources: ord's inscription_updater.rs (curses, unbound), tag.rs, media.rs, docs.ordinals.com.

export const JUBILEE_HEIGHT = 824_544;
/** ord's wallet sends each new inscription to an output of this many sats unless told otherwise. */
export const ORD_TARGET_POSTAGE = 10_000;
/** Bitcoin Core relays no transaction heavier than this (MAX_STANDARD_TX_WEIGHT); a heavier one was sent to a miner directly. */
export const MAX_STANDARD_TX_WEIGHT = 400_000;

// ---------------------------------------------------------------------------------------------------------------
// Curses and the jubilee

export type CurseReason =
  | "unrecognized-even-field"
  | "duplicate-field"
  | "incomplete-field"
  | "not-in-first-input"
  | "not-at-offset-zero"
  | "pointer"
  | "pushnum"
  | "stutter";

export const CURSE_TEXT: Record<CurseReason, string> = {
  "unrecognized-even-field": "it has an even tag ord does not know",
  "duplicate-field": "a field appears more than once, which ord also counts when metadata or properties are split over several pushes",
  "incomplete-field": "a field tag has no value",
  "not-in-first-input": "its envelope is not in input 0",
  "not-at-offset-zero": "it is not the first envelope of its input",
  pointer: "it sets a pointer (tag 2)",
  pushnum: "it uses OP_1..OP_16 or OP_1NEGATE as data pushes",
  stutter: "its envelope follows a false start",
};

/** ord's curse reasons in ord's order (the first is the one ord records). Reinscription needs an index and is not included. */
export function curseReasons(ins: Inscription): CurseReason[] {
  const r: CurseReason[] = [];
  if (ins.unrecognizedEvenField) r.push("unrecognized-even-field");
  if (ins.duplicateField) r.push("duplicate-field");
  if (ins.incompleteField) r.push("incomplete-field");
  if (ins.input !== 0) r.push("not-in-first-input");
  if (ins.offset !== 0) r.push("not-at-offset-zero");
  if (ins.pointer !== null) r.push("pointer");
  if (ins.pushnum) r.push("pushnum");
  if (ins.stutter) r.push("stutter");
  return r;
}

export interface Charm {
  /** blessed: no curse reason; cursed: a reason, revealed before the jubilee (negative number); vindicated: a reason, at or after it. */
  status: "blessed" | "cursed" | "vindicated";
  reasons: CurseReason[];
  numberSign: "positive" | "negative";
  explanation: string;
}

export function charmOf(ins: Inscription, height: number | null): Charm {
  const reasons = curseReasons(ins);
  const h = height ?? Infinity;
  if (!reasons.length)
    return { status: "blessed", reasons, numberSign: "positive", explanation: "No curse reason: ord gives it a positive number, unless its sat already carried an inscription (a reinscription), which needs an index to tell." };
  const why = reasons.map((r) => CURSE_TEXT[r]).join("; ");
  if (h < JUBILEE_HEIGHT) return { status: "cursed", reasons, numberSign: "negative", explanation: `Cursed: ${why}. Revealed before the jubilee at block ${JUBILEE_HEIGHT}, so ord numbers it below zero.` };
  return { status: "vindicated", reasons, numberSign: "positive", explanation: `Would have been cursed (${why}), but it was revealed at or after the jubilee at block ${JUBILEE_HEIGHT}, so ord numbers it normally and marks it vindicated.` };
}

// ---------------------------------------------------------------------------------------------------------------
// Where the inscription's sat goes

export interface Satpoint {
  /** Offset of the inscribed sat in the transaction's flow of sats (inputs in order). */
  flowOffset: string;
  /** The pointer was used (it was below the total output value). */
  pointerUsed: boolean;
  /** "output": lands in an output; "fee": the sat is spent to the miner and ord places it in the coinbase. */
  lands: "output" | "fee";
  output: number | null;
  offsetInOutput: string | null;
  satpoint: string | null;
  outputType: string | null;
  /** The value of the output that receives it, in sats. */
  postageSats: number | null;
}

/**
 * The initial satpoint, as ord assigns it: the first sat of the envelope's input, or the pointer's sat if the pointer
 * is below the total output value. Needs the value of every input before the envelope's one.
 */
export function initialSatpoint(tx: Tx, ins: Inscription, inputValues: bigint[]): Satpoint {
  let before = 0n;
  for (let i = 0; i < ins.input; i++) before += inputValues[i]!;
  const totalOut = tx.outputs.reduce((s, o) => s + o.value, 0n);
  const pointerUsed = ins.pointer !== null && ins.pointer < totalOut;
  const flow = pointerUsed ? ins.pointer! : before;
  let start = 0n;
  for (let v = 0; v < tx.outputs.length; v++) {
    const o = tx.outputs[v]!;
    if (flow < start + o.value) {
      return {
        flowOffset: flow.toString(),
        pointerUsed,
        lands: "output",
        output: v,
        offsetInOutput: (flow - start).toString(),
        satpoint: `${tx.txid}:${v}:${flow - start}`,
        outputType: scriptType(o.script),
        postageSats: Number(o.value),
      };
    }
    start += o.value;
  }
  return { flowOffset: flow.toString(), pointerUsed, lands: "fee", output: null, offsetInOutput: null, satpoint: null, outputType: null, postageSats: null };
}

// ---------------------------------------------------------------------------------------------------------------
// Content type against the bytes

/** Content types in ord's media table (src/inscriptions/media.rs); ord previews these. */
export const ORD_MEDIA_TYPES = new Set([
  "application/cbor", "application/json", "application/octet-stream", "application/pdf", "application/pgp-signature", "application/protobuf",
  "application/x-bittorrent", "application/x-javascript", "application/yaml", "audio/flac", "audio/mpeg", "audio/ogg", "audio/ogg;codecs=opus",
  "audio/wav", "font/otf", "font/ttf", "font/woff", "font/woff2", "image/apng", "image/avif", "image/gif", "image/jpeg", "image/jxl", "image/png",
  "image/svg+xml", "image/webp", "model/gltf+json", "model/gltf-binary", "model/stl", "text/css", "text/html", "text/html;charset=utf-8",
  "text/javascript", "text/markdown", "text/markdown;charset=utf-8", "text/plain", "text/plain;charset=utf-8", "text/x-python", "video/mp4", "video/webm",
]);

const EXPECTED: Record<string, FormatId[]> = {
  "image/png": ["png"],
  "image/apng": ["png"],
  "image/jpeg": ["jpeg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "application/pdf": ["pdf"],
  "application/json": ["json"],
  "model/gltf+json": ["json"],
};

export interface TypeCheck {
  declared: string | null;
  knownToOrd: boolean;
  sniffed: FormatId;
  /** False when the declared type promises a format the bytes are not. Null when it cannot be told from magic bytes. */
  matches: boolean | null;
  note: string | null;
}

export function checkContentType(declared: string | null, sniffed: FormatId): TypeCheck {
  const norm = (declared ?? "").trim().toLowerCase().replace(/\s*;\s*/g, ";");
  const base = norm.split(";")[0]!;
  const knownToOrd = ORD_MEDIA_TYPES.has(norm) || ORD_MEDIA_TYPES.has(base);
  let matches: boolean | null = null;
  let note: string | null = null;
  const want = EXPECTED[base];
  if (want) {
    matches = want.includes(sniffed);
    if (!matches) note = `Declared ${base}, but the bytes look like ${sniffed === "unknown" ? "no format Stele recognizes" : sniffed}.`;
  } else if (base.startsWith("text/") || base === "image/svg+xml" || base.endsWith("javascript")) {
    matches = sniffed === "text" || sniffed === "json";
    if (!matches) note = `Declared ${base}, a text type, but the bytes are not UTF-8 text (they look like ${sniffed}).`;
  }
  if (!declared) note = "No content type: ord serves the bytes without one.";
  else if (!knownToOrd && !note) note = `ord's media table does not list ${base}; ord serves it but shows no preview.`;
  return { declared, knownToOrd, sniffed, matches, note };
}

// ---------------------------------------------------------------------------------------------------------------
// Metadata (tag 5) and properties (tags 17 and 19)

export interface MetadataFacts {
  bytes: number;
  encoding: "CBOR";
  decoded: CborValue | null;
  /** Top-level keys when the metadata is a map. */
  keys: string[] | null;
  /** A title-like value, if a top-level "name" or "title" key holds a string. */
  name: string | null;
  error: string | null;
  firstBytesHex: string;
}

export function metadataFacts(raw: Uint8Array): MetadataFacts {
  const r = decodeCbor(raw);
  const v = r.value;
  const isMap = !!v && typeof v === "object" && !Array.isArray(v);
  const keys = isMap ? Object.keys(v as object).slice(0, 60) : null;
  const m = v as Record<string, CborValue>;
  const name = isMap ? ([m.name, m.title, m.Name, m.Title].find((x) => typeof x === "string") as string | undefined) ?? null : null;
  let error = r.error;
  if (r.ok && r.trailingBytes) error = `${r.trailingBytes} bytes follow the first CBOR item`;
  return { bytes: raw.length, encoding: "CBOR", decoded: r.ok ? clipCbor(v!) : null, keys, name: name ? name.slice(0, 200) : null, error, firstBytesHex: Buffer.from(raw.subarray(0, 64)).toString("hex") };
}

export interface PropertiesFacts {
  bytes: number;
  encoding: string | null;
  /** Gallery items (key 0), as inscription ids. */
  gallery: string[];
  galleryItems: number;
  title: string | null;
  traits: Record<string, CborValue> | null;
  /** ord ignores properties that are compressed with anything but br, inflate past 4 MB or 30:1, or use indefinite lengths. */
  ignoredByOrd: string | null;
  error: string | null;
}

const PROPS_MAX = 4_000_000;

export function propertiesFacts(raw: Uint8Array, encoding: Uint8Array | null): PropertiesFacts {
  const enc = encoding ? new TextDecoder().decode(encoding) : null;
  const base: PropertiesFacts = { bytes: raw.length, encoding: enc, gallery: [], galleryItems: 0, title: null, traits: null, ignoredByOrd: null, error: null };
  let bytes = raw;
  if (enc !== null) {
    if (enc !== "br") return { ...base, ignoredByOrd: `property encoding "${enc.slice(0, 20)}" is not br` };
    try {
      bytes = new Uint8Array(brotliDecompressSync(raw, { maxOutputLength: PROPS_MAX }));
    } catch {
      return { ...base, ignoredByOrd: "the brotli data does not decode within 4,000,000 bytes" };
    }
    if (bytes.length > raw.length * 30) return { ...base, ignoredByOrd: "it decompresses more than 30:1" };
  }
  const r = decodeCbor(bytes);
  if (!r.ok) return { ...base, error: r.error };
  const v = r.value as Record<string, CborValue>;
  if (!v || typeof v !== "object" || Array.isArray(v)) return { ...base, error: "properties are not a CBOR map" };
  const out = { ...base, ignoredByOrd: r.indefinite ? "it uses indefinite-length CBOR, which ord does not accept in properties" : null };
  const packed = v["2"] && typeof v["2"] === "object" && !Array.isArray(v["2"]) ? ((v["2"] as { bytes?: unknown }).bytes as string | undefined) : undefined;
  const items = Array.isArray(v["0"]) ? v["0"] : [];
  out.galleryItems = items.length;
  items.slice(0, 100).forEach((it, i) => {
    if (!it || typeof it !== "object" || Array.isArray(it)) return;
    const o = it as Record<string, CborValue>;
    const idBytes = o["0"] && typeof o["0"] === "object" && !Array.isArray(o["0"]) ? ((o["0"] as { bytes?: unknown }).bytes as string | undefined) : undefined;
    let id: string | null = null;
    if (idBytes) id = decodeInscriptionIdField(Uint8Array.from(Buffer.from(idBytes, "hex")));
    else if (packed && packed.length >= (i + 1) * 64) {
      const txid = Buffer.from(packed.slice(i * 64, (i + 1) * 64), "hex").reverse().toString("hex");
      id = `${txid}i${typeof o["2"] === "number" ? o["2"] : 0}`;
    }
    if (id) out.gallery.push(id);
  });
  const attrs = v["1"] && typeof v["1"] === "object" && !Array.isArray(v["1"]) ? (v["1"] as Record<string, CborValue>) : null;
  if (attrs) {
    if (typeof attrs["0"] === "string") out.title = attrs["0"].slice(0, 200);
    if (attrs["1"] && typeof attrs["1"] === "object" && !Array.isArray(attrs["1"])) out.traits = clipCbor(attrs["1"]) as Record<string, CborValue>;
  }
  return out;
}

/** Tags with a meaning in ord beyond the ones the envelope parser takes: 66 unbinds the inscription; 15 and 255 are no-ops. */
export function specialTags(ins: Inscription): string[] {
  const out: string[] = [];
  if (ins.unboundTag) out.push("Tag 66 is set: ord leaves the inscription unbound (not on any sat) on purpose.");
  return out;
}


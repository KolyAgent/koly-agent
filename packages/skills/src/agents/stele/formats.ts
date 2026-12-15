// File formats Stele can recognize in reassembled on-chain files, and the model formats whose parameter count it
// can read: safetensors (JSON header), GGUF (binary header) and ORDW v2 (the weights format of the "Ordinance"
// inscriptions that carry the Brok model, from their inscribed SPEC.txt, section 3). Everything here reads untrusted
// bytes, so every length is checked against the buffer and every count is capped before it is used.

export type FormatId = "safetensors" | "gguf" | "ordw" | "onnx" | "pytorch-zip" | "zip" | "gzip" | "pickle" | "png" | "jpeg" | "gif" | "webp" | "pdf" | "json" | "text" | "unknown";

export interface ModelInfo {
  format: FormatId;
  /** Exact count of weights read from the header, when the format allows it. */
  parameterCount: number | null;
  /** Why the count could not be read, when it could not. */
  parameterNote: string | null;
  tensorCount: number | null;
  dtypes: Record<string, number> | null;
  /** Header facts: version, architecture, dimensions. */
  header: Record<string, unknown>;
  /** Problems found while checking the header against the file. */
  problems: string[];
  /** Byte offset where the tensor data starts, for the formats whose layout is read. */
  dataStart?: number | null;
  /** Checks that the bytes really are weights, not a renamed or padded file. Null for files that are not read as a model. */
  sanity?: WeightsSanity | null;
}

export interface WeightsSanity {
  dataBytes: number;
  /** Stored bits per parameter: tensor data bits over the parameter count. */
  bitsPerParameter: number | null;
  /** Shannon entropy of the tensor data, in bits per byte (0 to 8). Trained weights are high; text is about 4 to 5. */
  byteEntropy: number;
  zeroByteShare: number;
  /** Share of bytes that are printable ASCII, tab or newline. */
  textByteShare: number;
  /** Red flags; empty when the data looks like weights. */
  findings: string[];
  looksLikeWeights: boolean;
}

/** Below this many bits per byte the tensor data is text-like or repetitive, not trained weights. */
export const ENTROPY_TEXT_LIKE = 5.0;
/** Below this the data is mostly one repeated byte (padding). */
export const ENTROPY_PADDING = 2.0;
/** Above this share of printable ASCII, the "tensor data" is text. */
export const TEXT_SHARE_MAX = 0.95;

export function byteStats(b: Uint8Array): { entropy: number; zeroShare: number; textShare: number } {
  if (b.length === 0) return { entropy: 0, zeroShare: 0, textShare: 0 };
  const counts = new Float64Array(256);
  for (let i = 0; i < b.length; i++) counts[b[i]!]!++;
  let h = 0;
  let text = 0;
  for (let v = 0; v < 256; v++) {
    const c = counts[v]!;
    if (!c) continue;
    const p = c / b.length;
    h -= p * Math.log2(p);
    if (v === 9 || v === 10 || v === 13 || (v >= 32 && v < 127)) text += c;
  }
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { entropy: r(h), zeroShare: r(counts[0]! / b.length), textShare: r(text / b.length) };
}

/** Sanity of the tensor data region: entropy, zero and text shares, and bits per parameter. */
export function weightsSanity(b: Uint8Array, info: ModelInfo): WeightsSanity | null {
  if (info.parameterCount === null || info.dataStart == null || info.dataStart > b.length) return null;
  const data = b.subarray(info.dataStart);
  const st = byteStats(data);
  const findings: string[] = [];
  const bpp = info.parameterCount > 0 ? Math.round(((data.length * 8) / info.parameterCount) * 1000) / 1000 : null;
  if (data.length === 0) findings.push("the file has a header but no tensor data");
  else if (st.entropy < ENTROPY_PADDING) findings.push(`the tensor data has ${st.entropy} bits of entropy per byte: it is mostly one repeated byte, padding rather than trained weights`);
  else if (st.textShare > TEXT_SHARE_MAX) findings.push(`${Math.round(st.textShare * 100)}% of the tensor data is printable text: a renamed or padded file, not weights`);
  else if (st.entropy < ENTROPY_TEXT_LIKE) findings.push(`the tensor data has ${st.entropy} bits of entropy per byte, low for trained weights (text is about 4 to 5)`);
  if (st.zeroShare > 0.5 && data.length > 0) findings.push(`${Math.round(st.zeroShare * 100)}% of the tensor bytes are zero`);
  if (bpp !== null && info.format === "ordw" && (bpp < 1 || bpp > 16)) findings.push(`${bpp} stored bits per parameter is outside what ORDW's 1-to-15-bit codes allow`);
  return { dataBytes: data.length, bitsPerParameter: bpp, byteEntropy: st.entropy, zeroByteShare: st.zeroShare, textByteShare: st.textShare, findings, looksLikeWeights: findings.length === 0 };
}

const ascii = (b: Uint8Array, start: number, n: number) => String.fromCharCode(...b.subarray(start, start + n));

function u32(b: Uint8Array, o: number): number {
  return (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
}

function u64(b: Uint8Array, o: number): bigint {
  return BigInt(u32(b, o)) | (BigInt(u32(b, o + 4)) << 32n);
}

function f32(b: Uint8Array, o: number): number {
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getFloat32(o, true);
}

export function sniff(b: Uint8Array): FormatId {
  if (b.length >= 4 && ascii(b, 0, 4) === "GGUF") return "gguf";
  if (b.length >= 4 && ascii(b, 0, 4) === "ORDW") return "ordw";
  if (b.length >= 10) {
    const n = u64(b, 0);
    if (n > 1n && n <= BigInt(b.length - 8) && b[8] === 0x7b /* { */) return "safetensors";
  }
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
    const head = ascii(b, 0, Math.min(b.length, 4096));
    return head.includes("data.pkl") ? "pytorch-zip" : "zip";
  }
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) return "gzip";
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG") return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 6 && ascii(b, 0, 4) === "GIF8") return "gif";
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "webp";
  if (b.length >= 5 && ascii(b, 0, 5) === "%PDF-") return "pdf";
  if (b.length >= 2 && b[0] === 0x80 && b[1]! >= 2 && b[1]! <= 5) return "pickle";
  // ONNX ModelProto: field 1 (ir_version, varint) first, and the usual strings near the start.
  if (b.length >= 16 && b[0] === 0x08 && b[1]! < 0x20) {
    const head = ascii(b, 0, Math.min(b.length, 512));
    if (/onnx|pytorch|tf2onnx|skl2onnx|keras2onnx/i.test(head)) return "onnx";
  }
  const textual = textKind(b);
  if (textual) return textual;
  return "unknown";
}

function textKind(b: Uint8Array): "json" | "text" | null {
  const sample = b.subarray(0, Math.min(b.length, 65536));
  if (sample.length === 0 || sample.includes(0)) return null;
  let s: string;
  try {
    s = new TextDecoder("utf-8", { fatal: true }).decode(b.length <= 65536 ? b : sample.subarray(0, lastCharBoundary(sample)));
  } catch {
    return null;
  }
  const t = s.trimStart();
  if ((t.startsWith("{") || t.startsWith("[")) && b.length <= 8_000_000) {
    try {
      JSON.parse(new TextDecoder().decode(b));
      return "json";
    } catch {
      // not JSON after all
    }
  }
  return "text";
}

/** Backs off from the end of a sample to the start of a UTF-8 sequence, so a cut sample still decodes. */
function lastCharBoundary(b: Uint8Array): number {
  let i = b.length;
  for (let k = 0; k < 4 && i > 0; k++) {
    const c = b[i - 1]!;
    if (c < 0x80) return i;
    if (c >= 0xc0) return i - 1;
    i--;
  }
  return i;
}

const notModel = (format: FormatId, note: string): ModelInfo => ({ format, parameterCount: null, parameterNote: note, tensorCount: null, dtypes: null, header: {}, problems: [] });

export function inspectModel(b: Uint8Array): ModelInfo {
  const info = inspectFormat(b);
  if (info.parameterCount !== null) info.sanity = weightsSanity(b, info);
  return info;
}

function inspectFormat(b: Uint8Array): ModelInfo {
  const format = sniff(b);
  switch (format) {
    case "safetensors":
      return safetensors(b);
    case "gguf":
      return gguf(b);
    case "ordw":
      return ordw(b);
    case "onnx":
      return notModel(format, "ONNX is a protobuf graph; counting its weights needs a protobuf decoder and the graph, which this skill does not run.");
    case "pytorch-zip":
      return notModel(format, "A PyTorch checkpoint keeps its tensor shapes inside a pickle; reading them means unpickling, which is unsafe on untrusted data, so it is not done.");
    case "pickle":
      return notModel(format, "A Python pickle can run code when loaded and is never unpickled here; the parameter count cannot be read safely.");
    case "zip":
    case "gzip":
      return notModel(format, "A compressed archive: the parameter count cannot be read without unpacking it, which this skill does not do.");
    default:
      return notModel(format, "Not a model format this skill can read (safetensors, GGUF, ORDW), so the parameter count cannot be read.");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// safetensors: u64 header length N, N bytes of JSON {name: {dtype, shape, data_offsets: [begin, end]}}, then data.

const ST_DTYPE_BYTES: Record<string, number> = {
  BOOL: 1, U8: 1, I8: 1, F8_E4M3: 1, F8_E5M2: 1, F8_E8M0: 1, I16: 2, U16: 2, F16: 2, BF16: 2, I32: 4, U32: 4, F32: 4, I64: 8, U64: 8, F64: 8,
};

function safetensors(b: Uint8Array): ModelInfo {
  const problems: string[] = [];
  const n = Number(u64(b, 0));
  if (n > 100_000_000 || 8 + n > b.length) return { ...notModel("safetensors", "The header length runs past the end of the file."), problems: ["header length runs past the end of the file"] };
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(b.subarray(8, 8 + n)));
  } catch {
    return { ...notModel("safetensors", "The JSON header does not parse."), problems: ["header is not valid JSON"] };
  }
  if (typeof header !== "object" || header === null || Array.isArray(header)) return { ...notModel("safetensors", "The header is not a JSON object."), problems: ["header is not an object"] };
  const dataLen = b.length - 8 - n;
  const spans: [number, number, string][] = [];
  let params = 0;
  let tensors = 0;
  let maxEnd = 0;
  const dtypes: Record<string, number> = {};
  const meta = header.__metadata__;
  for (const [name, v] of Object.entries(header)) {
    if (name === "__metadata__") continue;
    const t = v as { dtype?: unknown; shape?: unknown; data_offsets?: unknown };
    if (typeof t !== "object" || t === null || typeof t.dtype !== "string" || !Array.isArray(t.shape) || !Array.isArray(t.data_offsets)) {
      problems.push(`tensor "${name.slice(0, 60)}" has no valid dtype, shape and data_offsets`);
      continue;
    }
    if (!t.shape.every((d) => Number.isSafeInteger(d) && d >= 0)) {
      problems.push(`tensor "${name.slice(0, 60)}" has an invalid shape`);
      continue;
    }
    const count = (t.shape as number[]).reduce((p, d) => p * d, 1);
    tensors++;
    params += count;
    dtypes[t.dtype] = (dtypes[t.dtype] ?? 0) + count;
    const [begin, end] = t.data_offsets as number[];
    if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin! < 0 || end! < begin!) {
      problems.push(`tensor "${name.slice(0, 60)}" has invalid data_offsets`);
      continue;
    }
    maxEnd = Math.max(maxEnd, end!);
    spans.push([begin!, end!, name.slice(0, 60)]);
    const size = ST_DTYPE_BYTES[t.dtype];
    if (size !== undefined && end! - begin! !== count * size) problems.push(`tensor "${name.slice(0, 60)}" holds ${end! - begin!} bytes but its shape and dtype need ${count * size}`);
  }
  // The spec: the byte buffer is entirely indexed, with no holes and no overlaps.
  spans.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let at = 0;
  for (const [begin, end, name] of spans) {
    if (begin > at) problems.push(`${begin - at} bytes before tensor "${name}" are not described by the header (a hole)`);
    else if (begin < at) problems.push(`tensor "${name}" overlaps the tensor before it`);
    at = Math.max(at, end);
  }
  if (meta && typeof meta === "object" && Object.values(meta as object).some((v) => typeof v !== "string")) problems.push("__metadata__ holds values that are not strings, which the spec does not allow");
  if (maxEnd > dataLen) problems.push(`the header points ${maxEnd - dataLen} bytes past the end of the file: pieces are missing or out of order`);
  else if (maxEnd < dataLen) problems.push(`${dataLen - maxEnd} bytes after the last tensor are not described by the header`);
  return {
    format: "safetensors",
    parameterCount: params,
    parameterNote: null,
    tensorCount: tensors,
    dtypes,
    header: { headerBytes: n, metadata: meta && typeof meta === "object" ? clip(meta as Record<string, unknown>) : null },
    problems: problems.slice(0, 20),
    dataStart: 8 + n,
  };
}

function clip(o: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o).slice(0, 30)) out[k.slice(0, 80)] = String(v).slice(0, 200);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// GGUF: "GGUF", u32 version, u64 tensor count, u64 metadata count (u32 counts in version 1), metadata key/values,
// tensor infos (name, n_dims, dims, ggml type, offset), then aligned tensor data.

const GGML_TYPES: Record<number, { name: string; block: number; bytes: number }> = {
  0: { name: "F32", block: 1, bytes: 4 },
  1: { name: "F16", block: 1, bytes: 2 },
  2: { name: "Q4_0", block: 32, bytes: 18 },
  3: { name: "Q4_1", block: 32, bytes: 20 },
  6: { name: "Q5_0", block: 32, bytes: 22 },
  7: { name: "Q5_1", block: 32, bytes: 24 },
  8: { name: "Q8_0", block: 32, bytes: 34 },
  9: { name: "Q8_1", block: 32, bytes: 36 },
  10: { name: "Q2_K", block: 256, bytes: 84 },
  11: { name: "Q3_K", block: 256, bytes: 110 },
  12: { name: "Q4_K", block: 256, bytes: 144 },
  13: { name: "Q5_K", block: 256, bytes: 176 },
  14: { name: "Q6_K", block: 256, bytes: 210 },
  15: { name: "Q8_K", block: 256, bytes: 292 },
  24: { name: "I8", block: 1, bytes: 1 },
  25: { name: "I16", block: 1, bytes: 2 },
  26: { name: "I32", block: 1, bytes: 4 },
  27: { name: "I64", block: 1, bytes: 8 },
  28: { name: "F64", block: 1, bytes: 8 },
  30: { name: "BF16", block: 1, bytes: 2 },
};

class GgufReader {
  pos = 0;
  readonly b: Uint8Array;
  readonly v1: boolean;
  constructor(b: Uint8Array, v1: boolean) {
    this.b = b;
    this.v1 = v1;
  }
  need(n: number) {
    if (this.pos + n > this.b.length) throw new Error("truncated");
  }
  u32() {
    this.need(4);
    const v = u32(this.b, this.pos);
    this.pos += 4;
    return v;
  }
  u64() {
    this.need(8);
    const v = u64(this.b, this.pos);
    this.pos += 8;
    return v;
  }
  count(): number {
    const v = this.v1 ? BigInt(this.u32()) : this.u64();
    if (v > BigInt(this.b.length)) throw new Error("count larger than the file");
    return Number(v);
  }
  str(): string {
    const n = this.count();
    this.need(n);
    const s = new TextDecoder("utf-8", { fatal: false }).decode(this.b.subarray(this.pos, this.pos + n));
    this.pos += n;
    return s;
  }
  value(type: number, depth = 0): unknown {
    const fixed: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
    if (type in fixed) {
      const n = fixed[type]!;
      this.need(n);
      const dv = new DataView(this.b.buffer, this.b.byteOffset + this.pos, n);
      this.pos += n;
      switch (type) {
        case 0: return dv.getUint8(0);
        case 1: return dv.getInt8(0);
        case 2: return dv.getUint16(0, true);
        case 3: return dv.getInt16(0, true);
        case 4: return dv.getUint32(0, true);
        case 5: return dv.getInt32(0, true);
        case 6: return dv.getFloat32(0, true);
        case 7: return dv.getUint8(0) !== 0;
        case 10: return dv.getBigUint64(0, true);
        case 11: return dv.getBigInt64(0, true);
        default: return dv.getFloat64(0, true);
      }
    }
    if (type === 8) return this.str();
    if (type === 9) {
      if (depth > 2) throw new Error("arrays nested too deep");
      const inner = this.u32();
      const n = this.count();
      // Keep only a few items (vocabularies hold tens of thousands); skip the rest.
      const kept: unknown[] = [];
      for (let i = 0; i < n; i++) {
        const v = this.value(inner, depth + 1);
        if (i < 8) kept.push(v);
      }
      return { arrayOf: n, first: kept };
    }
    throw new Error(`unknown metadata type ${type}`);
  }
}

const INTERESTING = /^(general\.(architecture|name|basename|size_label|parameter_count|file_type|quantization_version|alignment|license|finetune|version)|[a-z0-9_]+\.(context_length|embedding_length|block_count|feed_forward_length|attention\.head_count|attention\.head_count_kv|vocab_size|expert_count)|tokenizer\.ggml\.model)$/;

function gguf(b: Uint8Array): ModelInfo {
  const problems: string[] = [];
  const version = b.length >= 8 ? u32(b, 4) : 0;
  const r = new GgufReader(b, version === 1);
  r.pos = 8;
  const header: Record<string, unknown> = { version };
  if (version < 1 || version > 3) problems.push(`GGUF version ${version}; versions 1 to 3 exist`);
  try {
    const tensorCount = r.count();
    const kvCount = r.count();
    header.metadataCount = kvCount;
    const meta: Record<string, unknown> = {};
    let alignment = 32;
    for (let i = 0; i < kvCount; i++) {
      const key = r.str();
      const type = r.u32();
      const v = r.value(type);
      if (key === "general.alignment" && typeof v === "number" && v > 0 && v <= 65536) alignment = v;
      if (INTERESTING.test(key) && Object.keys(meta).length < 40) meta[key.slice(0, 80)] = typeof v === "bigint" ? v.toString() : typeof v === "string" ? v.slice(0, 200) : v;
    }
    header.metadata = meta;
    let params = 0;
    const dtypes: Record<string, number> = {};
    let dataNeeded = 0;
    let sizesKnown = true;
    let misaligned = 0;
    for (let i = 0; i < tensorCount; i++) {
      r.str();
      const nd = r.u32();
      if (nd > 8) throw new Error("a tensor has more than 8 dimensions");
      if (nd > 4) problems.push("a tensor has more than 4 dimensions, which GGUF does not allow");
      let count = 1;
      for (let d = 0; d < nd; d++) count *= Number(r.u64());
      const type = r.u32();
      const offset = Number(r.u64());
      if (offset % alignment !== 0) misaligned++;
      params += count;
      const t = GGML_TYPES[type];
      const name = t?.name ?? `type ${type}`;
      dtypes[name] = (dtypes[name] ?? 0) + count;
      if (t) dataNeeded = Math.max(dataNeeded, offset + Math.ceil(count / t.block) * t.bytes);
      else sizesKnown = false;
    }
    const dataStart = Math.ceil(r.pos / alignment) * alignment;
    header.alignment = alignment;
    if (misaligned) problems.push(`${misaligned} tensor offset(s) are not multiples of the ${alignment}-byte alignment`);
    header.tensorDataStart = dataStart;
    if (sizesKnown && dataStart + dataNeeded > b.length) problems.push(`the tensors need ${dataStart + dataNeeded - b.length} bytes more than the file has: pieces are missing or out of order`);
    const declared = meta["general.parameter_count"];
    if (declared !== undefined && String(declared) !== String(params)) problems.push(`general.parameter_count says ${declared}, the tensor shapes add up to ${params}`);
    return { format: "gguf", parameterCount: params, parameterNote: null, tensorCount, dtypes, header, problems: problems.slice(0, 20), dataStart };
  } catch (e) {
    return { format: "gguf", parameterCount: null, parameterNote: `The GGUF header could not be read to the end (${(e as Error).message}); the file is cut short or out of order.`, tensorCount: null, dtypes: null, header, problems: ["header does not parse"] };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// ORDW v2 (Ordinance SPEC.txt section 3): a 40-byte header (D, F, L, H, V, T, norm_eps, rope_theta), then
// tok_embedding [V, D], L layers of (attn_norm [D], wq wk wv wo [D, D], ffn_norm [D], w1 [F, D], w2 [D, F],
// w3 [F, D]) and final_norm [D]. Norms are raw float32; matrices are prefix-coded: f32 step, u32 zero, u32 S,
// S code lengths, u32 B, B bytes of codes. The file ends with the last tensor.

function ordw(b: Uint8Array): ModelInfo {
  const problems: string[] = [];
  if (b.length < 40) return { ...notModel("ordw", "The ORDW header is cut short."), problems: ["header is cut short"] };
  const version = u32(b, 4);
  const [D, F, L, H, V, T] = [8, 12, 16, 20, 24, 28].map((o) => u32(b, o)) as [number, number, number, number, number, number];
  const header = { version, dim: D, hiddenDim: F, layers: L, heads: H, vocabSize: V, seqLen: T, normEps: Number(f32(b, 32).toPrecision(7)), ropeTheta: Number(f32(b, 36).toPrecision(7)) };
  if (version !== 2) return { ...notModel("ordw", `ORDW version ${version}; only version 2 is described by the inscribed spec.`), header };
  if (!D || !F || !L || !H || !V || D % H !== 0 || (D / H) % 2 !== 0 || D > 65536 || F > 262144 || L > 1024 || V > 1_000_000) {
    return { ...notModel("ordw", "The ORDW header's dimensions are not valid (H must divide D, and D / H must be even)."), header, problems: ["invalid dimensions"] };
  }
  const params = V * D + L * (2 * D + 4 * D * D + 3 * F * D) + D;
  const matrices = 1 + 7 * L;

  // Walk the tensors to check the file really holds them, back to back, and ends with the last one.
  let pos = 40;
  let nonFinite = 0;
  let badSteps = 0;
  const accounting: string[] = [];
  let codeBytes = 0;
  const floats = (n: number) => {
    if (pos + 4 * n > b.length) throw new Error("cut short inside a norm vector");
    for (let i = 0; i < n; i++) if (!Number.isFinite(f32(b, pos + 4 * i))) nonFinite++;
    pos += 4 * n;
  };
  // A matrix [r, c] stores r·c codes; with code lengths from min to max bits its codes need between
  // ceil(r·c·min / 8) and ceil(r·c·max / 8) bytes. A B outside that range cannot be this matrix.
  const matrix = (name: string, rows: number, cols: number) => {
    if (pos + 12 > b.length) throw new Error("cut short inside a matrix header");
    const step = f32(b, pos);
    if (!Number.isFinite(step) || step <= 0) badSteps++;
    const zero = u32(b, pos + 4);
    const S = u32(b, pos + 8);
    if (S < 1 || S > 255 || zero >= S) throw new Error("a matrix header has an invalid symbol count");
    pos += 12;
    if (pos + S + 4 > b.length) throw new Error("cut short inside a matrix's code lengths");
    let kraft = 0;
    let minLen = 16;
    let maxLen = 0;
    for (let i = 0; i < S; i++) {
      const len = b[pos + i]!;
      if (len > 15) throw new Error("a code length is over 15 bits");
      if (len) {
        kraft += 2 ** -len;
        minLen = Math.min(minLen, len);
        maxLen = Math.max(maxLen, len);
      }
    }
    if (kraft > 1 + 1e-12) throw new Error("a matrix's code lengths ask for more codes than exist");
    pos += S;
    const B = u32(b, pos);
    const n = rows * cols;
    // A one-symbol code (length 1 or 0 for its only symbol) still spends at least one bit per value in this format.
    const lo = Math.ceil((n * Math.max(1, maxLen === 0 ? 1 : minLen)) / 8);
    const hi = Math.ceil((n * Math.max(1, maxLen)) / 8);
    if ((B < lo || B > hi) && accounting.length < 5) accounting.push(`${name} holds ${B} bytes of codes, but ${n} values with ${minLen}-to-${maxLen}-bit codes need ${lo} to ${hi}`);
    codeBytes += B;
    pos += 4 + B;
    if (pos > b.length) throw new Error("cut short inside a matrix's codes");
  };
  try {
    matrix("tok_embedding", V, D);
    for (let l = 0; l < L; l++) {
      floats(D);
      for (const w of ["wq", "wk", "wv", "wo"]) matrix(`layer ${l} ${w}`, D, D);
      floats(D);
      matrix(`layer ${l} w1`, F, D);
      matrix(`layer ${l} w2`, D, F);
      matrix(`layer ${l} w3`, F, D);
    }
    floats(D);
    if (pos !== b.length) problems.push(`${b.length - pos} bytes follow the last tensor; the spec says the file ends with it`);
  } catch (e) {
    problems.push(`the tensors do not fit the file (${(e as Error).message}): pieces are missing or out of order`);
  }
  for (const a of accounting) problems.push(a);
  if (nonFinite) problems.push(`${nonFinite} norm value(s) are NaN or infinite`);
  if (badSteps) problems.push(`${badSteps} matrix step(s) are not finite positive numbers`);
  return {
    format: "ordw",
    parameterCount: params,
    parameterNote: null,
    tensorCount: 1 + 9 * L + 1,
    dtypes: { "prefix-coded int8 grid": V * D + L * (4 * D * D + 3 * F * D), F32: L * 2 * D + D },
    header: { ...header, matrices, codeBytes, codedBitsPerWeight: Math.round(((codeBytes * 8) / (V * D + L * (4 * D * D + 3 * F * D))) * 1000) / 1000 },
    problems,
    dataStart: 40,
  };
}

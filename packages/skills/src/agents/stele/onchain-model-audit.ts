import { createHash } from "node:crypto";
import { z } from "zod";
import { SkillError, type SkillContext, type SkillDef } from "../../types.ts";
import type { Tx } from "./btc.ts";
import { decodeBody, inscriptionsOf, parseInscriptionId, type Inscription } from "./envelope.ts";
import { inspectModel, type FormatId, type ModelInfo } from "./formats.ts";
import { blockFacts, hex, inscriptionIdInput, iso, sentences, sha256Hex } from "./shared.ts";
import { createChain, MAX_TX_BYTES, type Chain, type TxStatus } from "./source.ts";

export const MAX_PIECES = 120;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const sha = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{64}$/, "must be a SHA-256 as 64 hex characters")
  .transform((v) => v.toLowerCase());

const input = z
  .object({
    pieces: z
      .array(inscriptionIdInput)
      .min(1)
      .max(MAX_PIECES)
      .optional()
      .describe(`Inscription ids of the file's pieces, in order (1 to ${MAX_PIECES}). Give this or manifest.`),
    manifest: z
      .object({
        inscriptionId: inscriptionIdInput.describe(
          'The manifest inscription: JSON with files[].name, files[].sha256 and files[].chunks[] of {id, sha256, bytes}, as Ordinance (the Brok model) uses, or an OIP-04 chunk list {"p": "chunks", "iids": [...]}.',
        ),
        file: z.string().trim().min(1).max(200).optional().describe('Name of the file in the manifest, e.g. "model.ordw". Required for a files[] manifest; not used for an OIP-04 chunk list.'),
      })
      .strict()
      .optional()
      .describe("Instead of pieces: read the piece list and the claimed hashes from an on-chain manifest."),
    parent: inscriptionIdInput.optional().describe("Optional parent inscription id that every piece should declare (tag 3)."),
    expectedSha256: sha.optional().describe("Optional SHA-256 the joined file is claimed to have."),
    expectedPieceSha256: z.array(sha).max(MAX_PIECES).optional().describe("Optional SHA-256 of each piece, in order; lets the audit say which piece is wrong or out of place."),
    claimedParams: z.number().int().positive().max(1e15).optional().describe("Optional parameter count the model is claimed to have, e.g. 15700000."),
    fileName: z.string().trim().min(1).max(200).optional().describe('Optional name the file is published under, e.g. "model.safetensors"; its extension is checked against the bytes.'),
  })
  .strict()
  .refine((v) => (v.pieces ? 1 : 0) + (v.manifest ? 1 : 0) === 1, "give either pieces or manifest, not both")
  .refine((v) => !v.expectedPieceSha256 || !v.pieces || v.expectedPieceSha256.length === v.pieces.length, "expectedPieceSha256 must have one hash per piece");

type Input = z.output<typeof input>;

interface Plan {
  pieces: string[];
  expectedSha256: string | null;
  expectedPieceSha256: (string | null)[] | null;
  expectedPieceBytes: (number | null)[] | null;
  claimedParams: number | null;
  claimsFrom: string;
  manifestNote: string | null;
  fileName: string | null;
  /** Model facts the manifest states, to check against the file's own header. */
  manifestModel: { bytes: number | null; config: Record<string, number> | null } | null;
}

const isSha = (v: unknown): v is string => typeof v === "string" && /^[0-9a-fA-F]{64}$/.test(v);

async function planFromManifest(chain: Chain, m: { inscriptionId: string; file?: string | undefined }, inp: Input): Promise<Plan> {
  const { txid, index } = parseInscriptionId(m.inscriptionId)!;
  const { tx } = await chain.tx(txid);
  const ins = inscriptionsOf(tx)[index];
  if (!ins?.body) throw new SkillError("not_found", `${m.inscriptionId} is not an inscription with a body.`);
  const decoded = decodeBody(ins.body, ins.contentEncoding, MAX_MANIFEST_BYTES);
  if (!decoded.ok) throw new SkillError("invalid_input", `The manifest's body does not decode: ${decoded.reason}.`);
  let doc: unknown;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded.bytes));
  } catch {
    throw new SkillError("invalid_input", `${m.inscriptionId} is not a JSON manifest.`);
  }
  // OIP-04 (draft): {"p": "chunks", "v": 1, "mt": "<type of the whole file>", "iids": [<inscription ids in order>]}.
  const o4 = doc as { p?: unknown; iids?: unknown; mt?: unknown };
  if (o4 && o4.p === "chunks" && Array.isArray(o4.iids)) {
    if (o4.iids.length === 0 || o4.iids.length > MAX_PIECES) throw new SkillError("invalid_input", `The chunk list has ${o4.iids.length} pieces; this skill reads 1 to ${MAX_PIECES}.`);
    const pieces = o4.iids.map((x) => {
      const p = typeof x === "string" ? parseInscriptionId(x) : null;
      if (!p) throw new SkillError("invalid_input", "A chunk in the OIP-04 list is not a valid inscription id.");
      return `${p.txid}i${p.index}`;
    });
    const mt = typeof o4.mt === "string" ? o4.mt.slice(0, 80) : null;
    return {
      pieces,
      expectedSha256: inp.expectedSha256 ?? null,
      expectedPieceSha256: null,
      expectedPieceBytes: null,
      claimedParams: inp.claimedParams ?? null,
      claimsFrom: `OIP-04 chunk list ${m.inscriptionId}`,
      manifestNote: `Piece list read from the OIP-04 chunk list ${m.inscriptionId}${mt ? ` (whole-file type ${mt})` : ""}; OIP-04 carries no hashes, so order is checked only through the file's structure.`,
      fileName: inp.fileName ?? null,
      manifestModel: null,
    };
  }
  const files = (doc as { files?: unknown })?.files;
  if (!Array.isArray(files)) throw new SkillError("invalid_input", 'The manifest has no files list (files[]) and is not an OIP-04 chunk list ({"p": "chunks", "iids": [...]}).');
  if (!m.file) throw new SkillError("invalid_input", "This manifest lists files; give manifest.file to say which one to audit.");
  const entry = files.find((f) => f && typeof f === "object" && (f as { name?: unknown }).name === m.file) as { sha256?: unknown; chunks?: unknown; bytes?: unknown } | undefined;
  if (!entry) {
    const names = files.map((f) => (f as { name?: unknown })?.name).filter((n) => typeof n === "string").slice(0, 12);
    throw new SkillError("not_found", `The manifest lists no file named "${m.file.slice(0, 80)}". It lists: ${names.join(", ")}${files.length > 12 ? ", …" : ""}.`);
  }
  if (!Array.isArray(entry.chunks) || entry.chunks.length === 0) throw new SkillError("invalid_input", `The manifest's entry for "${m.file}" has no chunks.`);
  if (entry.chunks.length > MAX_PIECES) throw new SkillError("invalid_input", `The manifest splits "${m.file}" into ${entry.chunks.length} pieces; this skill reads at most ${MAX_PIECES}.`);
  const pieces: string[] = [];
  const hashes: (string | null)[] = [];
  const sizes: (number | null)[] = [];
  for (const c of entry.chunks as { id?: unknown; sha256?: unknown; bytes?: unknown }[]) {
    const p = typeof c?.id === "string" ? parseInscriptionId(c.id) : null;
    if (!p) throw new SkillError("invalid_input", "A chunk in the manifest has no valid inscription id.");
    pieces.push(`${p.txid}i${p.index}`);
    hashes.push(isSha(c.sha256) ? c.sha256.toLowerCase() : null);
    sizes.push(Number.isSafeInteger(c.bytes) ? (c.bytes as number) : null);
  }
  const model = (doc as { model?: { file?: unknown; params?: unknown; bytes?: unknown; config?: unknown } }).model;
  const forThis = !!model && model.file === m.file;
  const manifestParams = forThis && Number.isSafeInteger(model!.params) ? (model!.params as number) : null;
  let config: Record<string, number> | null = null;
  if (forThis && model!.config && typeof model!.config === "object") {
    config = {};
    for (const [k, v] of Object.entries(model!.config as Record<string, unknown>)) if (typeof v === "number" && Number.isFinite(v)) config[k.slice(0, 40)] = v;
  }
  return {
    pieces,
    expectedSha256: inp.expectedSha256 ?? (isSha(entry.sha256) ? entry.sha256.toLowerCase() : null),
    expectedPieceSha256: hashes.some((h) => h) ? hashes : null,
    expectedPieceBytes: sizes.some((s) => s !== null) ? sizes : null,
    claimedParams: inp.claimedParams ?? manifestParams,
    claimsFrom: `manifest ${m.inscriptionId}`,
    manifestNote: `Piece list, hashes${manifestParams !== null ? " and parameter claim" : ""} read from the on-chain manifest ${m.inscriptionId}.`,
    fileName: inp.fileName ?? m.file,
    manifestModel: forThis ? { bytes: Number.isSafeInteger(model!.bytes) ? (model!.bytes as number) : null, config } : null,
  };
}

/** How far a claim may be off and still be the same number rounded: half a unit of its last non-zero digit. */
export function roundingTolerance(claimed: number): number {
  let tz = 0;
  let n = claimed;
  while (n > 0 && n % 10 === 0) {
    n /= 10;
    tz++;
  }
  return tz === 0 ? 0 : 0.5 * 10 ** tz;
}

type PieceResult = {
  position: number;
  inscriptionId: string;
  status: "ok" | "missing";
  problem: string | null;
  bytes: number | null;
  sha256: string | null;
  contentType: string | null;
  contentEncoding: string | null;
  blockHeight: number | null;
  declaresParent: boolean | null;
  expectedSha256?: string | null;
  matchesExpected?: boolean | null;
  belongsAt?: number[] | null;
};

export async function auditPieces(
  chain: Chain,
  plan: Plan,
  parent: string | null,
): Promise<{ rows: PieceResult[]; bodies: (Uint8Array | null)[]; tip: number }> {
  const txids = [...new Set(plan.pieces.map((p) => parseInscriptionId(p)!.txid))];
  const loaded = new Map<string, { tx: Tx | null; status: TxStatus | null; error: string | null }>();
  const tipP = chain.tipHeight();
  await Promise.all(
    txids.map(async (t) => {
      try {
        const [{ tx }, status] = await Promise.all([chain.tx(t), chain.status(t)]);
        loaded.set(t, { tx, status, error: null });
      } catch (e) {
        if (e instanceof SkillError && e.code === "not_found") loaded.set(t, { tx: null, status: null, error: "transaction not found on mainnet" });
        else throw e;
      }
    }),
  );
  const tip = await tipP;
  const insCache = new Map<string, Inscription[]>();
  const seen = new Map<string, number>();
  const rows: PieceResult[] = [];
  const bodies: (Uint8Array | null)[] = [];
  plan.pieces.forEach((id, i) => {
    const { txid, index } = parseInscriptionId(id)!;
    const base: PieceResult = { position: i + 1, inscriptionId: id, status: "missing", problem: null, bytes: null, sha256: null, contentType: null, contentEncoding: null, blockHeight: null, declaresParent: null };
    const l = loaded.get(txid)!;
    const dup = seen.get(id);
    seen.set(id, i + 1);
    if (!l.tx) {
      rows.push({ ...base, problem: l.error });
      bodies.push(null);
      return;
    }
    let list = insCache.get(txid);
    if (!list) insCache.set(txid, (list = inscriptionsOf(l.tx)));
    const ins = list[index];
    const block = blockFacts(l.status!, tip);
    if (!ins || !ins.body) {
      rows.push({ ...base, blockHeight: block.height, problem: !ins ? `the transaction has ${list.length} envelope(s); there is no i${index}` : "the envelope has no body" });
      bodies.push(null);
      return;
    }
    let body = ins.body;
    let problem: string | null = dup ? `the same inscription is already piece ${dup}` : null;
    if (ins.contentEncoding) {
      const d = decodeBody(ins.body, ins.contentEncoding, MAX_TX_BYTES);
      if (d.ok) body = d.bytes;
      else problem = `content encoding: ${d.reason}`;
    }
    if (!block.confirmed) problem = problem ?? "not confirmed yet";
    rows.push({
      ...base,
      status: "ok",
      problem,
      bytes: body.length,
      sha256: sha256Hex(body),
      contentType: ins.contentType,
      contentEncoding: ins.contentEncoding,
      blockHeight: block.height,
      declaresParent: parent ? ins.parents.includes(parent) : null,
    });
    bodies.push(body);
  });
  return { rows, bodies, tip };
}

async function run(inp: Input, ctx: SkillContext) {
  const pieceCount = inp.pieces?.length ?? MAX_PIECES;
  const chain = createChain(ctx, { maxRequests: Math.min(260, 2 * pieceCount + 12) });
  const plan: Plan = inp.manifest
    ? await planFromManifest(chain, inp.manifest, inp)
    : {
        pieces: inp.pieces!,
        expectedSha256: inp.expectedSha256 ?? null,
        expectedPieceSha256: inp.expectedPieceSha256 ?? null,
        expectedPieceBytes: null,
        claimedParams: inp.claimedParams ?? null,
        claimsFrom: "input",
        manifestNote: null,
        fileName: inp.fileName ?? null,
        manifestModel: null,
      };
  const parent = inp.parent ?? null;
  const { rows, bodies, tip } = await auditPieces(chain, plan, parent);
  const issues: string[] = [];
  const notes: string[] = [];
  if (plan.manifestNote) notes.push(plan.manifestNote);

  // Per-piece hashes: which piece is wrong, and whether a wrong one belongs elsewhere.
  if (plan.expectedPieceSha256) {
    const where = new Map<string, number[]>();
    plan.expectedPieceSha256.forEach((h, i) => h && where.set(h, [...(where.get(h) ?? []), i + 1]));
    for (const r of rows) {
      const exp = plan.expectedPieceSha256[r.position - 1] ?? null;
      r.expectedSha256 = exp;
      r.matchesExpected = exp && r.sha256 ? r.sha256 === exp : null;
      if (r.matchesExpected === false) {
        const at = where.get(r.sha256!) ?? null;
        r.belongsAt = at;
        issues.push(at ? `Piece ${r.position} (${r.inscriptionId}) holds the bytes expected at position ${at.join(" or ")}: the pieces are out of order.` : `Piece ${r.position} (${r.inscriptionId}) does not match its expected SHA-256.`);
      }
    }
  }
  const missing = rows.filter((r) => r.status === "missing");
  for (const r of missing) issues.push(`Piece ${r.position} (${r.inscriptionId}) is missing: ${r.problem}.`);
  for (const r of rows) if (r.status === "ok" && r.problem) issues.push(`Piece ${r.position}: ${r.problem}.`);
  const contentTypes: Record<string, number> = {};
  for (const r of rows) if (r.status === "ok") contentTypes[r.contentType ?? "(none)"] = (contentTypes[r.contentType ?? "(none)"] ?? 0) + 1;
  if (Object.keys(contentTypes).length > 1) issues.push(`The pieces have mixed content types: ${Object.entries(contentTypes).map(([t, n]) => `${t} ×${n}`).join(", ")}.`);
  let parentCheck = null;
  if (parent) {
    const without = rows.filter((r) => r.status === "ok" && !r.declaresParent).map((r) => r.position);
    parentCheck = { parent, declaredBy: rows.filter((r) => r.declaresParent).length, missingFrom: without };
    if (without.length) issues.push(`${without.length} piece(s) do not declare the parent ${parent}: positions ${without.slice(0, 20).join(", ")}${without.length > 20 ? ", …" : ""}.`);
  }
  if (plan.expectedPieceBytes) {
    rows.forEach((r) => {
      const want = plan.expectedPieceBytes![r.position - 1];
      if (r.status === "ok" && want != null && r.bytes !== want) issues.push(`Piece ${r.position} holds ${r.bytes} bytes; the manifest says ${want}.`);
    });
  }

  // Join and hash.
  const hash = createHash("sha256");
  let total = 0;
  for (const b of bodies) if (b) total += b.length;
  const joined = new Uint8Array(total);
  let o = 0;
  for (const b of bodies) {
    if (!b) continue;
    joined.set(b, o);
    hash.update(b);
    o += b.length;
  }
  const fileSha = hex(new Uint8Array(hash.digest()));
  const complete = missing.length === 0;
  const model = inspectModel(joined);
  for (const p of model.problems) issues.push(`File structure: ${p}.`);
  const sanity = model.sanity ?? null;
  for (const f of sanity?.findings ?? []) issues.push(`Weights sanity: ${f}.`);
  const nameCheck = plan.fileName ? extensionCheck(plan.fileName, model.format) : null;
  if (nameCheck && nameCheck.matches === false) issues.push(`The name "${plan.fileName!.slice(0, 80)}" says ${nameCheck.expects.join(" or ")}, but the bytes are ${model.format}: the file does not match its name.`);
  const configCheck = plan.manifestModel ? manifestConfigCheck(plan.manifestModel, model, total) : null;
  for (const c of configCheck?.mismatches ?? []) issues.push(`The manifest's model entry does not match the file: ${c}.`);

  const hashMatches = plan.expectedSha256 ? fileSha === plan.expectedSha256 : null;
  if (hashMatches === false) issues.push(`The joined file's SHA-256 is ${fileSha}, not the expected ${plan.expectedSha256}.`);

  let paramCheck: { claimed: number; read: number | null; gap: number | null; gapPct: number | null; exact: boolean | null; withinRounding: boolean | null; note: string | null } | null = null;
  if (plan.claimedParams !== null) {
    const read = model.parameterCount;
    const gap = read === null ? null : read - plan.claimedParams;
    const tol = roundingTolerance(plan.claimedParams);
    paramCheck = {
      claimed: plan.claimedParams,
      read,
      gap,
      gapPct: gap === null ? null : Math.round((gap / plan.claimedParams) * 1e4) / 100,
      exact: gap === null ? null : gap === 0,
      withinRounding: gap === null ? null : Math.abs(gap) <= tol,
      note: read === null ? model.parameterNote : tol > 0 ? `The claim ${plan.claimedParams} is read as rounded to ±${tol}.` : null,
    };
    if (read !== null && Math.abs(gap!) > tol) issues.push(`The file holds ${read} parameters; the claim is ${plan.claimedParams} (off by ${gap}).`);
  }

  const claimedModel = plan.claimedParams !== null || !!plan.manifestModel;
  const fakeWeights = claimedModel && sanity !== null && !sanity.looksLikeWeights;
  const verdict = !complete ? "incomplete" : hashMatches === false || fakeWeights || issues.some((i) => /out of order|does not match|off by/.test(i)) ? "mismatch" : hashMatches === true ? "verified" : "unverified";
  const verdictText = {
    incomplete: `${missing.length} of ${rows.length} pieces are missing, so the file cannot be checked as a whole.`,
    mismatch: "The on-chain file does not match what is claimed.",
    verified: "The joined on-chain file matches the expected SHA-256.",
    unverified: "The file was rebuilt, but no expected SHA-256 was given to check it against.",
  }[verdict];
  const fmt = model.parameterCount !== null ? `${model.format}, ${model.parameterCount.toLocaleString("en-US")} parameters` : model.format;
  const summary = `${rows.length} piece(s), ${total.toLocaleString("en-US")} bytes joined, ${fmt}. ${verdictText}${paramCheck && paramCheck.read !== null ? ` Parameters: read ${paramCheck.read.toLocaleString("en-US")}, claimed ${paramCheck.claimed.toLocaleString("en-US")}${paramCheck.exact ? " (exact)" : paramCheck.withinRounding ? " (within rounding)" : ` (off by ${paramCheck.gap})`}.` : ""}`;

  if (!plan.expectedPieceSha256) notes.push("Without per-piece hashes the order of the pieces cannot be proven; a wrong order shows up only as a SHA-256 mismatch or a broken file structure.");
  notes.push("The parameter count is read from the file's own header and tensor shapes; it says what the file contains, not how well the model works.");

  const reading = auditReading({ pieces: rows.length, missing: missing.length, total, fileSha, format: model.format, expected: plan.expectedSha256, hashMatches, params: model.parameterCount, tensors: model.tensorCount, sanity, paramCheck, issues, verdict });

  return {
    summary,
    reading,
    verdict,
    file: {
      complete,
      bytes: total,
      sha256: fileSha,
      expectedSha256: plan.expectedSha256,
      sha256Matches: hashMatches,
      firstBytesHex: hex(joined.subarray(0, 32)),
      format: model.format,
      parameterCount: model.parameterCount,
      parameterNote: model.parameterNote,
      tensorCount: model.tensorCount,
      dtypes: model.dtypes,
      header: model.header,
      sanity,
      nameCheck,
    },
    manifestCheck: configCheck,
    paramCheck,
    parentCheck,
    contentTypes,
    issues,
    pieces: rows,
    claimsFrom: plan.claimsFrom,
    tipHeight: tip,
    limits: `At most ${MAX_PIECES} pieces and ${MAX_TX_BYTES / 1048576} MiB of transaction data per call. The file is hashed and its header parsed; it is never loaded or run.`,
    source: chain.stats().source,
    asOf: iso(ctx.now()),
    basis: "rules" as const,
    notes,
  };
}
const EXT: Record<string, FormatId[]> = {
  safetensors: ["safetensors"],
  gguf: ["gguf"],
  ordw: ["ordw"],
  onnx: ["onnx"],
  pt: ["pytorch-zip", "pickle", "zip"],
  pth: ["pytorch-zip", "pickle", "zip"],
  ckpt: ["pytorch-zip", "pickle", "zip"],
  pkl: ["pickle"],
  pickle: ["pickle"],
  zip: ["zip", "pytorch-zip"],
  gz: ["gzip"],
  png: ["png"],
  jpg: ["jpeg"],
  jpeg: ["jpeg"],
  gif: ["gif"],
  webp: ["webp"],
  pdf: ["pdf"],
  json: ["json"],
  txt: ["text", "json"],
  md: ["text"],
  py: ["text"],
  js: ["text"],
  c: ["text"],
  html: ["text"],
};

/** Whether a file name's extension fits the bytes. Null when the extension says nothing checkable (e.g. .bin). */
export function extensionCheck(name: string, format: FormatId): { extension: string; expects: FormatId[]; matches: boolean } | null {
  const m = /\.([a-z0-9]+)$/i.exec(name.trim());
  if (!m) return null;
  const ext = m[1]!.toLowerCase();
  const expects = EXT[ext];
  if (!expects) return null;
  return { extension: ext, expects, matches: expects.includes(format) };
}

const ORDW_CONFIG: [string, string][] = [
  ["dim", "dim"],
  ["hidden_dim", "hiddenDim"],
  ["n_layers", "layers"],
  ["n_heads", "heads"],
  ["vocab_size", "vocabSize"],
  ["seq_len", "seqLen"],
];

/** The manifest's model entry (bytes, and for ORDW the config) against what the file's own header says. */
export function manifestConfigCheck(mm: { bytes: number | null; config: Record<string, number> | null }, model: ModelInfo, total: number): { checked: string[]; mismatches: string[] } {
  const checked: string[] = [];
  const mismatches: string[] = [];
  if (mm.bytes !== null) {
    checked.push("bytes");
    if (mm.bytes !== total) mismatches.push(`it says ${mm.bytes} bytes, the joined file has ${total}`);
  }
  if (mm.config && model.format === "ordw") {
    for (const [k, h] of ORDW_CONFIG) {
      const want = mm.config[k];
      const got = model.header[h];
      if (want === undefined || typeof got !== "number") continue;
      checked.push(k);
      if (want !== got) mismatches.push(`config ${k} is ${want}, the ORDW header says ${got}`);
    }
  }
  return { checked, mismatches };
}

/** Up to three sentences, each built only from fields of the same output. */
function auditReading(x: {
  pieces: number;
  missing: number;
  total: number;
  fileSha: string;
  format: string;
  expected: string | null;
  hashMatches: boolean | null;
  params: number | null;
  tensors: number | null;
  sanity: { bitsPerParameter: number | null; byteEntropy: number; looksLikeWeights: boolean } | null;
  paramCheck: { claimed: number; read: number | null; exact: boolean | null; withinRounding: boolean | null } | null;
  issues: string[];
  verdict: string;
}): string {
  const hash =
    x.hashMatches === true ? "which matches the expected hash" : x.hashMatches === false ? `which does not match the expected ${x.expected!.slice(0, 12)}…` : "with no expected hash to check it against";
  const s1 =
    x.missing > 0
      ? `${x.missing} of ${x.pieces} pieces are missing, so only ${x.total.toLocaleString("en-US")} bytes could be joined (format: ${x.format}).`
      : `The ${x.pieces} piece(s) join into a ${x.total.toLocaleString("en-US")}-byte ${x.format === "unknown" ? "file of a format Stele does not recognize," : `${x.format} file`} with SHA-256 ${x.fileSha.slice(0, 12)}…, ${hash}.`;
  let s2: string | null = null;
  if (x.params !== null) {
    const claim = x.paramCheck
      ? x.paramCheck.exact
        ? `, exactly the ${x.paramCheck.claimed.toLocaleString("en-US")} claimed`
        : x.paramCheck.withinRounding
          ? `, matching the claimed ${x.paramCheck.claimed.toLocaleString("en-US")} within rounding`
          : `, not the claimed ${x.paramCheck.claimed.toLocaleString("en-US")}`
      : "";
    const bits = x.sanity?.bitsPerParameter != null ? ` at ${x.sanity.bitsPerParameter} stored bits per parameter` : "";
    const ent = x.sanity ? `; its tensor data has ${x.sanity.byteEntropy} bits of entropy per byte` : "";
    s2 = `Its header describes ${x.params.toLocaleString("en-US")} parameters${x.tensors !== null ? ` in ${x.tensors} tensors` : ""}${bits}${claim}${ent}.`;
  }
  const s3 = x.issues.length ? `Verdict ${x.verdict}, with ${x.issues.length} issue(s); first: ${x.issues[0]!.replace(/\.$/, "")}.` : `Verdict ${x.verdict}, with no structural issues found.`;
  return sentences(s1, s2, s3);
}

export const onchainModelAudit: SkillDef<typeof input> = {
  id: "stele/onchain-model-audit",
  agent: "stele",
  name: "On-chain model audit",
  summary: "Rebuilds a file split across many inscriptions, hashes it, and checks an on-chain AI model's format, parameter count and weights sanity against what is claimed.",
  description:
    "Takes the pieces of a file inscribed across up to 120 inscriptions, in order (or reads the piece list from an on-chain JSON manifest, as the Brok model's Ordinance manifest has), downloads every reveal transaction from mempool.space, re-hashes each one, extracts each body and joins them. Reports the total size, the SHA-256 of the joined file against an expected hash, missing pieces, duplicates, mixed content types and, given per-piece hashes, which piece is out of place. It also reads OIP-04 chunk lists (p = chunks, iids = [ids in order]). It identifies the format from its magic bytes and reads the parameter count exactly from safetensors (JSON header and shapes, with dtypes), GGUF (version, tensor infos, architecture metadata) and ORDW v2 (the Brok weights format, from its inscribed spec), checking that the tensors fill the file with no holes or overlaps, that GGUF offsets are aligned and that each ORDW matrix's code bytes fit its size. To tell real weights from a renamed or padded file it measures the tensor data's byte entropy, zero and text shares and stored bits per parameter, checks the file name's extension against the bytes, and checks the manifest's stated size and model config against the header; for ONNX, PyTorch, pickle or archives it says the count cannot be read safely. Compares a claimed parameter count, allowing for rounding. Returns a plain-English reading. Nothing is loaded or run, and no model is asked. At most 16 MiB of transaction data per call.",
  priceUsd: "0.02",
  input,
  example: {
    pieces: [
      "d87c549655005e584bfecd2a658b6e09f11c37eeb7a2d3fc27abd7e21f27f86ei0",
      "224113e561bcf53763a5bb465ce835b122dff8595875aecb9f5ea52ff92542fei0",
      "68571950664790856ee72b7a93294720c2ce00d0cd1c4bf954a249196b435658i0",
      "22960067edc897fe5aec18dc423a443e4b450ab53f6db76b3e26d2fcfaa285b2i0",
      "54c5dd64933ec2d8d7afdfce372da76f0e61c7b66a432ea156b5fde5aa11666ci0",
      "0fca119d5d2cd4fe365d057cf2c2c6f9cc309a8da5d9e61862f0104258535aa7i0",
      "ef0761407edd27e89c7a6ab5eb2072a423be2c4a9b5d8a54a147a274f449c6f2i0",
      "0bdde684450d17c553bb5d3b1685260eb8d589126cba05b62e16f8a14fccacf2i0",
      "e9d69868d804a33ec02f0f520496f7dfe98e1d902ce5171878a51af069dcca6ei0",
      "05bc024f0b894c4fd888c7aa0e5125502d3e1605906b7fbb6bbd8c23978479d4i0",
      "2f3104b7d3daba22949c9a9bf1c817d8ba10b7b1c7a517bf7ab989fceeaeb76fi0",
      "b361b8b34f857f7fb12d58f41912a13ca8eb8653b7ca4f752caaf4de418c7b26i0",
      "6a0cd5b598da6e91cccd8a5ee995fe8d261a38df4af5d17453528ac8c6c01aaci0",
      "67bf77e7359ea770b33ef89f903e29a98cb136e32c63b74c55ec00c5c7f4894ei0",
      "c4a505d1be44255378718c27b78a2ec7133c8779f0a3a372e0dd76670bcd206bi0",
      "07296541b4f066eaa1f8351c090a525cbfea26ed266c7e1b787c352f84b187e1i0",
      "45c0c53857b4196daa751ba5190fdd03163dfafb819356d411f47393e6299b97i0",
      "4c1a0cf0bc3f07a43053166700c13063e1b5cef9a4fc3beecec3a6d24355994ei0",
    ],
    expectedSha256: "be6284721005b36fa6b1def3ec5d01be7970b796ea76d8350bb59357356df5a7",
    claimedParams: 15700000,
  },
  timeoutMs: 90_000,
  run,
};

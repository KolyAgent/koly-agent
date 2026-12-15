import SAMPLES from "./samples.json" with { type: "json" };

// One real answer per skill, recorded from the skill's own example input by scripts/record-samples.ts.

export interface Sample {
  recordedAt: string;
  ms: number;
  output: unknown;
}

const ALL = SAMPLES as Record<string, Sample>;

export function sampleFor(skillId: string): Sample | null {
  return ALL[skillId] ?? null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The plain-English part of an answer: its reading, narrative, brief or summary, or the top picks of a ranking. */
export function sampleText(output: unknown): string | null {
  if (!isRecord(output)) return null;
  for (const key of ["reading", "narrative", "summary"]) {
    const v = output[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  if (isRecord(output.brief) && typeof output.brief.text === "string") return output.brief.text;
  if (Array.isArray(output.picks)) {
    const lines = output.picks
      .filter(isRecord)
      .slice(0, 3)
      .map((p) => `#${String(p.rank)} ${String(p.coin)}: ${Array.isArray(p.reasons) ? p.reasons.slice(0, 2).join("; ") : ""}`);
    return lines.length ? lines.join("\n") : null;
  }
  return null;
}

type Schema = Record<string, unknown>;

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

/** Merges two schemas for the same position: types are unioned, object properties merged, a key missing on one side is optional. */
function merge(a: Schema, b: Schema): Schema {
  const types = [...new Set([a.type, b.type].flat().filter((t): t is string => typeof t === "string"))];
  // An integer seen next to a number is a number.
  const type = types.includes("number") ? types.filter((t) => t !== "integer") : types;
  const out: Schema = { type: type.length === 1 ? type[0] : type };
  if (a.properties || b.properties) {
    const pa = (a.properties ?? {}) as Record<string, Schema>;
    const pb = (b.properties ?? {}) as Record<string, Schema>;
    const keys = [...new Set([...Object.keys(pa), ...Object.keys(pb)])];
    out.properties = Object.fromEntries(keys.map((k) => [k, pa[k] && pb[k] ? merge(pa[k], pb[k]) : (pa[k] ?? pb[k])]));
    const ra = new Set((a.required as string[] | undefined) ?? (a.properties ? [] : keys));
    const rb = new Set((b.required as string[] | undefined) ?? (b.properties ? [] : keys));
    out.required = keys.filter((k) => ra.has(k) && rb.has(k));
  }
  if (a.items || b.items) out.items = a.items && b.items ? merge(a.items as Schema, b.items as Schema) : (a.items ?? b.items);
  return out;
}

/** A JSON Schema (draft 2020-12) of the shape of one value. Arrays take the merged shape of all their items. */
export function inferSchema(value: unknown): Schema {
  const type = typeOf(value);
  if (type === "array") {
    const items = (value as unknown[]).map(inferSchema);
    return items.length ? { type, items: items.reduce(merge) } : { type };
  }
  if (type === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return { type, properties: Object.fromEntries(entries.map(([k, v]) => [k, inferSchema(v)])), required: entries.map(([k]) => k) };
  }
  return { type };
}

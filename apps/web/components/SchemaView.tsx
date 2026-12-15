// Turns a skill's input JSON Schema into a list of fields: name, type, required or not, rules and description.

type Schema = Record<string, unknown>;

interface Field {
  path: string[];
  schema: Schema;
  required: boolean;
}

function asSchema(v: unknown): Schema {
  return v && typeof v === "object" ? (v as Schema) : {};
}

function flatten(schema: Schema, prefix: string[] = []): Field[] {
  const props = asSchema(schema.properties);
  const req = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const out: Field[] = [];
  for (const [name, raw] of Object.entries(props)) {
    const s = asSchema(raw);
    const path = [...prefix, name];
    out.push({ path, schema: s, required: req.has(name) });
    if (s.type === "object" && s.properties) out.push(...flatten(s, path));
  }
  return out;
}

function typeOf(s: Schema): string {
  if (Array.isArray(s.enum)) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  if ("const" in s) return JSON.stringify(s.const);
  if (Array.isArray(s.anyOf)) return s.anyOf.map((x) => typeOf(asSchema(x))).join(" | ");
  if (Array.isArray(s.oneOf)) return s.oneOf.map((x) => typeOf(asSchema(x))).join(" | ");
  if (s.type === "array") {
    const items = asSchema(s.items);
    return `${typeOf(items) || "any"}[]`;
  }
  if (Array.isArray(s.type)) return s.type.join(" | ");
  if (typeof s.type === "string") return s.format ? `${s.type} (${s.format})` : s.type;
  return "any";
}

function rules(s: Schema): [string, string][] {
  const r: [string, string][] = [];
  const add = (label: string, key: string) => {
    if (s[key] !== undefined) r.push([label, typeof s[key] === "string" ? (s[key] as string) : JSON.stringify(s[key])]);
  };
  if (s.default !== undefined) r.push(["default", JSON.stringify(s.default)]);
  add("min length", "minLength");
  add("max length", "maxLength");
  add("min", "minimum");
  add("max", "maximum");
  add("pattern", "pattern");
  if (s.type === "array") {
    add("min items", "minItems");
    add("max items", "maxItems");
    const items = asSchema(s.items);
    if (items.maxLength !== undefined) r.push(["item max length", String(items.maxLength)]);
  }
  return r;
}

export function SchemaView({ schema }: { schema: Schema }) {
  const fields = flatten(schema);
  if (fields.length === 0)
    return (
      <p className="quiet">
        No fields. Send an empty object, <code>{"{}"}</code>.
      </p>
    );
  return (
    <ul className="fields">
      {fields.map((f) => {
        const desc = typeof f.schema.description === "string" ? f.schema.description : null;
        const itemDesc = f.schema.type === "array" ? asSchema(f.schema.items).description : undefined;
        const r = rules(f.schema);
        return (
          <li key={f.path.join(".")} className="field-row">
            <div className="field-row__name">
              <code>
                {f.path.length > 1 && <span className="field-row__parent">{f.path.slice(0, -1).join(".")}.</span>}
                {f.path[f.path.length - 1]}
              </code>
              <span className="field-row__req" data-required={f.required}>
                {f.required ? "required" : "optional"}
              </span>
            </div>
            <div className="field-row__body">
              <code className="field-row__type">{typeOf(f.schema)}</code>
              {desc && <p>{desc}</p>}
              {typeof itemDesc === "string" && <p>Each item: {itemDesc}</p>}
              {r.length > 0 && (
                <ul className="field-row__rules">
                  {r.map(([k, v]) => (
                    <li key={k}>
                      {k} <code>{v}</code>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

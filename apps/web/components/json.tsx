import type { ReactNode } from "react";

// A small JSON highlighter: keys, strings, numbers, literals and punctuation, nothing else.
const TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],])/g;

export function highlightJson(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let i = 0;
  for (const m of text.matchAll(TOKEN)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    if (m[1] !== undefined) {
      out.push(
        <span key={i++} className={m[2] ? "c-key" : "c-str"}>
          {m[1]}
        </span>,
      );
      if (m[2]) out.push(<span key={i++} className="c-punct">{m[2]}</span>);
    } else if (m[3] !== undefined) {
      out.push(<span key={i++} className="c-num">{m[3]}</span>);
    } else if (m[4] !== undefined) {
      out.push(<span key={i++} className="c-lit">{m[4]}</span>);
    } else if (m[5] !== undefined) {
      out.push(<span key={i++} className="c-punct">{m[5]}</span>);
    }
    last = at + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? "null";
}

"use client";

import { useId, useRef, useState, type KeyboardEvent } from "react";
import { CopyButton } from "./CopyButton.tsx";
import { highlightJson } from "./json.tsx";

export interface CodeTab {
  id: string;
  label: string;
  code: string;
  lang?: "json" | "text";
  note?: string;
}

/** Code samples behind tabs. Arrow keys, Home and End move between tabs (ARIA tabs pattern). */
export function CodeTabs({ tabs, label }: { tabs: CodeTab[]; label: string }) {
  const [active, setActive] = useState(0);
  const base = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = tabs[active] ?? tabs[0];
  if (!current) return null;

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    let next: number;
    if (e.key === "ArrowRight") next = (active + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (active - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    else return;
    e.preventDefault();
    setActive(next);
    refs.current[next]?.focus();
  };

  return (
    <div className="tabs">
      <div className="tabs__list" role="tablist" aria-label={label} onKeyDown={onKey}>
        {tabs.map((t, i) => (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`${base}-tab-${t.id}`}
            aria-selected={i === active}
            aria-controls={`${base}-panel-${t.id}`}
            tabIndex={i === active ? 0 : -1}
            className="tabs__tab"
            onClick={() => setActive(i)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${base}-panel-${current.id}`} aria-labelledby={`${base}-tab-${current.id}`} className="tabs__panel">
        {current.note && <p className="tabs__note">{current.note}</p>}
        <div className={current.lang === "json" ? "slip slip--wrap" : "slip"}>
          <div className="slip__bar">
            <span>{current.label}</span>
            <CopyButton text={current.code} />
          </div>
          <pre tabIndex={0} aria-label={`${current.label} code`}>
            <code>{current.lang === "json" ? highlightJson(current.code) : current.code}</code>
          </pre>
        </div>
      </div>
    </div>
  );
}

"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { AgentCoin } from "./AgentCoin.tsx";

// The "Agents" menu in the masthead: where to start (overview, use cases, pricing) and the four agents with the
// question each answers and what a call costs. Opens on click; Escape, a click outside or a new page closes it.

export interface MenuAgent {
  id: string;
  name: string;
  ask: string;
  price: string;
  skills: number;
}

const EXPLORE = [
  { href: "/agents", label: "Overview", note: "Every agent and skill on one page" },
  { href: "/use-cases", label: "Use cases", note: "What people run them for, and what it costs" },
  { href: "/pricing", label: "Pricing", note: "Every fee, free runs and refunds" },
];

export function AgentsMenu({ agents }: { agents: MenuAgent[] }) {
  const path = usePathname() ?? "/";
  // The menu remembers the page it was opened on, so a new page closes it without an effect.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === path;
  const setOpen = (next: boolean) => setOpenOn(next ? path : null);
  const root = useRef<HTMLLIElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const current = ["/agents", "/skills", "/use-cases", "/pricing"].some((p) => path.startsWith(p));

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpenOn(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenOn(null);
        button.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <li className="menu" ref={root}>
      <button
        ref={button}
        type="button"
        className="menu__button"
        aria-expanded={open}
        aria-controls={panelId}
        data-current={current || undefined}
        onClick={() => setOpen(!open)}
      >
        Agents
        <svg className="menu__chevron" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1.5 3.5 5 7l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <div className="menu__panel" id={panelId} hidden={!open}>
        <div className="menu__explore">
          <p className="menu__title">Start here</p>
          <ul>
            {EXPLORE.map((e) => (
              <li key={e.href}>
                <Link href={e.href} className="menu__link" onClick={() => setOpen(false)}>
                  <span className="menu__label">{e.label}</span>
                  <span className="menu__note">{e.note}</span>
                </Link>
              </li>
            ))}
          </ul>
          <Link href="/#ask" className="btn btn--bronze menu__try" onClick={() => setOpen(false)}>
            Try a skill free
          </Link>
        </div>
        <div className="menu__agents">
          <p className="menu__title">The agents</p>
          <ul>
            {agents.map((a) => (
              <li key={a.id}>
                <Link href={`/agents/${a.id}`} className="menu__agent" onClick={() => setOpen(false)}>
                  <AgentCoin agent={a.id} size={36} className="menu__coin" />
                  <span className="menu__agent-head">
                    <span className="menu__label">{a.name}</span>
                    <span className="menu__price num">{a.price}</span>
                  </span>
                  <span className="menu__note">{a.ask}</span>
                  <span className="menu__count">{a.skills === 1 ? "1 skill" : `${a.skills} skills`}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </li>
  );
}

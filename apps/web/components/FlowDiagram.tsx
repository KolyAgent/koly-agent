"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useReducedMotion } from "../lib/client-state.ts";

// One paid call as a sequence diagram: three lifelines (your agent, Koly, the chain) and the five messages
// between them. Plays message by message while it is on screen, then starts over; static under reduced motion.

const STEPS: { from: 0 | 1 | 2; to: 0 | 1 | 2; label: string; code?: string }[] = [
  { from: 0, to: 1, label: "Asks a question", code: "POST /api/v1/skills/…" },
  { from: 1, to: 0, label: "Quotes the fee in HYPE, good for 120 s", code: "402 Payment Required" },
  { from: 0, to: 2, label: "Pays the exact amount on Elysium or HyperEVM" },
  { from: 0, to: 1, label: "Asks again with the payment attached", code: "PAYMENT-SIGNATURE" },
  { from: 1, to: 0, label: "Answers, and refunds if the skill failed", code: "200 OK" },
];

const LANES = ["Your agent", "Koly", "The chain"];
const STEP_MS = 1300;
const REST_MS = 2600;

export function FlowDiagram() {
  const root = useRef<HTMLDivElement>(null);
  const still = useReducedMotion();
  const [played, setPlayed] = useState(0);
  const [visible, setVisible] = useState(false);
  // With less motion asked for, and before hydration, the diagram shows every step at once.
  const step = still ? STEPS.length : played;

  useEffect(() => {
    if (still) return;
    const el = root.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setVisible(Boolean(e?.isIntersecting)), { threshold: 0.35 });
    io.observe(el);
    return () => io.disconnect();
  }, [still]);

  useEffect(() => {
    if (still || !visible) return;
    const t = setTimeout(() => setPlayed((s) => (s >= STEPS.length ? 0 : s + 1)), step >= STEPS.length ? REST_MS : step === 0 ? 400 : STEP_MS);
    return () => clearTimeout(t);
  }, [still, visible, step]);

  return (
    <div
      ref={root}
      className="flow"
      role="img"
      aria-label="A paid call: your agent asks, Koly quotes the fee in HYPE, your agent pays on Elysium or HyperEVM, asks again with the payment attached, and Koly answers."
    >
      <div className="flow__lanes" aria-hidden="true">
        {LANES.map((l) => (
          <span key={l} className="flow__lane">
            {l}
          </span>
        ))}
      </div>
      <ol className="flow__msgs" aria-hidden="true">
        {STEPS.map((s, i) => {
          const lo = Math.min(s.from, s.to);
          const hi = Math.max(s.from, s.to);
          const dir = s.to > s.from ? "right" : "left";
          return (
            <li
              key={i}
              className="flow__msg"
              data-dir={dir}
              data-state={i < step ? "done" : i === step ? "active" : "waiting"}
              style={{ gridColumn: `${lo + 1} / ${hi + 2}`, "--span": hi - lo + 1 } as CSSProperties}
            >
              <span className="flow__label">
                {s.label}
                {s.code && <code>{s.code}</code>}
              </span>
              <span className="flow__wire">
                <span className="flow__pulse" />
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

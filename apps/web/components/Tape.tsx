"use client";

import { useEffect, useState } from "react";
import { formatRate } from "../lib/format.ts";

// The live strip above the masthead: what the server reads right now. The first reading comes with the page; after
// that it polls /api/v1/status every 15 s.

export interface TapeStatus {
  rails: { elysium: { block: number | null }; hyperevm: { block: number | null } };
  hypeUsd: string | null;
  freeRunsPerDay?: number;
}

const EVERY_MS = 15_000;
const block = (n: number | null | undefined) => (typeof n === "number" ? `#${n.toLocaleString("en-US")}` : "…");

/** A value that rolls in from below whenever it changes. */
function Roll({ value }: { value: string }) {
  return (
    <b className="roll">
      <span key={value} className="roll__v">
        {value}
      </span>
    </b>
  );
}

export function Tape({ skills, lowestUsd, initial }: { skills: number; lowestUsd: string; initial: TapeStatus | null }) {
  const [s, setS] = useState<TapeStatus | null>(initial);
  const [down, setDown] = useState(false);

  useEffect(() => {
    let alive = true;
    const read = async () => {
      try {
        const r = await fetch("/api/v1/status", { cache: "no-store", headers: { accept: "application/json" } });
        if (!r.ok) throw new Error(String(r.status));
        const j = (await r.json()) as TapeStatus;
        if (alive) {
          setS(j);
          setDown(false);
        }
      } catch {
        if (alive) setDown(true);
      }
    };
    if (!initial) void read();
    const t = setInterval(read, EVERY_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [initial]);

  return (
    <div className="tape">
      <div className="wrap tape__inner">
        <span className="tape__live" data-state={down ? "down" : "up"}>
          {down ? "Server not answering" : "Live"}
        </span>
        <span className="tape__item">
          HYPE <Roll value={s?.hypeUsd ? formatRate(s.hypeUsd) : "…"} />
        </span>
        <span className="tape__item">
          Elysium <Roll value={block(s?.rails.elysium.block)} />
        </span>
        <span className="tape__item">
          HyperEVM <Roll value={block(s?.rails.hyperevm.block)} />
        </span>
        <span className="tape__item">
          <b>{skills}</b> skills from <b>{lowestUsd}</b> a call
        </span>
        <span className="tape__item">
          <b>{s?.freeRunsPerDay ?? 5}</b> free runs a day
        </span>
      </div>
    </div>
  );
}

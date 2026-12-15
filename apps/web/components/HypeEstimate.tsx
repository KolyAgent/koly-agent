"use client";

import { formatHype, formatRate } from "../lib/format.ts";
import { useLiveCatalog } from "./useCatalog.ts";

/** The dollar fee in HYPE at the rate this server quotes right now. */
export function HypeEstimate({ priceUsd, short = false }: { priceUsd: string; short?: boolean }) {
  const live = useLiveCatalog();
  if (live.state === "loading") return <span className="hype-est" aria-busy="true">reading the HYPE rate</span>;
  const rate = live.state === "ready" ? Number(live.data.hypeUsd) : NaN;
  if (!Number.isFinite(rate) || rate <= 0) return <span className="hype-est">HYPE rate not available now; the quote carries it</span>;
  return (
    <span className="hype-est">
      about <span className="num">{formatHype(Number(priceUsd) / rate)} HYPE</span>
      {short ? null : <> at {formatRate(rate)} per HYPE</>}
    </span>
  );
}

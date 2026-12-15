"use client";

import { useCallback, useEffect, useState } from "react";
import { formatRate } from "../lib/format.ts";

interface Status {
  ok: boolean;
  network: "mainnet" | "testnet";
  rails: { elysium: { block: number | null; error?: string }; hyperevm: { block: number | null; error?: string }; hypercore: { ok: boolean } };
  hypeUsd: string | null;
  payments: boolean;
  freeRunsPerDay?: number;
  refundsQueued?: number;
}

type Tone = "ok" | "warn" | "bad";

const EVERY_MS = 15_000;

const TONE_WORD: Record<Tone, string> = { ok: "in order", warn: "note", bad: "fault" };

type Reading = { status: Status } | { error: string };

async function readStatus(): Promise<Reading> {
  try {
    const r = await fetch("/api/v1/status", { cache: "no-store", headers: { accept: "application/json" } });
    if (!r.ok) return { error: `The status endpoint answered HTTP ${r.status}.` };
    return { status: (await r.json()) as Status };
  } catch {
    return { error: "The status endpoint did not answer." };
  }
}

function timeUtc(d: Date): string {
  return `${d.toISOString().slice(11, 19)} UTC`;
}

export function StatusBoard() {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const [loading, setLoading] = useState(true);

  // A failed reading keeps the last good status on screen and shows the error beside it.
  const apply = useCallback((reading: Reading) => {
    if ("status" in reading) {
      setStatus(reading.status);
      setError(null);
    } else {
      setError(reading.error);
    }
    setCheckedAt(new Date());
    setLoading(false);
  }, []);

  // The first reading starts with loading already true; each later one marks itself as it starts.
  useEffect(() => {
    void readStatus().then(apply);
    const t = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      setLoading(true);
      void readStatus().then(apply);
    }, EVERY_MS);
    return () => clearInterval(t);
  }, [apply]);

  const summaryTone: Tone = error ? "bad" : !status ? "warn" : status.ok ? "ok" : "warn";
  const summary = error ? "No reading" : !status ? "Taking the first reading" : status.ok ? "All rails answering" : "Something needs attention";

  const block = (b: number | null) => (b !== null ? `block ${b.toLocaleString("en-US")}` : "no answer");

  const rows: { label: string; value: string; tone: Tone; note: string }[] = status
    ? [
        { label: "Elysium", value: block(status.rails.elysium.block), tone: status.rails.elysium.block !== null ? "ok" : "bad", note: "Latest block from the Elysium RPC." },
        { label: "HyperEVM", value: block(status.rails.hyperevm.block), tone: status.rails.hyperevm.block !== null ? "ok" : "bad", note: "Latest block from the HyperEVM RPC." },
        {
          label: "HyperCore",
          value: status.rails.hypercore.ok ? "answering" : "no answer",
          tone: status.rails.hypercore.ok ? "ok" : "bad",
          note: "The Hyperliquid API. It also supplies the HYPE price.",
        },
        {
          label: "HYPE price",
          value: status.hypeUsd ? formatRate(status.hypeUsd) : "not available",
          tone: status.hypeUsd ? "ok" : "bad",
          note: "The rate every quote uses to turn a dollar fee into HYPE.",
        },
        {
          label: "Paid calls",
          value: status.payments ? "open" : "closed",
          tone: status.payments ? "ok" : "warn",
          note: status.payments ? "Quotes are issued and payments settle." : "Only free runs work on this server at the moment.",
        },
        {
          label: "Free runs",
          value: status.freeRunsPerDay ? `${status.freeRunsPerDay} per IP a day` : "off",
          tone: status.freeRunsPerDay ? "ok" : "warn",
          note: status.freeRunsPerDay ? "The same rules as a paid call, with no payment. The count starts again at 00:00 UTC." : "Every skill can still be paid for and run.",
        },
        {
          label: "Refunds waiting",
          value: String(status.refundsQueued ?? 0),
          tone: (status.refundsQueued ?? 0) > 0 ? "warn" : "ok",
          note: "Payments for failed runs that have not been sent back yet.",
        },
        {
          label: "Network",
          value: status.network,
          tone: status.network === "mainnet" ? "ok" : "warn",
          note: status.network === "mainnet" ? "Payments are in real HYPE." : "Payments are in testnet HYPE.",
        },
      ]
    : [];

  return (
    <div className="readings">
      <div className="readings__summary" role="status" aria-live="polite">
        <span className="mark" data-tone={summaryTone} aria-hidden="true" />
        <p>{summary}</p>
        <p className="readings__when">
          {checkedAt ? `Last reading ${timeUtc(checkedAt)}` : "No reading yet"}
          {loading && checkedAt ? ". Reading again." : `. Every ${EVERY_MS / 1000} seconds while this page is open.`}
        </p>
      </div>
      {error && (
        <div className="notice notice--error">
          <p>{error} The next attempt is in 15 seconds.</p>
        </div>
      )}
      {rows.length > 0 && (
        <table className="book book--stack">
          <caption className="visually-hidden">Current readings</caption>
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col">Reading</th>
              <th scope="col">What it means</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.label} data-tone={r.tone}>
                <th scope="row">
                  <span className="mark" data-tone={r.tone} aria-hidden="true" />
                  {r.label}
                  <span className="visually-hidden">, {TONE_WORD[r.tone]}</span>
                </th>
                <td className="num" data-label="Reading">
                  {r.value}
                </td>
                <td data-label="What it means">{r.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="quiet">
        The same data as JSON: <a href="/api/v1/status">/api/v1/status</a>
      </p>
    </div>
  );
}

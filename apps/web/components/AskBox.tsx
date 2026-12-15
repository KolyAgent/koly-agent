"use client";

import Link from "next/link";
import { useId, useState, type FormEvent } from "react";
import { formatUsd } from "../lib/format.ts";

// The counter on the home page: pick a question, fill one field, run the real skill on the free endpoint and read
// its rule-written answer in place. Nothing here is a mock; every answer comes from POST /api/v1/try/{skill}.

export interface AskQuestion {
  /** Tab text: the question in the user's words. */
  ask: string;
  skillId: string;
  name: string;
  priceUsd: string;
  href: string;
  example: Record<string, unknown>;
  /** The one field the user fills, or null when the skill needs no input. */
  field: { key: string; label: string; placeholder: string; hint: string; pattern?: string } | null;
}

type Result = { kind: "answer"; reading: string; tag: string | null; tone: Tone; ms: number | null; left: number | null } | { kind: "error"; message: string };

type Tone = "ok" | "warn" | "bad" | "plain";

const TONES: Record<string, Tone> = {
  ok: "ok",
  safe: "ok",
  none: "ok",
  aligned: "ok",
  check: "warn",
  watch: "warn",
  crowded: "warn",
  stop: "bad",
  danger: "bad",
};

function readAnswer(output: Record<string, unknown>): { reading: string; tag: string | null } {
  const brief = output.brief as { text?: string } | undefined;
  const reading =
    (typeof output.reading === "string" && output.reading) ||
    (typeof brief?.text === "string" && brief.text) ||
    (typeof output.narrative === "string" && output.narrative) ||
    (typeof output.summary === "string" && output.summary) ||
    "The skill answered. Open its page to see every field.";
  const tag = [output.verdict, output.level, output.label].find((v): v is string => typeof v === "string") ?? null;
  return { reading, tag };
}

export function AskBox({ questions }: { questions: AskQuestion[] }) {
  const base = useId();
  const [index, setIndex] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const q = questions[index];
  if (!q) return null;

  const value = q.field ? (values[q.skillId] ?? "") : "";

  function pick(i: number) {
    setIndex(i);
    setResult(null);
  }

  function fillExample() {
    if (!q?.field) return;
    setValues((v) => ({ ...v, [q.skillId]: String(q.example[q.field!.key] ?? "") }));
  }

  async function run(e: FormEvent) {
    e.preventDefault();
    if (!q || busy) return;
    const filled = q.field ? value.trim() : "";
    if (q.field && !filled) {
      setResult({ kind: "error", message: `Enter ${q.field.label.toLowerCase()} first, or use the example.` });
      return;
    }
    const input = q.field ? { ...q.example, [q.field.key]: filled } : q.example;
    setBusy(true);
    setResult(null);
    window.dispatchEvent(new Event("koly:toss"));
    try {
      const r = await fetch(`/api/v1/try/${q.skillId}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(input),
      });
      const body = (await r.json().catch(() => null)) as {
        ok?: boolean;
        output?: Record<string, unknown>;
        ms?: number;
        trial?: { remaining?: number };
        error?: { code?: string; message?: string; issues?: { path?: string; message?: string }[] };
      } | null;
      if (r.status === 429) {
        setResult({
          kind: "error",
          message:
            "Today's free runs from this connection are used up. Paid calls have no limit: open the skill page and pay a few cents in HYPE, or come back after 00:00 UTC.",
        });
      } else if (r.ok && body?.ok && body.output) {
        const { reading, tag } = readAnswer(body.output);
        setResult({ kind: "answer", reading, tag, tone: tag ? (TONES[tag] ?? "plain") : "plain", ms: body.ms ?? null, left: body.trial?.remaining ?? null });
      } else if (r.status === 400) {
        const first = body?.error?.issues?.[0];
        setResult({
          kind: "error",
          message: first?.message ? `That input does not fit: ${first.message}` : (body?.error?.message ?? "That input does not fit this skill."),
        });
      } else {
        setResult({
          kind: "error",
          message: `${body?.error?.message ?? "The skill could not answer."} Free runs that fail are not counted, so you can try again.`,
        });
      }
    } catch {
      setResult({ kind: "error", message: "No answer from the server. Check your connection and run it again." });
    } finally {
      setBusy(false);
    }
  }

  const tabId = (i: number) => `${base}-tab-${i}`;
  const panelId = `${base}-panel`;

  return (
    <div className="ask" id="ask">
      <div className="ask__tabs" role="tablist" aria-label="Pick a question">
        {questions.map((item, i) => (
          <button
            key={item.skillId}
            type="button"
            role="tab"
            id={tabId(i)}
            aria-selected={i === index}
            aria-controls={panelId}
            tabIndex={i === index ? 0 : -1}
            className="ask__tab"
            onClick={() => pick(i)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault();
                const next = (index + (e.key === "ArrowRight" ? 1 : questions.length - 1)) % questions.length;
                pick(next);
                document.getElementById(tabId(next))?.focus();
              }
            }}
          >
            {item.ask}
          </button>
        ))}
      </div>

      <form className="ask__panel" role="tabpanel" id={panelId} aria-labelledby={tabId(index)} onSubmit={run}>
        <div className="ask__meta">
          <Link href={q.href} className="ask__skill">
            {q.name}
          </Link>
          <span className="ask__price">
            Free here, then <span className="num">{formatUsd(q.priceUsd)}</span> a call
          </span>
        </div>

        {q.field ? (
          <div className="ask__field">
            <label htmlFor={`${base}-input`}>{q.field.label}</label>
            <div className="ask__row">
              <input
                id={`${base}-input`}
                className="ask__input"
                value={value}
                onChange={(e) => setValues((v) => ({ ...v, [q.skillId]: e.target.value }))}
                placeholder={q.field.placeholder}
                spellCheck={false}
                autoComplete="off"
                aria-describedby={`${base}-hint`}
              />
              <button className="btn btn--bronze ask__run" type="submit" disabled={busy} aria-busy={busy}>
                {busy ? "Running…" : "Run free"}
              </button>
            </div>
            <p className="ask__hint" id={`${base}-hint`}>
              {q.field.hint}{" "}
              <button type="button" className="text-button" onClick={fillExample}>
                Use an example
              </button>
            </p>
          </div>
        ) : (
          <div className="ask__field">
            <p className="ask__nofield">No input needed. It reads the whole Hyperliquid perp market as it stands now.</p>
            <div className="ask__row">
              <button className="btn btn--bronze ask__run" type="submit" disabled={busy} aria-busy={busy}>
                {busy ? "Running…" : "Run free"}
              </button>
            </div>
          </div>
        )}

        <div className="ask__out" aria-live="polite">
          {busy && <p className="ask__wait">Reading live data…</p>}
          {!busy && result?.kind === "answer" && (
            <div className="ask__answer" data-tone={result.tone}>
              {result.tag && <span className="ask__tag">{result.tag}</span>}
              <p className="ask__reading">{result.reading}</p>
              <p className="ask__foot">
                {result.ms !== null && <span>Answered in {(result.ms / 1000).toFixed(1)} s</span>}
                {result.left !== null && (
                  <span>
                    {result.left} free {result.left === 1 ? "run" : "runs"} left today
                  </span>
                )}
                <Link href={q.href}>See every field</Link>
              </p>
            </div>
          )}
          {!busy && result?.kind === "error" && (
            <p className="ask__error" role="alert">
              {result.message}
            </p>
          )}
          {!busy && !result && <p className="ask__idle">The answer appears here, written from fixed rules with the numbers it used.</p>}
        </div>
      </form>
    </div>
  );
}

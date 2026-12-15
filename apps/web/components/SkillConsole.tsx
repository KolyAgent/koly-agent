"use client";

import { useEffect, useId, useMemo, useState, type KeyboardEvent } from "react";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import type { EIP1193Provider } from "viem";
import { useAccount } from "wagmi";
import { payAndCall, tryFree, WalletError, type PaidResult, type PayStage } from "../lib/wallet.ts";
import { useMounted } from "../lib/client-state.ts";
import { formatUsd, shortHex } from "../lib/format.ts";
import { percent } from "../lib/token.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { pretty } from "./json.tsx";
import { useLiveCatalog } from "./useCatalog.ts";

type Rail = "elysium" | "hyperevm" | "hypercore" | "koly";

const RAILS: { id: Rail; label: string; how: string }[] = [
  { id: "hypercore", label: "HyperCore", how: "You sign a spotSend from your spot balance. No gas." },
  { id: "elysium", label: "Elysium", how: "Your wallet sends a HYPE transfer on Elysium. Gas in HYPE." },
  { id: "hyperevm", label: "HyperEVM", how: "Your wallet sends a HYPE transfer on HyperEVM. Gas in HYPE." },
  { id: "koly", label: "$KOLY", how: "Your wallet sends $KOLY on Elysium at the live price. Gas in HYPE." },
];

const EVM_STAGES: [PayStage, string][] = [
  ["quote", "Quote received"],
  ["switch-chain", "Wallet on the right chain"],
  ["confirm-in-wallet", "Transfer approved in wallet"],
  ["settling", "Payment settled"],
  ["done", "Answer delivered"],
];

const CORE_STAGES: [PayStage, string][] = [
  ["quote", "Quote received"],
  ["confirm-in-wallet", "spotSend signed in wallet"],
  ["settling", "Payment settled"],
  ["done", "Answer delivered"],
];

const STAGE_TEXT: Record<PayStage, string> = {
  quote: "Asking the server for a quote.",
  "switch-chain": "Asking your wallet to switch chains.",
  "confirm-in-wallet": "Your wallet is waiting for you to approve the payment.",
  settling: "Payment sent. Waiting for it to settle, then the skill runs.",
  running: "The skill is running.",
  done: "Finished.",
};

const REFUSALS: Record<string, string> = {
  quote_expired: "The quote ran out before the payment arrived. A quote holds for 120 seconds.",
  insufficient_funds: "The paying wallet has too little HYPE (or $KOLY) on this rail.",
  discount_not_eligible: "The discounted quote was made for another wallet. Pay from the wallet you connected.",
  quote_already_used: "That quote has already paid for another call.",
  payment_already_used: "That payment has already been used for another call.",
  invalid_signature: "The signature does not belong to the paying wallet.",
  value_mismatch: "The amount paid is not the amount quoted.",
  recipient_mismatch: "The payment went to an address other than the one in the quote.",
  fee_too_low: "The network fee was too low for the transaction to be included.",
  invalid_nonce: "The transaction nonce was already used or is out of order.",
  invalid_time: "The time in the signed payment is too far from now.",
  settlement_failed: "The payment failed on chain.",
};

interface Payment {
  rail: Rail | null;
  network: string;
  transaction: string;
  payer: string | null;
  explorer: string | null;
}

interface Refund {
  status: "sent" | "queued";
  transaction?: string;
}

interface Outcome {
  tone: "ok" | "warn" | "error";
  title: string;
  lines: string[];
  issues?: { path: string; message: string }[];
  output?: unknown;
  meta?: { ms?: number };
  payment?: Payment;
  refund?: Refund;
  raw?: unknown;
}

type Json = Record<string, unknown>;

function obj(v: unknown): Json {
  return v && typeof v === "object" ? (v as Json) : {};
}

function errorOf(body: unknown): { code: string; message: string; issues?: { path: string; message: string }[] } | null {
  const e = obj(body).error;
  if (typeof e === "string") return { code: e, message: REFUSALS[e] ?? e };
  if (e && typeof e === "object") {
    const o = e as Json;
    return { code: String(o.code ?? "error"), message: String(o.message ?? ""), issues: Array.isArray(o.issues) ? (o.issues as { path: string; message: string }[]) : undefined };
  }
  return null;
}

function untilUtcMidnight(): string {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const mins = Math.max(1, Math.round((next - now.getTime()) / 60_000));
  return mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
}

function inputRefused(status: number, body: unknown): Outcome | null {
  const err = errorOf(body);
  if (status === 400) {
    return {
      tone: "error",
      title: err?.code === "invalid_json" ? "That is not valid JSON. Nothing ran." : "The input does not fit this skill's fields. Nothing ran and nothing was charged.",
      lines: err?.issues?.length ? [] : [err?.message ?? ""].filter(Boolean),
      issues: err?.issues,
    };
  }
  if (status === 413) return { tone: "error", title: "The input is over 64 KB.", lines: ["Make it smaller and run again."] };
  if (status === 404) return { tone: "error", title: "The server does not know this skill.", lines: [err?.message ?? ""].filter(Boolean) };
  return null;
}

function readTrial(status: number, body: unknown): { outcome: Outcome; remaining: number | null } {
  const b = obj(body);
  const remaining = typeof obj(b.trial).remaining === "number" ? (obj(b.trial).remaining as number) : null;
  if (status === 200 && b.ok === true) {
    return {
      outcome: { tone: "ok", title: "Free run complete", lines: ["Worked out by fixed rules from live public data."], output: b.output, meta: { ms: b.ms as number } },
      remaining,
    };
  }
  if (status === 429) {
    return {
      outcome: {
        tone: "warn",
        title: "No free runs left today",
        lines: [errorOf(body)?.message ?? "", `The count starts again at 00:00 UTC, in ${untilUtcMidnight()}. Paid runs have no daily limit.`].filter(Boolean),
      },
      remaining: 0,
    };
  }
  const refused = inputRefused(status, body);
  if (refused) return { outcome: refused, remaining };
  const err = errorOf(body);
  if (status === 502) {
    return {
      outcome: { tone: "error", title: "The skill could not finish", lines: [err?.message ?? "A data source did not answer.", "A failed run is not counted against your free runs."].filter(Boolean), raw: err ? undefined : body },
      remaining,
    };
  }
  return { outcome: { tone: "error", title: `The server answered HTTP ${status}, which this page did not expect`, lines: [err?.message ?? ""].filter(Boolean), raw: body }, remaining };
}

function readPaid(r: PaidResult): Outcome {
  const b = obj(r.body);
  const payment = b.payment ? (b.payment as Payment) : undefined;
  if (r.status === 200 && b.ok === true) {
    return { tone: "ok", title: "Paid, run, answered", lines: [], output: b.output, meta: { ms: b.ms as number }, payment };
  }
  const refused = inputRefused(r.status, r.body);
  if (refused) return refused;
  const err = errorOf(r.body);
  if (r.status === 502 && payment) {
    const refund = b.refund as Refund | undefined;
    return {
      tone: "warn",
      title: "Your payment settled but the skill failed, so the payment is coming back",
      lines: [
        err?.message ?? "",
        refund?.status === "sent" ? "The refund has been sent: the same amount, to the paying wallet, on the same rail." : "The refund is queued. The same amount will go back to the paying wallet on the same rail.",
      ].filter(Boolean),
      payment,
      refund,
    };
  }
  if (r.status === 502) return { tone: "error", title: "The server could not check the payment just now", lines: [err?.message ?? "Run again. The same payment is reused, so you will not pay twice."] };
  if (r.status === 402) {
    return {
      tone: "error",
      title: "The payment was refused",
      lines: [err ? `${REFUSALS[err.code] ?? "The server did not accept this payment."} (${err.code})` : "The server did not accept this payment.", "Nothing was charged. Run again for a new quote."],
    };
  }
  if (r.status === 503) {
    return {
      tone: "warn",
      title: err?.code === "price_unavailable" ? "The HYPE price could not be read, so no quote was made" : "This server is not taking paid calls right now",
      lines: [err?.message ?? ""].filter(Boolean),
    };
  }
  return { tone: "error", title: `The server answered HTTP ${r.status}, which this page did not expect`, lines: [err?.message ?? ""].filter(Boolean), raw: r.body };
}

function isRejection(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur && depth < 6; cur = (cur as { cause?: unknown }).cause, depth++) {
    const c = cur as { code?: unknown; name?: unknown };
    if (c.code === 4001 || c.name === "UserRejectedRequestError") return true;
  }
  return false;
}

function readThrown(e: unknown): Outcome {
  if (isRejection(e)) return { tone: "warn", title: "You declined in your wallet", lines: ["No payment was made."] };
  if (e instanceof WalletError) {
    if (e.code === "pending") return { tone: "warn", title: "Payment sent, not yet confirmed", lines: [e.message] };
    return { tone: "error", title: "The payment could not start", lines: [e.message] };
  }
  const msg = (e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? String(e);
  return { tone: "error", title: "The call stopped before it finished", lines: [msg] };
}

export interface SkillConsoleProps {
  agent: string;
  slug: string;
  skillId: string;
  priceUsd: string;
  endpoint: string;
  example: string;
}

export function SkillConsole({ agent, slug, skillId, priceUsd, endpoint, example }: SkillConsoleProps) {
  const ids = useId();
  const [text, setText] = useState(example);
  const [chosenRail, setRail] = useState<Rail>("hypercore");
  const [busy, setBusy] = useState<null | "trial" | "pay">(null);
  const [stage, setStage] = useState<PayStage | null>(null);
  const [failed, setFailed] = useState(false);
  const [payRail, setPayRail] = useState<Rail | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [remaining, setRemaining] = useState<number | null>(null);
  const live = useLiveCatalog();
  const { address, connector, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  const mounted = useMounted();
  const walletReady = mounted && isConnected && !!address && !!connector;

  const parsed = useMemo((): { ok: true; value: unknown } | { ok: false; message: string } => {
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }, [text]);

  const offered = live.state === "ready" && live.data.rails.length > 0 ? new Set(live.data.rails.map((r) => r.id)) : null;
  // $KOLY shows only once the server says it takes it; the HYPE rails show until the server says otherwise.
  const railOk = (r: Rail) => (r === "koly" ? !!offered?.has(r) : !offered || offered.has(r));
  const discount = useHolderDiscount(offered?.has("koly") && walletReady ? address! : null);
  const shownRails = RAILS.filter((r) => railOk(r.id));
  const firstOffered = shownRails[0]?.id;
  // Once the server says which rails it takes, a choice it does not take falls to the first rail it does.
  const rail = !railOk(chosenRail) && firstOffered ? firstOffered : chosenRail;

  async function runTrial() {
    if (!parsed.ok || busy) return;
    setBusy("trial");
    setOutcome(null);
    setStage(null);
    setPayRail(null);
    try {
      const r = await tryFree(agent, slug, parsed.value);
      const { outcome: o, remaining: left } = readTrial(r.status, r.body);
      setOutcome(o);
      if (left !== null) setRemaining(left);
    } catch (e) {
      setOutcome(readThrown(e));
    } finally {
      setBusy(null);
    }
  }

  async function runPaid() {
    if (!parsed.ok || busy) return;
    if (!walletReady) {
      openConnectModal?.();
      return;
    }
    setBusy("pay");
    setOutcome(null);
    setFailed(false);
    setPayRail(rail);
    setStage(null);
    try {
      const provider = (await connector!.getProvider()) as EIP1193Provider;
      const r = await payAndCall(endpoint, parsed.value, rail, { provider, address: address! }, (s) => setStage(s));
      const o = readPaid(r);
      setOutcome(o);
      if (r.status !== 200 && r.status !== 502) setFailed(true);
      if (r.status === 502 && !o.payment) setFailed(true);
    } catch (e) {
      setFailed(true);
      setOutcome(readThrown(e));
    } finally {
      setBusy(null);
    }
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void runTrial();
    }
  }

  const stages = payRail === "hypercore" ? CORE_STAGES : EVM_STAGES;
  const at = stage === "running" ? stages.findIndex(([s]) => s === "settling") : stages.findIndex(([s]) => s === stage);
  const stageState = (i: number): "done" | "active" | "upcoming" | "failed" => {
    if (at < 0) return "upcoming";
    if (stage === "done") return "done";
    if (i < at) return "done";
    if (i === at) return failed ? "failed" : busy === "pay" ? "active" : "done";
    return "upcoming";
  };

  const inputId = `${ids}-input`;
  const hintId = `${ids}-hint`;
  const errId = `${ids}-err`;
  const railNote = RAILS.find((r) => r.id === rail)?.how ?? "";

  return (
    <section className="counter" aria-labelledby={`${ids}-title`}>
      <header className="counter__head">
        <h2 id={`${ids}-title`}>Run this skill</h2>
        <code className="counter__endpoint">POST {endpoint}</code>
      </header>

      <div className="counter__input">
        <div className="counter__label-row">
          <label htmlFor={inputId}>Input, as JSON</label>
          <span className="counter__tools">
            <button type="button" className="text-button" disabled={!parsed.ok} onClick={() => parsed.ok && setText(pretty(parsed.value))}>
              Tidy
            </button>
            <button type="button" className="text-button" onClick={() => setText(example)}>
              Restore example
            </button>
          </span>
        </div>
        <textarea
          id={inputId}
          className="json-input"
          value={text}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          rows={Math.min(16, Math.max(7, text.split("\n").length + 1))}
          aria-invalid={!parsed.ok}
          aria-describedby={parsed.ok ? hintId : errId}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
        />
        {parsed.ok ? (
          <p id={hintId} className="counter__hint">
            Filled in with the example from the catalog. Ctrl+Enter (or Cmd+Enter) starts a free run.
          </p>
        ) : (
          <p id={errId} className="counter__error" role="status">
            Not valid JSON: {parsed.message}
          </p>
        )}
      </div>

      <div className="counter__choices">
        <div className="counter__choice">
          <h3>Free run</h3>
          <p>
            {remaining === null
              ? "The same rules and live data, with no payment. A few runs per day from each IP address."
              : remaining === 1
                ? "One free run left today."
                : remaining === 0
                  ? "No free runs left today."
                  : `${remaining} free runs left today.`}
          </p>
          <button type="button" className="btn" onClick={runTrial} disabled={!parsed.ok || busy !== null} aria-busy={busy === "trial"}>
            {busy === "trial" ? "Running" : "Run free"}
          </button>
        </div>

        <div className="counter__choice">
          <h3>
            Pay <span className="num">{formatUsd(priceUsd)}</span> and run
          </h3>
          {discount ? (
            <p className="counter__hint">
              Your $KOLY ({discount.tier}) takes {percent(discount.bps)} off: you pay <span className="num">{formatUsd(discountedPrice(priceUsd, discount.bps))}</span>.
            </p>
          ) : null}
          <fieldset className="rails-pick">
            <legend>How to pay</legend>
            <div className="rails-pick__options">
              {shownRails.map((r) => (
                <label key={r.id} className="rails-pick__option">
                  <input type="radio" name={`${ids}-rail`} value={r.id} checked={rail === r.id} disabled={!railOk(r.id) || busy !== null} onChange={() => setRail(r.id)} />
                  <span>{r.label}</span>
                </label>
              ))}
            </div>
            <p className="counter__hint">{railOk(rail) ? railNote : "This server does not accept this rail right now."}</p>
          </fieldset>
          <button type="button" className="btn btn--bronze" onClick={runPaid} disabled={!parsed.ok || busy !== null || !railOk(rail)} aria-busy={busy === "pay"}>
            {busy === "pay" ? "Paying" : walletReady ? "Pay and run" : "Connect wallet to pay"}
          </button>
        </div>
      </div>

      {payRail && (
        <div className="counter__stages">
          <ol className="ticks" aria-label="Payment progress">
            {stages.map(([s, label], i) => {
              const st = stageState(i);
              return (
                <li key={s} className="tick" data-state={st} aria-current={st === "active" ? "step" : undefined}>
                  <span className="tick__box" aria-hidden="true" />
                  <span>{label}</span>
                  <span className="visually-hidden">{st === "done" ? ", done" : st === "active" ? ", in progress" : st === "failed" ? ", stopped here" : ", not yet"}</span>
                </li>
              );
            })}
          </ol>
          <p className="counter__hint" role="status" aria-live="polite">
            {busy === "pay" && stage ? STAGE_TEXT[stage] : ""}
          </p>
        </div>
      )}

      <div className="counter__out" aria-live="polite">
        {outcome && <OutcomeView o={outcome} skillId={skillId} />}
      </div>
    </section>
  );
}

/** The connected wallet's $KOLY tier, when it has one. Null while loading, without a token, or below every tier. */
function useHolderDiscount(address: string | null): { tier: string; bps: number } | null {
  const [d, setD] = useState<{ address: string; tier: string; bps: number } | null>(null);
  useEffect(() => {
    if (!address) return;
    let alive = true;
    fetch(`/api/v1/token/holding?address=${address}`, { headers: { accept: "application/json" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { tier?: { name: string } | null; discountBps?: number } | null) => {
        if (alive && j?.tier && j.discountBps) setD({ address, tier: j.tier.name, bps: j.discountBps });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [address]);
  return d && d.address === address ? { tier: d.tier, bps: d.bps } : null;
}

/** The price after a discount, in dollars (display only; the server's quote is what is paid). */
function discountedPrice(priceUsd: string, bps: number): string {
  return String(Math.floor(Number(priceUsd) * (10_000 - bps) * 1e4) / 1e8);
}

function OutcomeView({ o, skillId }: { o: Outcome; skillId: string }) {
  const refundUrl = o.refund?.transaction && o.payment?.explorer && o.payment.transaction ? o.payment.explorer.replace(o.payment.transaction, o.refund.transaction) : null;
  return (
    <>
      <div className={`notice notice--${o.tone}`} role={o.tone === "ok" ? undefined : "alert"}>
        <p className="notice__title">{o.title}</p>
        {o.lines.map((l) => (
          <p key={l}>{l}</p>
        ))}
        {o.issues && o.issues.length > 0 && (
          <ul>
            {o.issues.map((i) => (
              <li key={`${i.path}:${i.message}`}>
                <code>{i.path || "(input)"}</code>: {i.message}
              </li>
            ))}
          </ul>
        )}
      </div>

      {(o.payment || o.meta) && (
        <dl className="receipt">
          {o.payment && (
            <>
              <div>
                <dt>Rail</dt>
                <dd>{o.payment.rail ?? o.payment.network}</dd>
              </div>
              <div>
                <dt>Payment</dt>
                <dd>
                  {o.payment.explorer ? (
                    <a href={o.payment.explorer} target="_blank" rel="noreferrer">
                      {shortHex(o.payment.transaction, 10, 8)}
                      <span className="visually-hidden"> (opens the explorer in a new tab)</span>
                    </a>
                  ) : (
                    shortHex(o.payment.transaction || "pending", 10, 8)
                  )}
                </dd>
              </div>
              {o.payment.payer && (
                <div>
                  <dt>Paid by</dt>
                  <dd>{shortHex(o.payment.payer, 8, 6)}</dd>
                </div>
              )}
            </>
          )}
          {o.refund && (
            <div>
              <dt>Refund</dt>
              <dd>
                {o.refund.status === "sent" ? "sent" : "queued"}
                {o.refund.transaction &&
                  (refundUrl ? (
                    <>
                      {", "}
                      <a href={refundUrl} target="_blank" rel="noreferrer">
                        {shortHex(o.refund.transaction, 10, 8)}
                        <span className="visually-hidden"> (opens the explorer in a new tab)</span>
                      </a>
                    </>
                  ) : (
                    `, ${shortHex(o.refund.transaction, 10, 8)}`
                  ))}
              </dd>
            </div>
          )}
          {o.meta?.ms !== undefined && (
            <div>
              <dt>Time</dt>
              <dd>{o.meta.ms} ms</dd>
            </div>
          )}
        </dl>
      )}

      {o.output !== undefined && <CodeBlock code={pretty(o.output)} lang="json" title={`Answer from ${skillId}`} label="Skill answer" />}
      {o.raw !== undefined && o.raw !== null && <CodeBlock code={pretty(o.raw)} lang="json" title="Response body" label="Response body" />}
    </>
  );
}

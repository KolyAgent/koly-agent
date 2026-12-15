"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useMounted } from "../lib/client-state.ts";
import type { OwnerSummary } from "../server/owner.ts";
import { formatRate, formatUsd, shortHex } from "../lib/format.ts";
import { CopyButton } from "./CopyButton.tsx";

// The owner's figures, read from /api/v1/owner/summary with the token kept in sessionStorage for this tab only.

const STORAGE_KEY = "koly-owner-token";
const EVERY_MS = 30_000;
const RAIL_NAME: Record<string, string> = { elysium: "Elysium", hyperevm: "HyperEVM", hypercore: "HyperCore" };
const RAILS = ["elysium", "hyperevm", "hypercore"] as const;
const STATE_TONE: Record<string, "ok" | "warn" | "bad"> = { settled: "ok", pending: "warn", claimed: "warn", failed: "bad" };

type Problem = { kind: "rejected" | "locked" | "absent" | "down"; text: string };

/** A HYPE amount cut to 8 decimals (HyperCore's precision), never rounded up. */
function hype(amount: string | null): string {
  if (amount === null) return "unknown";
  const [whole, frac = ""] = amount.split(".");
  const cut = frac.slice(0, 8).replace(/0+$/, "");
  if (whole === "0" && !cut && /[1-9]/.test(frac)) return "<0.00000001";
  return cut ? `${whole}.${cut}` : whole!;
}

function usd(estimate: string | null): string {
  return estimate === null ? "no price" : `about ${formatUsd(estimate)}`;
}

function when(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function calls(n: number): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? "call" : "calls"}`;
}

// "drop" readings forget the token at once, so polling never spends the allowance of attempts.
type Reading = { kind: "ok"; data: OwnerSummary } | { kind: "drop" | "down"; problem: Problem };

async function readSummary(token: string): Promise<Reading> {
  try {
    const r = await fetch("/api/v1/owner/summary", { cache: "no-store", headers: { accept: "application/json", authorization: `Bearer ${token}` } });
    if (r.status === 401) return { kind: "drop", problem: { kind: "rejected", text: "That token was not accepted. Nothing is kept; enter it again." } };
    if (r.status === 429) {
      const wait = Math.ceil(Number(r.headers.get("retry-after") ?? "900") / 60);
      return { kind: "drop", problem: { kind: "locked", text: `Too many wrong tokens from this address. Try again in about ${wait} ${wait === 1 ? "minute" : "minutes"}.` } };
    }
    if (r.status === 404) return { kind: "drop", problem: { kind: "absent", text: "This server has no owner summary. Set KOLY_OWNER_TOKEN and restart it." } };
    if (!r.ok) return { kind: "down", problem: { kind: "down", text: `The summary answered HTTP ${r.status}. The next attempt is in 30 seconds.` } };
    return { kind: "ok", data: (await r.json()) as OwnerSummary };
  } catch {
    return { kind: "down", problem: { kind: "down", text: "The summary did not answer. The next attempt is in 30 seconds." } };
  }
}

export function OwnerBook() {
  const ready = useMounted();
  // undefined until the visitor enters or forgets a token; until then the one kept for this tab applies.
  const [entered, setToken] = useState<string | null | undefined>(undefined);
  const token = entered !== undefined ? entered : ready ? sessionStorage.getItem(STORAGE_KEY) : null;
  const [draft, setDraft] = useState("");
  const [data, setData] = useState<OwnerSummary | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);

  const forget = useCallback(() => {
    sessionStorage.removeItem(STORAGE_KEY);
    setToken(null);
    setData(null);
    setCheckedAt(null);
  }, []);

  const apply = useCallback(
    (reading: Reading) => {
      busy.current = false;
      if (reading.kind === "ok") {
        setData(reading.data);
        setProblem(null);
      } else {
        if (reading.kind === "drop") forget();
        setProblem(reading.problem);
      }
      setLoading(false);
      setCheckedAt(new Date());
    },
    [forget],
  );

  const read = useCallback(
    (t: string) => {
      if (busy.current) return;
      busy.current = true;
      void readSummary(t).then(apply);
    },
    [apply],
  );

  useEffect(() => {
    if (!token) return;
    void read(token);
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      setLoading(true);
      void read(token);
    };
    const t = setInterval(tick, EVERY_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [token, read]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = draft.trim();
    if (!t) return;
    sessionStorage.setItem(STORAGE_KEY, t);
    setDraft("");
    setProblem(null);
    setToken(t);
  };

  return (
    <div className="owner">
      <form className="owner-key" onSubmit={submit}>
        {token ? (
          <div className="owner-key__held">
            <p>
              <span className="mark" data-tone={problem ? "warn" : data ? "ok" : undefined} aria-hidden="true" />
              Token held in this tab only. It is gone when the tab closes.
            </p>
            <button type="button" className="text-button" onClick={forget}>
              Forget token
            </button>
          </div>
        ) : (
          <>
            <label htmlFor="owner-token">Owner token</label>
            <div className="owner-key__row">
              <input
                id="owner-token"
                className="owner-key__input"
                type="password"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                disabled={!ready || problem?.kind === "locked"}
                aria-describedby="owner-token-hint"
              />
              <button type="submit" className="btn btn--bronze" disabled={!ready || !draft.trim()}>
                Open the book
              </button>
            </div>
            <p id="owner-token-hint" className="counter__hint">
              The value of <code>KOLY_OWNER_TOKEN</code> on the server. Kept in this tab's session storage and sent only to this site.
            </p>
          </>
        )}
      </form>

      {problem && (
        <div className={`notice ${problem.kind === "down" ? "notice--warn" : "notice--error"}`} role="alert">
          <p>{problem.text}</p>
        </div>
      )}

      {token && checkedAt && (
        <p className="owner__when" role="status" aria-live="polite">
          Last reading {checkedAt.toISOString().slice(11, 19)} UTC{loading ? ". Reading again." : `. Read again every ${EVERY_MS / 1000} seconds while this tab is visible.`}
        </p>
      )}

      {token && data && <Summary data={data} />}
    </div>
  );
}

function Summary({ data }: { data: OwnerSummary }) {
  const { totals, refunds } = data;
  const queued = refunds.queued;
  const maxDay = Math.max(0, ...data.days.map((d) => Number(d.hype)));

  return (
    <>
      {queued.length > 0 && (
        <section className="owner__part owner-refunds" aria-labelledby="owner-refunds">
          <h2 id="owner-refunds" className="section__title">
            {queued.length === 1 ? "One refund to send by hand" : `${queued.length} refunds to send by hand`}
          </h2>
          <p className="owner__note">
            These runs failed after the payment settled, and the refund could not be sent automatically. Send each amount back to the payer on the same rail, from the receiving
            address. Together: {hype(refunds.queuedTotal.hype)} HYPE.
          </p>
          <div className="table-scroll">
            <table className="book book--stack">
              <caption className="visually-hidden">Refunds waiting to be sent</caption>
              <thead>
                <tr>
                  <th scope="col">Queued</th>
                  <th scope="col">Rail</th>
                  <th scope="col">Send to</th>
                  <th scope="col">Amount</th>
                  <th scope="col">Payment</th>
                  <th scope="col">Skill and reason</th>
                </tr>
              </thead>
              <tbody>
                {queued.map((q) => (
                  <tr key={`${q.network}:${q.paymentTx ?? q.quoteId}`}>
                    <td className="num">{when(q.at)}</td>
                    <td data-label="Rail">{RAIL_NAME[q.rail] ?? q.rail}</td>
                    <td data-label="Send to">
                      <span className="owner__addr">
                        {q.payerUrl ? <a href={q.payerUrl} rel="noreferrer" target="_blank"><code>{q.payer}</code></a> : <code>{q.payer}</code>}
                        <CopyButton text={q.payer} label="Copy address" />
                      </span>
                    </td>
                    <td data-label="Amount">
                      <div>
                        <span className="owner__addr">
                          <span className="num">{hype(q.hype)} HYPE</span>
                          {q.hype && <CopyButton text={q.hype} label="Copy" />}
                        </span>
                        <span className="owner__sub num">
                          {q.baseUnits} base units{q.decimals !== null ? `, ${q.decimals} decimals` : ""}
                        </span>
                      </div>
                    </td>
                    <td data-label="Payment">
                      {q.paymentTx ? q.paymentUrl ? <a href={q.paymentUrl} rel="noreferrer" target="_blank" title={q.paymentTx}><code>{shortHex(q.paymentTx, 10, 6)}</code></a> : <code>{shortHex(q.paymentTx, 10, 6)}</code> : "no hash"}
                    </td>
                    <td data-label="Skill and reason">
                      <div>
                        <code>{q.skill}</code>
                        <span className="owner__sub">
                          Run failed: {q.reason}
                          {q.sendError ? `. Refund not sent: ${q.sendError}` : ""}
                        </span>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="owner__part figures" aria-labelledby="owner-figures">
        <div className="figures__head">
          <h2 id="owner-figures">Takings</h2>
          <p className="num">{data.network === "mainnet" ? "Mainnet" : "Testnet"}{data.hypeUsd ? `, HYPE at ${formatRate(data.hypeUsd)}` : ", no HYPE price right now"}</p>
        </div>
        <dl className="figures__grid">
          {[
            { label: "Today (UTC)", f: totals.today },
            { label: "Last 7 days", f: totals.last7Days },
            { label: "All time", f: totals.all },
          ].map(({ label, f }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                <span className="figures__hype num">{hype(f.hype)}</span> <span className="figures__unit">HYPE</span>
                <span className="figures__sub">
                  {calls(f.count)}, {usd(f.usdEstimate)}
                </span>
              </dd>
            </div>
          ))}
        </dl>

        <div className="table-scroll">
          <table className="book book--stack">
            <caption className="visually-hidden">Settled payments by rail</caption>
            <thead>
              <tr>
                <th scope="col">Rail</th>
                <th scope="col">Settled calls</th>
                <th scope="col">HYPE</th>
                <th scope="col">In dollars, estimated</th>
              </tr>
            </thead>
            <tbody>
              {totals.rails.map((r) => (
                <tr key={r.rail}>
                  <th scope="row">{RAIL_NAME[r.rail]}</th>
                  <td className="num" data-label="Settled calls">{r.settled.toLocaleString("en-US")}</td>
                  <td className="num" data-label="HYPE">{hype(r.hype)}</td>
                  <td className="num" data-label="In dollars, estimated">{r.usdEstimate === null ? "no price" : formatUsd(r.usdEstimate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <dl className="receipt">
          {(["settled", "pending", "failed", "claimed"] as const).map((s) => (
            <div key={s}>
              <dt>
                <span className="mark" data-tone={data.statuses[s] > 0 ? STATE_TONE[s] : undefined} aria-hidden="true" />
                {s[0]!.toUpperCase() + s.slice(1)}
              </dt>
              <dd>{data.statuses[s]}</dd>
            </div>
          ))}
          <div>
            <dt>Refunds waiting</dt>
            <dd>{refunds.queuedTotal.count === 0 ? "none" : `${refunds.queuedTotal.count}, ${hype(refunds.queuedTotal.hype)} HYPE`}</dd>
          </div>
          <div>
            <dt>Refunds sent</dt>
            <dd>{refunds.sent.count === 0 ? "none" : `${refunds.sent.count}, ${hype(refunds.sent.hype)} HYPE`}</dd>
          </div>
          <div>
            <dt>Free runs today</dt>
            <dd>
              {data.freeRuns.perDay === 0
                ? "off"
                : `${data.freeRuns.runs} from ${data.freeRuns.addresses} ${data.freeRuns.addresses === 1 ? "address" : "addresses"}, ${data.freeRuns.perDay} allowed each`}
            </dd>
          </div>
        </dl>
        <p className="owner__note">
          {data.usdNote} Pending and claimed payments are not counted until they settle.
          {data.freeRuns.perDay > 0 ? " Free runs are counted since the last restart." : ""}
        </p>
      </section>

      <section className="owner__part" aria-labelledby="owner-skills">
        <h2 id="owner-skills" className="section__title">By skill</h2>
        {data.skills.length === 0 ? (
          <p className="owner__note">No settled calls yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="book book--stack">
              <caption className="visually-hidden">Settled calls and HYPE by skill and rail</caption>
              <thead>
                <tr>
                  <th scope="col">Skill</th>
                  <th scope="col">Calls</th>
                  {RAILS.map((r) => (
                    <th scope="col" key={r}>{RAIL_NAME[r]}</th>
                  ))}
                  <th scope="col">HYPE in all</th>
                </tr>
              </thead>
              <tbody>
                {data.skills.map((s) => (
                  <tr key={s.skill}>
                    <th scope="row"><code>{s.skill}</code></th>
                    <td className="num" data-label="Calls">{s.count}</td>
                    {RAILS.map((r) => (
                      <td className="num" data-label={RAIL_NAME[r]} key={r}>
                        {s.rails[r].count === 0 ? <span className="owner__nil">none</span> : `${hype(s.rails[r].hype)} (${s.rails[r].count})`}
                      </td>
                    ))}
                    <td className="num" data-label="HYPE in all">{hype(s.hype)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="owner__part" aria-labelledby="owner-days">
        <h2 id="owner-days" className="section__title">Last 30 days</h2>
        <p className="owner__note">Settled calls per UTC day, newest first.</p>
        <table className="book owner-days">
          <caption className="visually-hidden">Settled calls and HYPE per day</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Calls</th>
              <th scope="col">HYPE</th>
            </tr>
          </thead>
          <tbody>
            {data.days.map((d) => (
              <tr key={d.day} data-empty={d.count === 0 || undefined}>
                <th scope="row" className="num">{d.day}</th>
                <td className="num">{d.count}</td>
                <td className="num">
                  <div className="owner-days__hype">
                    <span>{hype(d.hype)}</span>
                    <span className="owner-days__track" aria-hidden="true">
                      {d.count > 0 && <span className="owner-days__bar" style={{ width: `${maxDay > 0 ? Math.max(2, Math.round((Number(d.hype) / maxDay) * 100)) : 0}%` }} />}
                    </span>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="owner__part" aria-labelledby="owner-recent">
        <h2 id="owner-recent" className="section__title">Recent payments</h2>
        <p className="owner__note">The latest {data.recent.length === 50 ? "50" : data.recent.length} in any state, newest first. Times are UTC.</p>
        {data.recent.length > 0 && (
          <div className="table-scroll">
            <table className="book book--stack">
              <caption className="visually-hidden">Recent payments</caption>
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">Rail</th>
                  <th scope="col">Skill</th>
                  <th scope="col">Payer</th>
                  <th scope="col">HYPE</th>
                  <th scope="col">State</th>
                  <th scope="col">Transaction</th>
                </tr>
              </thead>
              <tbody>
                {data.recent.map((p, i) => (
                  <tr key={`${p.at}:${p.transaction ?? i}`}>
                    <td className="num">{when(p.at)}</td>
                    <td data-label="Rail">{p.rail ? RAIL_NAME[p.rail] : p.network}</td>
                    <td data-label="Skill"><code>{p.skill}</code></td>
                    <td data-label="Payer">
                      {p.payer ? p.payerUrl ? <a href={p.payerUrl} rel="noreferrer" target="_blank" title={p.payer}><code>{shortHex(p.payer)}</code></a> : <code title={p.payer}>{shortHex(p.payer)}</code> : "unknown"}
                    </td>
                    <td className="num" data-label="HYPE">{hype(p.hype)}</td>
                    <td data-label="State">
                      <div>
                        <span className="mark" data-tone={STATE_TONE[p.status]} aria-hidden="true" />
                        {p.status}
                        {p.detail && <span className="owner__sub">{p.detail}</span>}
                      </div>
                    </td>
                    <td data-label="Transaction">
                      {p.transaction ? p.explorer ? <a href={p.explorer} rel="noreferrer" target="_blank" title={p.transaction}><code>{shortHex(p.transaction)}</code></a> : <code title={p.transaction}>{shortHex(p.transaction)}</code> : <span className="owner__nil">none yet</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data.payTo && (
          <p className="quiet">
            Payments go to <code>{data.payTo}</code>{data.paymentsOpen ? "." : ". Paid calls are closed on this server at the moment."}
          </p>
        )}
      </section>
    </>
  );
}

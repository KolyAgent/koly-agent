"use client";

import { useConnectModal } from "@rainbow-me/rainbowkit";
import { useEffect, useId, useState } from "react";
import { useAccount, useSignTypedData, useSwitchChain } from "wagmi";
import { useMounted } from "../lib/client-state.ts";
import { shortHex } from "../lib/format.ts";
import { GOVERNANCE, KOLY_TOKEN, VOTE_TYPES, percent, type HolderTier } from "../lib/token.ts";

// The live half of the token page: price, an address's tier, the buyback ledger and votes. Everything comes from the
// public /api/v1/token and /api/v1/governance endpoints, so the page shows what an agent would read.

interface TokenInfo {
  live: boolean;
  priceUsd: string | null;
  buyback?: {
    shareBps: number;
    cadence: string;
    wallet: string | null;
    ledger: { wallet: string; total: string; count: number; transfers: { hash: string; from: string; amount: string; at: number }[] } | null;
    error: string | null;
  };
}

interface Holding {
  address: string;
  amount: string;
  usd: string | null;
  tier: HolderTier | null;
  discountBps: number;
  next: { tier: HolderTier; usdToGo: string } | null;
}

interface ProposalView {
  id: string;
  title: string;
  summary: string;
  options: { id: string; label: string }[];
  opensAt: string;
  closesAt: string;
  state: "upcoming" | "open" | "closed";
  tally: { final: boolean; voters: number; options: Record<string, string>; total: string };
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: 4 });
const usd2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const qtySmall = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 4 });
const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function money(s: string | null, small = false): string {
  if (s === null) return "unknown";
  const n = Number(s);
  return small || n < 1 ? usd.format(n) : usd2.format(n);
}

function tokens(s: string): string {
  const n = Number(s);
  return n !== 0 && Math.abs(n) < 1 ? qtySmall.format(n) : qty.format(n);
}

// One request for the token summary, shared by every part of the page that needs it.
let tokenInfo: Promise<TokenInfo | null> | null = null;
function loadTokenInfo(): Promise<TokenInfo | null> {
  tokenInfo ??= fetch("/api/v1/token")
    .then((r) => (r.ok ? (r.json() as Promise<TokenInfo>) : null))
    .catch(() => null);
  return tokenInfo;
}

function useTokenInfo(): TokenInfo | null | undefined {
  const [info, setInfo] = useState<TokenInfo | null | undefined>(undefined);
  useEffect(() => {
    let current = true;
    void loadTokenInfo().then((i) => current && setInfo(i));
    return () => {
      current = false;
    };
  }, []);
  return info;
}

export function TokenPrice() {
  const info = useTokenInfo();
  if (!info?.priceUsd) return null;
  return (
    <p className="koly-price">
      <span className="num">{money(info.priceUsd, true)}</span> per $KOLY, live from Montra
    </p>
  );
}

export function HolderCheck() {
  const { address: connected } = useAccount();
  const mounted = useMounted();
  const inputId = useId();
  const [typed, setTyped] = useState("");
  const [result, setResult] = useState<{ state: "idle" } | { state: "loading" } | { state: "done"; holding: Holding } | { state: "error"; message: string }>({ state: "idle" });

  async function check(address: string) {
    const a = address.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return setResult({ state: "error", message: "Enter a wallet address: 0x followed by 40 hex characters." });
    setResult({ state: "loading" });
    try {
      const r = await fetch(`/api/v1/token/holding?address=${a}`);
      const body = (await r.json()) as Holding & { error?: { message: string } };
      if (!r.ok) return setResult({ state: "error", message: body.error?.message ?? "The tier could not be read; try again in a moment." });
      setResult({ state: "done", holding: body });
    } catch {
      setResult({ state: "error", message: "The tier could not be read; try again in a moment." });
    }
  }

  return (
    <div className="koly-check">
      <form
        className="koly-check__form"
        onSubmit={(e) => {
          e.preventDefault();
          void check(typed);
        }}
      >
        <label htmlFor={inputId}>Wallet address</label>
        <div className="koly-check__row">
          <input id={inputId} className="ask__input" placeholder="0x…" spellCheck={false} autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
          <button className="btn" type="submit">
            Check tier
          </button>
          {mounted && connected ? (
            <button
              className="text-button"
              type="button"
              onClick={() => {
                setTyped(connected);
                void check(connected);
              }}
            >
              Use my wallet ({shortHex(connected)})
            </button>
          ) : null}
        </div>
      </form>
      <div aria-live="polite">
        {result.state === "loading" ? <p className="quiet">Reading the balance on Elysium…</p> : null}
        {result.state === "error" ? (
          <div className="notice notice--error">
            <p>{result.message}</p>
          </div>
        ) : null}
        {result.state === "done" ? <HoldingView h={result.holding} /> : null}
      </div>
    </div>
  );
}

function HoldingView({ h }: { h: Holding }) {
  return (
    <div className={h.tier ? "notice notice--ok" : "notice"}>
      <p className="notice__title">
        {h.tier ? `${h.tier.name}: ${percent(h.discountBps)} off every paid call` : "No tier yet: calls are full price"}
      </p>
      <p>
        {shortHex(h.address)} holds <span className="num">{tokens(h.amount)}</span> $KOLY, worth <span className="num">{money(h.usd)}</span>.
        {h.next ? (
          <>
            {" "}
            <span className="num">{money(h.next.usdToGo)}</span> more reaches {h.next.tier.name} ({percent(h.next.tier.discountBps)} off).
          </>
        ) : null}
      </p>
      {h.usd === null ? <p>The price could not be read just now, so no tier is applied until it can.</p> : null}
    </div>
  );
}

export function BuybackLedgerView() {
  const info = useTokenInfo();
  if (info === undefined) return <p className="quiet">Reading the buyback wallet…</p>;
  const b = info?.buyback;
  if (!b) return <p className="quiet">The buyback ledger could not be loaded; try again later.</p>;
  if (!b.wallet) return <p className="quiet">The buyback wallet is published here before the first buyback.</p>;
  return (
    <>
      <p className="koly-wallet">
        Buyback wallet{" "}
        <a className="ink-link" href={KOLY_TOKEN.explorerUrl(b.wallet)} target="_blank" rel="noopener noreferrer">
          <code>{b.wallet}</code>
        </a>
      </p>
      {b.error ? (
        <div className="notice notice--warn">
          <p>{b.error}</p>
        </div>
      ) : null}
      {b.ledger ? (
        <>
          <dl className="tally koly-tally">
            <div>
              <dt>Bought back so far</dt>
              <dd className="num">{tokens(b.ledger.total)} $KOLY</dd>
            </div>
            <div>
              <dt>Buybacks</dt>
              <dd className="num">{b.ledger.count}</dd>
            </div>
          </dl>
          {b.ledger.transfers.length ? (
            <div className="table-scroll">
              <table className="book">
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">$KOLY bought</th>
                    <th scope="col">Transaction</th>
                  </tr>
                </thead>
                <tbody>
                  {b.ledger.transfers.map((t) => (
                    <tr key={t.hash}>
                      <th scope="row">{day.format(new Date(t.at * 1000))}</th>
                      <td className="num">{tokens(t.amount)}</td>
                      <td>
                        <a className="ink-link" href={KOLY_TOKEN.txUrl(t.hash)} target="_blank" rel="noopener noreferrer">
                          {shortHex(t.hash, 10, 6)}
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="quiet">No buyback yet. The first one is listed here as soon as it lands.</p>
          )}
        </>
      ) : null}
    </>
  );
}

export function Votes() {
  const [proposals, setProposals] = useState<ProposalView[] | null | undefined>(undefined);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let current = true;
    fetch("/api/v1/governance")
      .then((r) => (r.ok ? (r.json() as Promise<{ proposals?: ProposalView[] }>) : null))
      .then((b) => current && setProposals(b?.proposals ?? null))
      .catch(() => current && setProposals(null));
    return () => {
      current = false;
    };
  }, [reload]);
  if (proposals === undefined) return <p className="quiet">Loading the votes…</p>;
  if (proposals === null) return <p className="quiet">The votes could not be loaded; try again later.</p>;
  if (!proposals.length) return <p className="quiet">No vote is open. New proposals are posted here and on X.</p>;
  return (
    <div className="koly-votes">
      {proposals.map((p) => (
        <ProposalCard key={p.id} p={p} onVoted={() => setReload((n) => n + 1)} />
      ))}
    </div>
  );
}

function stateLine(p: ProposalView): string {
  if (p.state === "upcoming") return `Opens ${day.format(new Date(p.opensAt))}`;
  if (p.state === "open") return `Open until ${day.format(new Date(p.closesAt))}`;
  return p.tally.final ? `Closed ${day.format(new Date(p.closesAt))}, final count` : `Closed ${day.format(new Date(p.closesAt))}, counting`;
}

type VoteStatus = { state: "idle" } | { state: "busy"; message: string } | { state: "done"; message: string } | { state: "error"; message: string };

function ProposalCard({ p, onVoted }: { p: ProposalView; onVoted: () => void }) {
  const { address, chainId } = useAccount();
  const mounted = useMounted();
  const { openConnectModal } = useConnectModal();
  const { switchChainAsync } = useSwitchChain();
  const { signTypedDataAsync } = useSignTypedData();
  const [choice, setChoice] = useState<string>("");
  const [status, setStatus] = useState<VoteStatus>({ state: "idle" });
  const group = useId();
  const total = Number(p.tally.total);

  async function vote() {
    if (!address) return openConnectModal?.();
    if (!choice) return setStatus({ state: "error", message: "Pick an option first." });
    try {
      if (chainId !== GOVERNANCE.domain.chainId) {
        setStatus({ state: "busy", message: "Switch your wallet to Elysium…" });
        await switchChainAsync({ chainId: GOVERNANCE.domain.chainId });
      }
      setStatus({ state: "busy", message: "Sign the vote in your wallet…" });
      const issuedAt = Math.floor(Date.now() / 1000);
      const signature = await signTypedDataAsync({
        account: address,
        domain: GOVERNANCE.domain,
        types: VOTE_TYPES,
        primaryType: "Vote",
        message: { proposal: p.id, choice, voter: address, issuedAt: BigInt(issuedAt) },
      });
      setStatus({ state: "busy", message: "Recording the vote…" });
      const r = await fetch("/api/v1/governance/vote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proposal: p.id, choice, voter: address, issuedAt, signature }),
      });
      const body = (await r.json()) as { vote?: { weight: string }; error?: { message: string } };
      if (!r.ok || !body.vote) return setStatus({ state: "error", message: body.error?.message ?? "The vote was not recorded; try again." });
      setStatus({ state: "done", message: "Your vote is recorded. You can change it until the vote closes." });
      onVoted();
    } catch (e) {
      const declined = /reject|denied|declined|cancel/i.test((e as Error).message ?? "");
      setStatus({ state: "error", message: declined ? "You declined in the wallet. No vote was sent." : "The wallet could not sign the vote." });
    }
  }

  return (
    <article className="koly-vote" aria-labelledby={`${group}-title`}>
      <header className="koly-vote__head">
        <h3 id={`${group}-title`}>{p.title}</h3>
        <p className="quiet">
          {stateLine(p)}. {p.tally.voters} {p.tally.voters === 1 ? "wallet has" : "wallets have"} voted.
        </p>
      </header>
      <p>{p.summary}</p>
      <fieldset className="koly-vote__options" disabled={p.state !== "open" || status.state === "busy"}>
        <legend className="visually-hidden">Options</legend>
        {p.options.map((o) => {
          const amount = p.tally.options[o.id] ?? "0";
          const share = total > 0 ? Number(amount) / total : 0;
          return (
            <label key={o.id} className="koly-vote__option" data-picked={choice === o.id}>
              {p.state === "open" ? <input type="radio" name={group} value={o.id} checked={choice === o.id} onChange={() => setChoice(o.id)} /> : null}
              <span className="koly-vote__label">{o.label}</span>
              <span className="koly-vote__count num">
                {tokens(amount)} $KOLY ({Math.round(share * 100)}%)
              </span>
              <span className="koly-vote__bar" aria-hidden="true" style={{ inlineSize: `${share * 100}%` }} />
            </label>
          );
        })}
      </fieldset>
      {p.state === "open" ? (
        <div className="koly-vote__act">
          <button className="btn btn--bronze" type="button" onClick={() => void vote()} disabled={status.state === "busy"}>
            {mounted && address ? "Sign and vote" : "Connect a wallet to vote"}
          </button>
          <div aria-live="polite">
            {status.state === "busy" ? <p className="quiet">{status.message}</p> : null}
            {status.state === "done" ? <p className="koly-vote__ok">{status.message}</p> : null}
            {status.state === "error" ? <p className="koly-vote__err">{status.message}</p> : null}
          </div>
        </div>
      ) : null}
    </article>
  );
}

"use client";

import { elysium, hyperEvm } from "@kolyagent/pay";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useAccount, useSignMessage } from "wagmi";
import { shortHype, useRailBalances } from "../lib/balances.ts";
import { useMounted } from "../lib/client-state.ts";
import { PAYER_AUTH_TTL_MS, payerAuthMessage, type PayerAuth } from "../lib/payer-auth.ts";
import type { PayerHistory } from "../server/payer.ts";
import { shortAddress } from "./WalletButton.tsx";

// The connected wallet's page: HYPE on each rail, and the paid calls this server recorded for the address. The history
// needs one free signature, kept for this tab only until it expires.

const STORE = "koly:payer-auth";

function savedAuth(address: string): PayerAuth | null {
  try {
    const a = JSON.parse(sessionStorage.getItem(STORE) ?? "null") as PayerAuth | null;
    if (!a || a.address.toLowerCase() !== address.toLowerCase()) return null;
    if (Date.now() - Date.parse(a.issuedAt) > PAYER_AUTH_TTL_MS - 30_000) return null;
    return a;
  } catch {
    return null;
  }
}

type Load = { state: "idle" } | { state: "signing" } | { state: "loading" } | { state: "ready"; data: PayerHistory } | { state: "error"; message: string };

const STATUS: Record<string, string> = { settled: "Paid", pending: "Waiting for the chain", failed: "Not paid" };

function when(iso: string) {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** The wallet's payments, or why they could not be read. Never rejects. A refused signature is dropped from storage. */
async function fetchHistory(auth: PayerAuth): Promise<Load> {
  try {
    const r = await fetch("/api/v1/payments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(auth) });
    const body = (await r.json().catch(() => null)) as (PayerHistory & { error?: { message: string } }) | null;
    if (r.ok && body) return { state: "ready", data: body };
    sessionStorage.removeItem(STORE);
    return { state: "error", message: body?.error?.message ?? `The server answered ${r.status}.` };
  } catch {
    return { state: "error", message: "The payments service did not answer. Try again in a moment." };
  }
}

export function AccountPayments() {
  const { address, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { signMessageAsync } = useSignMessage();
  const balances = useRailBalances(address);
  const [load, setLoad] = useState<Load>({ state: "idle" });
  const mounted = useMounted();
  // A new address starts over: a signature still valid for it loads at once, anything else waits for a click.
  const [loadFor, setLoadFor] = useState<string | undefined>(undefined);
  if (loadFor !== address) {
    setLoadFor(address);
    setLoad(address && savedAuth(address) ? { state: "loading" } : { state: "idle" });
  }

  async function show() {
    if (!address) return;
    let auth = savedAuth(address);
    if (!auth) {
      setLoad({ state: "signing" });
      try {
        const issuedAt = new Date().toISOString();
        const signature = await signMessageAsync({ account: address, message: payerAuthMessage(address, issuedAt) });
        auth = { address, issuedAt, signature };
        sessionStorage.setItem(STORE, JSON.stringify(auth));
      } catch (e) {
        const declined = /reject|denied|declined|cancel/i.test((e as Error).message ?? "");
        return setLoad({ state: "error", message: declined ? "You declined the signature. Nothing was sent." : "The wallet could not sign the message." });
      }
    }
    setLoad({ state: "loading" });
    setLoad(await fetchHistory(auth));
  }

  // An answer for a wallet that is no longer connected is dropped.
  useEffect(() => {
    const saved = address ? savedAuth(address) : null;
    if (!saved) return;
    let current = true;
    void fetchHistory(saved).then((next) => current && setLoad(next));
    return () => {
      current = false;
    };
  }, [address]);

  if (!mounted || !isConnected || !address) {
    return (
      <div className="account-empty">
        <p className="account-empty__title">Connect a wallet to see its payments</p>
        <p>Connecting only reads your address. Koly never asks for a payment until you run a paid skill and approve it in your wallet.</p>
        <button type="button" className="btn btn--bronze" onClick={() => openConnectModal?.()}>
          Connect wallet
        </button>
      </div>
    );
  }

  return (
    <div className="account">
      <section className="account__card" aria-labelledby="acct-bal">
        <div className="account__who">
          <h2 id="acct-bal">HYPE in {shortAddress(address)}</h2>
          <p>Calls are paid from these balances. Gas on Elysium and HyperEVM is paid in HYPE too.</p>
        </div>
        <ul className="account__balances">
          {balances.map((b) => (
            <li key={b.rail}>
              <span className="account__rail">{b.label}</span>
              <span className="account__amount num">{b.loading ? "…" : b.hype === null ? "n/a" : shortHype(b.hype)}</span>
              <span className="account__unit">HYPE</span>
            </li>
          ))}
        </ul>
        <p className="account__links">
          On the explorers:{" "}
          <a href={`${elysium.blockExplorers?.default.url}/address/${address}`} target="_blank" rel="noopener noreferrer">
            Elysium
          </a>
          ,{" "}
          <a href={`${hyperEvm.blockExplorers?.default.url}/address/${address}`} target="_blank" rel="noopener noreferrer">
            HyperEVM
          </a>
          ,{" "}
          <a href={`https://app.hyperliquid.xyz/explorer/address/${address}`} target="_blank" rel="noopener noreferrer">
            HyperCore
          </a>
        </p>
      </section>

      <section className="account__card" aria-labelledby="acct-pay">
        <div className="account__who">
          <h2 id="acct-pay">Paid calls</h2>
          <p>Every call this wallet paid for, the rail it used, and any refund. Payments made by your agents from the same address show here too.</p>
        </div>

        {load.state === "ready" ? (
          load.data.payments.length === 0 ? (
            <div className="account__none">
              <p>No paid calls from this address yet.</p>
              <Link href="/agents" className="btn">
                Pick a skill
              </Link>
            </div>
          ) : (
            <>
              <p className="account__sum">
                <span className="num">{load.data.total.settled}</span> paid {load.data.total.settled === 1 ? "call" : "calls"}, <span className="num">{shortHype(load.data.total.hype)}</span> HYPE in all
              </p>
              <div className="table-scroll">
                <table className="account__table">
                  <thead>
                    <tr>
                      <th scope="col">When</th>
                      <th scope="col">Skill</th>
                      <th scope="col">Rail</th>
                      <th scope="col">Paid</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {load.data.payments.map((p, i) => (
                      <tr key={`${p.transaction ?? "x"}-${i}`}>
                        <td className="num">{when(p.at)}</td>
                        <td>
                          <Link href={`/skills/${p.skill}`}>{p.skill}</Link>
                        </td>
                        <td>{p.railLabel.replace(/^HYPE on /, "")}</td>
                        <td className="num">
                          {p.explorer ? (
                            <a href={p.explorer} target="_blank" rel="noopener noreferrer">
                              {p.hype ? shortHype(p.hype) : "?"} HYPE
                            </a>
                          ) : (
                            `${p.hype ? shortHype(p.hype) : "?"} HYPE`
                          )}
                        </td>
                        <td>
                          <span className="account__status" data-status={p.refund ? "refund" : p.status}>
                            {p.refund ? (p.refund.status === "sent" ? "Refunded" : "Refund queued") : (STATUS[p.status] ?? p.status)}
                          </span>
                          {p.refund?.explorer && (
                            <a className="account__refund" href={p.refund.explorer} target="_blank" rel="noopener noreferrer">
                              refund tx
                            </a>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )
        ) : (
          <div className="account__gate">
            <p>
              To show this list, sign one message with your wallet. Signing is free: it sends nothing and approves nothing. It only proves the address is yours, so nobody else can see which
              skills you paid for.
            </p>
            <button type="button" className="btn btn--bronze" onClick={show} disabled={load.state === "signing" || load.state === "loading"} aria-busy={load.state !== "idle" && load.state !== "error"}>
              {load.state === "signing" ? "Waiting for your wallet…" : load.state === "loading" ? "Loading…" : "Sign and show my payments"}
            </button>
            {load.state === "error" && (
              <p className="account__error" role="alert">
                {load.message}
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

"use client";

import { elysium, hyperEvm } from "@kolyagent/pay";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { useAccount, useDisconnect, useSwitchChain } from "wagmi";
import { shortHype, useRailBalances } from "../lib/balances.ts";
import { useMounted } from "../lib/client-state.ts";
import { CopyButton } from "./CopyButton.tsx";

// The masthead's wallet button. Connecting only reads the address: it never asks for a signature or a transaction.
// Once connected, the panel shows HYPE on each payment rail, the chain the wallet is on, and the wallet's payments.

const CHAINS = [elysium, hyperEvm];

export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function WalletButton() {
  const { address, chainId, isConnected, connector } = useAccount();
  const { openConnectModal, connectModalOpen } = useConnectModal();
  const { disconnect } = useDisconnect();
  const { switchChain, isPending: switching } = useSwitchChain();
  const balances = useRailBalances(address);
  const mounted = useMounted();
  const root = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const path = usePathname();
  // The panel remembers the page and wallet it was opened for, so a new page or a new wallet closes it.
  const place = `${path} ${address ?? ""}`;
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === place;
  const setOpen = (next: boolean) => setOpenFor(next ? place : null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpenFor(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpenFor(null);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Before hydration the wallet state is unknown: render the disconnected button so the markup matches the server's.
  if (!mounted || !isConnected || !address) {
    return (
      <button type="button" className="btn wallet-btn" onClick={() => openConnectModal?.()} disabled={connectModalOpen} aria-busy={connectModalOpen}>
        <span className="wallet-btn__dot" aria-hidden="true" />
        Connect wallet
      </button>
    );
  }

  const onChain = CHAINS.find((c) => c.id === chainId);
  const main = balances.find((b) => b.rail === (onChain?.id === hyperEvm.id ? "hyperevm" : "elysium"));

  return (
    <div className="wallet" ref={root}>
      <button type="button" className="btn wallet-btn wallet-btn--on" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
        <span className="wallet-btn__dot" aria-hidden="true" />
        <span className="wallet-btn__addr num">{shortAddress(address)}</span>
        {main?.hype !== null && main?.hype !== undefined && <span className="wallet-btn__bal num">{shortHype(main.hype)} HYPE</span>}
      </button>
      <div className="wallet__panel" id={panelId} hidden={!open}>
        <div className="wallet__head">
          <p className="wallet__label">Connected{connector ? ` with ${connector.name}` : ""}</p>
          <p className="wallet__addr num">
            {shortAddress(address)}
            <CopyButton text={address} />
          </p>
        </div>

        <ul className="wallet__balances">
          {balances.map((b) => (
            <li key={b.rail}>
              <span>{b.label}</span>
              <span className="num">{b.loading ? "…" : b.hype === null ? "n/a" : `${shortHype(b.hype)} HYPE`}</span>
            </li>
          ))}
        </ul>

        <div className="wallet__chain">
          <p className="wallet__label">Wallet network</p>
          <div className="wallet__chains" role="group" aria-label="Switch network">
            {CHAINS.map((c) => (
              <button key={c.id} type="button" className="wallet__chip" aria-pressed={chainId === c.id} disabled={switching || chainId === c.id} onClick={() => switchChain({ chainId: c.id })}>
                {c.name}
              </button>
            ))}
          </div>
          {!onChain && <p className="wallet__note">Your wallet is on another network. Koly asks it to switch when you pay.</p>}
        </div>

        <div className="wallet__actions">
          <Link href="/account" className="btn btn--bronze" onClick={() => setOpen(false)}>
            Your payments
          </Link>
          <button
            type="button"
            className="btn"
            onClick={() => {
              disconnect();
              setOpen(false);
            }}
          >
            Disconnect
          </button>
        </div>
      </div>
    </div>
  );
}

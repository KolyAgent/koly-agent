"use client";

import { elysium, hyperEvm, MAINNET_RAILS } from "@kolyagent/pay";
import { useQuery } from "@tanstack/react-query";
import { formatUnits, type Address } from "viem";
import { useBalance } from "wagmi";

// HYPE held by the connected wallet on each rail Koly takes payment on. Read straight from the chains (and from
// Hyperliquid's public info API for HyperCore), so they show whatever chain the wallet itself is on.

const REFRESH = { refetchInterval: 30_000 } as const;

export interface RailBalance {
  rail: "elysium" | "hyperevm" | "hypercore";
  label: string;
  hype: string | null;
  loading: boolean;
}

/** HYPE to at most 4 decimals, without trailing zeros. */
export function shortHype(value: string): string {
  const [whole, frac = ""] = value.split(".");
  const cut = frac.slice(0, 4).replace(/0+$/, "");
  return `${Number(whole).toLocaleString("en-US")}${cut ? `.${cut}` : ""}`;
}

async function coreHype(user: Address): Promise<string> {
  const r = await fetch(`${MAINNET_RAILS.hypercore.apiUrl}/info`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "spotClearinghouseState", user }),
  });
  if (!r.ok) throw new Error(`HyperCore answered ${r.status}`);
  const body = (await r.json()) as { balances?: { coin: string; total: string }[] };
  return body.balances?.find((b) => b.coin === "HYPE")?.total ?? "0";
}

export function useRailBalances(address: Address | undefined): RailBalance[] {
  const enabled = !!address;
  const ely = useBalance({ address, chainId: elysium.id, query: { enabled, ...REFRESH } });
  const evm = useBalance({ address, chainId: hyperEvm.id, query: { enabled, ...REFRESH } });
  const core = useQuery({ queryKey: ["hypercore-hype", address], queryFn: () => coreHype(address!), enabled, ...REFRESH });
  return [
    { rail: "elysium", label: "Elysium", hype: ely.data ? formatUnits(ely.data.value, 18) : null, loading: ely.isLoading },
    { rail: "hyperevm", label: "HyperEVM", hype: evm.data ? formatUnits(evm.data.value, 18) : null, loading: evm.isLoading },
    { rail: "hypercore", label: "HyperCore", hype: core.data ?? null, loading: core.isLoading },
  ];
}

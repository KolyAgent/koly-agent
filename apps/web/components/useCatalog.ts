"use client";

import { createContext, createElement, useContext, useEffect, useState, type ReactNode } from "react";

// The live parts of GET /api/v1/catalog (the HYPE rate and the rails this server accepts). The root layout reads them on
// the server and hands them down, so the first HTML already shows them; without that, they are fetched once per page
// load and shared by every component that asks.

export interface LiveCatalog {
  hypeUsd: string | null;
  rails: { id: "elysium" | "hyperevm" | "hypercore" | "koly"; network: string; label: string }[];
}

export type LiveState = { state: "loading" } | { state: "ready"; data: LiveCatalog } | { state: "error" };

let pending: Promise<LiveCatalog> | null = null;

function load(): Promise<LiveCatalog> {
  pending ??= fetch("/api/v1/catalog", { headers: { accept: "application/json" } })
    .then((r) => {
      if (!r.ok) throw new Error(`catalog ${r.status}`);
      return r.json() as Promise<LiveCatalog>;
    })
    .then((j) => ({ hypeUsd: j.hypeUsd ?? null, rails: Array.isArray(j.rails) ? j.rails : [] }))
    .catch((e: unknown) => {
      pending = null; // let the next mount try again
      throw e;
    });
  return pending;
}

const ServerCatalog = createContext<LiveCatalog | null>(null);

export function LiveCatalogProvider({ value, children }: { value: LiveCatalog | null; children: ReactNode }) {
  return createElement(ServerCatalog.Provider, { value }, children);
}

export function useLiveCatalog(): LiveState {
  const fromServer = useContext(ServerCatalog);
  const [s, setS] = useState<LiveState>(fromServer ? { state: "ready", data: fromServer } : { state: "loading" });
  useEffect(() => {
    if (fromServer) return;
    let alive = true;
    load().then(
      (data) => alive && setS({ state: "ready", data }),
      () => alive && setS({ state: "error" }),
    );
    return () => {
      alive = false;
    };
  }, [fromServer]);
  return s;
}

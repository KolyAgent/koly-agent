import type { RailId } from "@kolyagent/pay";
import { offeredRails, type App } from "./handlers.ts";

// What every page shows about the running server (the HYPE rate, the rails it takes, the latest blocks), read on the
// server so the first HTML is already right. Readings refresh in the background at most every SNAPSHOT_TTL_MS, and a
// page always gets the last good reading at once. Only the very first page after a start waits, for FIRST_WAIT_MS at
// most; whatever has not arrived by then is left out of that one page.

export interface LiveSnapshot {
  hypeUsd: string | null;
  rails: { id: RailId; network: string; label: string }[];
  blocks: { elysium: number | null; hyperevm: number | null };
  payments: boolean;
  /** The address paid calls go to, as GET /api/v1/catalog shows it. */
  payTo: string | null;
  freeRunsPerDay: number;
}

export const SNAPSHOT_TTL_MS = 15_000;
export const FIRST_WAIT_MS = 2_000;
/** How long a background reading waits for each source. */
export const SOURCE_WAIT_MS = 8_000;

function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    p.then(
      (v) => resolve(v),
      () => resolve(null),
    ).finally(() => clearTimeout(t));
  });
}

/** The parts that come from configuration: known at once, no network. */
function fromConfig(app: App): LiveSnapshot {
  return {
    hypeUsd: null,
    rails: offeredRails(app),
    blocks: { elysium: null, hyperevm: null },
    payments: app.facilitator !== null,
    payTo: app.config.payTo ?? null,
    freeRunsPerDay: app.config.trialPerDay,
  };
}

async function read(app: App, waitMs: number, last: LiveSnapshot | null): Promise<LiveSnapshot> {
  const block = (c: "elysium" | "hyperevm") => within(app.deps.chains.evm(c).getBlockNumber().then(Number), waitMs);
  const [elysium, hyperevm, hypeUsd] = await Promise.all([block("elysium"), block("hyperevm"), within(app.priceFeed.hypeUsd(), waitMs)]);
  // A source that fails this time keeps its last good value rather than blanking the page.
  return {
    ...fromConfig(app),
    hypeUsd: hypeUsd ?? last?.hypeUsd ?? null,
    blocks: { elysium: elysium ?? last?.blocks.elysium ?? null, hyperevm: hyperevm ?? last?.blocks.hyperevm ?? null },
  };
}

interface Entry {
  at: number;
  value: LiveSnapshot | null;
  pending: Promise<LiveSnapshot> | null;
}

const cache = new WeakMap<App, Entry>();

export async function liveSnapshot(app: App, opts: { now?: () => number; firstWaitMs?: number; sourceWaitMs?: number } = {}): Promise<LiveSnapshot> {
  const now = opts.now ?? Date.now;
  let entry = cache.get(app);
  if (!entry) {
    entry = { at: 0, value: null, pending: null };
    cache.set(app, entry);
  }
  const e = entry;
  if (!e.pending && (e.value === null || now() - e.at >= SNAPSHOT_TTL_MS)) {
    e.pending = read(app, opts.sourceWaitMs ?? SOURCE_WAIT_MS, e.value)
      .then((v) => {
        e.value = v;
        e.at = now();
        return v;
      })
      .finally(() => {
        e.pending = null;
      });
  }
  if (e.value) return e.value;
  return (await within(e.pending ?? Promise.reject(new Error("no reading")), opts.firstWaitMs ?? FIRST_WAIT_MS)) ?? fromConfig(app);
}

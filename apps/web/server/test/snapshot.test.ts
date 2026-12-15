import assert from "node:assert/strict";
import { test } from "node:test";
import type { PriceFeed } from "@kolyagent/pay/server";
import type { Chains } from "@kolyagent/skills";
import { loadConfig } from "../config.ts";
import type { App } from "../handlers.ts";
import { liveSnapshot, SNAPSHOT_TTL_MS } from "../snapshot.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An app whose price and block answers are set by the test; nothing else is used by the snapshot. */
function fakeApp(env: Record<string, string> = {}) {
  const state = { price: async (): Promise<string> => "61.5", block: async (): Promise<bigint> => 100n };
  const priceFeed: PriceFeed = { hypeUsd: () => state.price() };
  const chains = { evm: () => ({ getBlockNumber: () => state.block() }) } as unknown as Chains;
  const app = { config: loadConfig({ KOLY_QUOTE_KEY: "11".repeat(32), ...env }), facilitator: null, priceFeed, deps: { chains } } as unknown as App;
  return { app, state };
}

test("snapshot: rails come from KOLY_RAILS, so a server without HyperCore never lists it", async () => {
  const { app } = fakeApp({ KOLY_RAILS: "elysium,hyperevm" });
  const s = await liveSnapshot(app);
  assert.deepEqual(
    s.rails.map((r) => r.id),
    ["elysium", "hyperevm"],
  );
  assert.equal(s.hypeUsd, "61.5");
  assert.deepEqual(s.blocks, { elysium: 100, hyperevm: 100 });
  assert.equal(s.payments, false);
});

test("snapshot: a slow first reading does not hold the page, and the next page gets it", async () => {
  const { app, state } = fakeApp();
  state.price = async () => {
    await wait(80);
    return "60.25";
  };
  const first = await liveSnapshot(app, { firstWaitMs: 10 });
  assert.equal(first.hypeUsd, null, "the first page goes out without the slow price");
  assert.ok(first.rails.length > 0, "the rails are known without the network");
  await wait(120);
  assert.equal((await liveSnapshot(app)).hypeUsd, "60.25");
});

test("snapshot: one reading per TTL, served at once, and a failed source keeps its last good value", async () => {
  const { app, state } = fakeApp();
  let clock = 1_000_000;
  const now = () => clock;
  let reads = 0;
  state.price = async () => {
    reads++;
    return "61.5";
  };
  await liveSnapshot(app, { now });
  await liveSnapshot(app, { now });
  assert.equal(reads, 1);

  clock += SNAPSHOT_TTL_MS;
  state.price = async () => {
    throw new Error("Hyperliquid down");
  };
  state.block = async () => 101n;
  const stale = await liveSnapshot(app, { now });
  assert.equal(stale.hypeUsd, "61.5", "the last good reading is served while the next one loads");
  await wait(10);
  const next = await liveSnapshot(app, { now });
  assert.equal(next.hypeUsd, "61.5", "a failed price keeps the last good one");
  assert.deepEqual(next.blocks, { elysium: 101, hyperevm: 101 });
});

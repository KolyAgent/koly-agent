// Live smoke test for Phylax against the real Hyperliquid info API and the Elysium and HyperEVM RPCs. Runs every skill on
// its example input and on a few real cases, checks the answers, and prints a condensed view of each.
//
//   node e2e/phylax-live.ts

import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createChains, createNet, runSkill, type SkillDef, type SkillRun } from "../src/index.ts";
import { phylax } from "../src/agents/phylax/index.ts";

const net = createNet();
const chains = createChains({ net });
const deps = { net, chains };
const skill = (id: string) => phylax.skills.find((s) => s.id === id) as SkillDef;

// Public addresses seen on Hyperliquid on 2026-12-14.
const TRADER = "0xecb63caa47c7c4e77f60f1ce858cf28dc2b82b00"; // large account: many API wallets, sub-accounts
const TRADER_AGENT = "0x57ea93cf8e94a4673c9774e607a4c2f962d2caae"; // one of its API wallets ("spot1")
const BUILDER_USER = "0x9f08dac303c518a4c781bcc0d701b8732dbdb6a7"; // has builder fee approvals
const HLP = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303"; // Hyperliquidity Provider vault

let failures = 0;

async function call(id: string, inputValue: unknown, view: (o: any) => unknown, check?: (r: SkillRun<any>) => void) {
  const r = await runSkill(skill(id), inputValue, deps);
  const label = `${id} ${JSON.stringify(inputValue).slice(0, 160)}`;
  try {
    if (check) check(r);
    else assert.equal(r.ok, true, r.ok ? "" : `${r.error.code}: ${r.error.message}`);
    console.log(`\nPASS ${label} (${r.ms} ms)`);
  } catch (e) {
    failures++;
    console.log(`\nFAIL ${label}: ${(e as Error).message}`);
  }
  console.log(JSON.stringify(r.ok ? view(r.output) : r.error, null, 1).slice(0, 1800));
  if (r.ok) {
    const o = r.output as { reading?: unknown };
    try {
      assert.equal(typeof o.reading, "string", "every Phylax output has a reading");
      const n = String(o.reading).split(/(?<=\.)\s+(?=[A-Z])/).length;
      assert.ok(n >= 1 && n <= 3, `reading has ${n} sentences`);
    } catch (e) {
      failures++;
      console.log(`FAIL reading: ${(e as Error).message}`);
    }
    console.log(`READING: ${String(o.reading)}`);
  }
  return r;
}

const out = (r: SkillRun<any>) => {
  assert.ok(r.ok, r.ok ? "" : `${r.error.code}: ${r.error.message}`);
  return r.output as any;
};
const levels = (o: any, check: string) => o.findings.filter((f: any) => f.check === check).map((f: any) => f.level);
const orderView = (o: any) => ({ verdict: o.verdict, info: o.findings.filter((f: any) => f.level === "info").map((f: any) => `${f.check}: ${f.detail}`), market: `${o.market.label} mark ${o.market.markPx} bid ${o.market.bestBid} ask ${o.market.bestAsk}`, normalized: o.normalized, estimate: o.estimate, account: o.account, problems: o.findings.filter((f: any) => f.level !== "ok").map((f: any) => `${f.level} ${f.check}: ${f.detail}`), summary: o.summary });

console.log(`Phylax live smoke, ${new Date().toISOString()}`);

// Every example input must run.
for (const s of phylax.skills) await call(s.id, s.example, (o) => o.verdict ?? o.decision);

/* ---------- sign-guard ---------- */
await call("phylax/sign-guard", phylax.skills.find((s) => s.id === "phylax/sign-guard")!.example, (o) => ({ decision: o.decision, risk: o.risk, signals: o.signals.map((s: any) => s.rule) }), (r) => {
  const o = out(r);
  assert.equal(o.decision, "block");
  assert.ok(o.signals.some((s: any) => s.rule === "approval-to-wallet"), "0x1111… has no code on HyperEVM");
});
// Wrapping 1 HYPE from an empty wallet: decodes as a wrap and the simulation reverts for lack of funds.
await call("phylax/sign-guard", { chain: "hyperevm", tx: { from: privateKeyToAccount(generatePrivateKey()).address, to: "0x5555555555555555555555555555555555555555", data: "0xd0e30db0", value: "1000000000000000000" } }, (o) => ({ decision: o.decision, effects: o.effects, simulation: o.simulation }), (r) => {
  const o = out(r);
  assert.ok(o.effects.some((e: any) => e.action === "wrap"));
  assert.equal(o.simulation.ran, true);
});
// EIP-7702 delegation to a deployed contract (WHYPE stands in for a delegate): reviewed, never allowed.
await call("phylax/sign-guard", { chain: "hyperevm", tx: { to: TRADER_AGENT, authorizationList: [{ address: "0x5555555555555555555555555555555555555555", chainId: 999 }] } }, (o) => ({ decision: o.decision, signals: o.signals.map((s: any) => `${s.severity} ${s.rule}`) }), (r) => {
  const o = out(r);
  assert.ok(o.signals.some((s: any) => s.rule === "eip7702-delegation"));
  assert.notEqual(o.decision, "allow");
});
// HYPE sent to the HyperCore system address from Elysium: that address only works on HyperEVM.
await call("phylax/sign-guard", { chain: "elysium", tx: { to: "0x2222222222222222222222222222222222222222", value: "1000000000000000000" } }, (o) => ({ decision: o.decision, signals: o.signals.map((s: any) => `${s.severity} ${s.rule}`) }), (r) => assert.ok(out(r).effects.some((e: any) => e.action === "send-hype")));
await call("phylax/sign-guard", { chain: "elysium", typedData: { domain: { name: "HyperliquidSignTransaction", version: "1", chainId: 42161, verifyingContract: "0x0000000000000000000000000000000000000000" }, primaryType: "HyperliquidTransaction:ApproveAgent", message: { hyperliquidChain: "Mainnet", agentAddress: TRADER_AGENT, agentName: "", nonce: 1 } } }, (o) => ({ decision: o.decision, effects: o.effects }), (r) => assert.equal(out(r).decision, "review"));

/* ---------- recipient-check ---------- */
await call("phylax/recipient-check", { address: "0x5555555555555555555555555555555555555555" }, (o) => ({ verdict: o.verdict, knownAs: o.knownAs, chains: o.chains.map((c: any) => `${c.chain}:${c.kind}`), hypercore: o.hypercore.role }), (r) => {
  const o = out(r);
  assert.equal(o.chains.find((c: any) => c.chain === "hyperevm").kind, "contract");
});
await call("phylax/recipient-check", { address: TRADER_AGENT }, (o) => ({ verdict: o.verdict, hypercore: o.hypercore, signals: o.signals.map((s: any) => s.rule) }), (r) => {
  const o = out(r);
  assert.equal(o.hypercore.role, "agent");
  assert.equal(o.verdict, "stop");
});
await call("phylax/recipient-check", { address: "0x2000000000000000000000000000000000000096" }, (o) => ({ verdict: o.verdict, signals: o.signals.map((s: any) => s.rule) }), (r) => assert.ok(out(r).signals.some((s: any) => s.rule === "system-address")));
await call("phylax/recipient-check", { address: "0xecb63caa47c7c4e77f60f1ce000000000db82b00", expected: TRADER }, (o) => ({ verdict: o.verdict, comparison: o.comparison }), (r) => assert.equal(out(r).comparison.poisoned, true));

/* ---------- order-check ---------- */
await call("phylax/order-check", { coin: "BTC", side: "buy", size: "0.002", price: "45000", leverage: 10 }, orderView, (r) => assert.notEqual(out(r).verdict, "reject"));
await call("phylax/order-check", { coin: "BTC", side: "buy", size: "0.0012345", price: "46000.5" }, orderView, (r) => {
  const o = out(r);
  assert.deepEqual(levels(o, "size-precision"), ["reject"]);
  assert.deepEqual(levels(o, "price-tick"), ["reject"]);
});
await call("phylax/order-check", { coin: "BTC", side: "buy", size: "0.0001" }, orderView, (r) => assert.deepEqual(levels(out(r), "min-value"), ["reject"]));
await call("phylax/order-check", { coin: "HYPE/USDC", side: "buy", size: "20" }, orderView, (r) => {
  const o = out(r);
  assert.equal(o.market.coin, "@107");
  assert.equal(o.normalized.tif, "Ioc");
  assert.ok(o.estimate.avgFillPx > 0);
});
await call("phylax/order-check", { coin: "ETH", side: "sell", size: "2000" }, orderView, (r) => assert.ok(out(r).estimate));
await call("phylax/order-check", { coin: "xyz:TSLA", side: "buy", size: "1", leverage: 10, user: TRADER }, orderView, (r) => {
  const o = out(r);
  assert.equal(o.market.dex, "xyz");
  assert.ok(o.account);
});
// The trader is short BTC: a reduce-only buy is fine, a reduce-only sell is not.
await call("phylax/order-check", { coin: "BTC", side: "buy", size: "1", reduceOnly: true, user: TRADER }, orderView, (r) => {
  const o = out(r);
  assert.ok(o.account.position, "expects the trader to hold a BTC position");
  assert.deepEqual(levels(o, "reduce-only"), [o.account.position.side === "short" ? "ok" : "reject"]);
});
// A market order worth millions on a 3x-max market is above Hyperliquid's $500k market-order cap.
await call("phylax/order-check", { coin: "ATOM", side: "buy", size: "1500000" }, orderView, (r) => assert.deepEqual(levels(out(r), "max-order-value"), ["reject"]));
await call("phylax/order-check", { coin: "MATIC", side: "buy", size: "100", price: "0.37" }, orderView, (r) => assert.equal(out(r).verdict, "reject"));
await call("phylax/order-check", { coin: "BTCC", side: "buy", size: "1" }, () => null, (r) => {
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, "not_found");
});

/* ---------- agent-keys ---------- */
const keysView = (o: any) => ({ role: o.role, account: o.account, verdict: o.verdict, agents: o.agents.length, firstAgents: o.agents.slice(0, 3), subAccounts: o.subAccounts.length, multiSig: o.multiSig, builders: o.builders, flags: o.flags.map((f: any) => `${f.level} ${f.rule}`).slice(0, 12), advice: o.advice });
await call("phylax/agent-keys", { user: TRADER }, keysView, (r) => {
  const o = out(r);
  assert.ok(o.agents.length > 5);
  assert.ok(o.flags.some((f: any) => f.rule === "many-agents"));
});
await call("phylax/agent-keys", { user: TRADER_AGENT }, keysView, (r) => {
  const o = out(r);
  assert.equal(o.role, "agent");
  assert.equal(o.account.toLowerCase(), TRADER);
});
await call("phylax/agent-keys", { user: BUILDER_USER }, keysView, (r) => assert.ok(out(r).builders.length > 0));
await call("phylax/agent-keys", { user: HLP }, keysView, (r) => assert.equal(out(r).role, "vault"));
await call("phylax/agent-keys", { user: privateKeyToAccount(generatePrivateKey()).address }, keysView, (r) => assert.equal(out(r).role, "missing"));

console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILED`}`);
process.exitCode = failures === 0 ? 0 : 1;

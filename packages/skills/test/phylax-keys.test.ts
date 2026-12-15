import { test } from "node:test";
import assert from "node:assert/strict";
import { agentKeys, type Flag } from "../src/agents/phylax/agent-keys.ts";
import { NOW, USER, clearinghouse, ctxWith, type HlRouter } from "./phylax-fakes.ts";

const DAY = 86_400_000;
const AGENT_A = "0x57ea93cf8e94a4673c9774e607a4c2f962d2caae";
const AGENT_B = "0xcab81d4a7594749046bfa36ca5ea74b11a3f4ae7";
const SUB = "0x8185204d31602595fadbb9305155e8981762e60c";
const BUILDER = "0x1924b8561eef20e70ede628a296175d358be80e5";

interface World {
  roles?: Record<string, unknown>;
  agents?: Record<string, unknown>;
  subs?: unknown;
  multisig?: unknown;
  builders?: unknown;
  fees?: Record<string, number>;
  funded?: Record<string, { perp?: string; spot?: { coin: string; total: string }[] }>;
}

function router(w: World): HlRouter {
  return (b) => {
    const u = String(b.user ?? b.vaultAddress ?? "").toLowerCase();
    switch (b.type) {
      case "userRole":
        return w.roles?.[u] ?? { role: "user" };
      case "extraAgents":
        return w.agents?.[u] ?? [];
      case "subAccounts":
        return w.subs ?? null;
      case "userToMultiSigSigners":
        return w.multisig ?? null;
      case "approvedBuilders":
        return w.builders ?? [];
      case "maxBuilderFee":
        return w.fees?.[String(b.builder).toLowerCase()] ?? 0;
      case "clearinghouseState":
        return clearinghouse([], w.funded?.[u]?.perp ?? "0.0", "0.0");
      case "spotClearinghouseState":
        return { balances: w.funded?.[u]?.spot ?? [] };
      case "vaultDetails":
        return { name: "Some vault", vaultAddress: u, leader: USER };
      default:
        return new Error(`unexpected ${String(b.type)}`);
    }
  };
}

const run = async (user: string, w: World, calls: Record<string, unknown>[] = []) =>
  (await agentKeys.run(agentKeys.input.parse({ user }), ctxWith({}, router(w), calls))) as {
    role: string;
    account: string | null;
    verdict: string;
    agents: { name: string | null; address: string; daysLeft: number | null; expired: boolean; holdsFunds: boolean | null }[];
    subAccounts: { name: string | null; address: string; perpAccountValueUsd: number }[];
    multiSig: { signers: string[]; threshold: number | null } | null;
    builders: { builder: string; maxFeeTenthsBp: number | null; maxFeePct: number | null }[];
    flags: Flag[];
    advice: string;
    note: string;
  };
const rules = (o: { flags: Flag[] }) => o.flags.map((f) => f.rule);

test("agent-keys: a clean account with no delegated access", async () => {
  const o = await run(USER, {});
  assert.equal(o.verdict, "clean");
  assert.equal(o.agents.length, 0);
  assert.match(o.advice, /only the main wallet/);
});

test("agent-keys: short-lived named agents are listed without warnings", async () => {
  const o = await run(USER, { agents: { [USER]: [{ name: "bot", address: AGENT_A, validUntil: NOW + 30 * DAY }] } });
  assert.equal(o.verdict, "clean", JSON.stringify(o.flags));
  assert.equal(o.agents[0]!.daysLeft, 30);
  assert.equal(o.agents[0]!.holdsFunds, false);
  assert.match(o.advice, /app\.hyperliquid\.xyz\/API/);
});

test("agent-keys: long-lived, unnamed, expired and missing-expiry agents", async () => {
  const o = await run(USER, {
    agents: {
      [USER]: [
        { name: "far", address: AGENT_A, validUntil: NOW + 400 * DAY },
        { name: null, address: AGENT_B, validUntil: NOW + 10 * DAY },
        { name: "old", address: "0x059f234f83c2cc1606625f52593b5e60c6c01759", validUntil: NOW - DAY },
        { name: "forever", address: "0x8ea814ec1a28da4843209ffb53ee037c855c9a09" },
      ],
    },
    funded: { [USER]: { perp: "25000.0" } },
  });
  assert.deepEqual(rules(o).sort(), ["expired", "long-lived", "no-expiry", "unnamed"]);
  assert.equal(o.verdict, "review");
  assert.equal(o.agents.find((a) => a.name === "old")!.expired, true);
});

test("agent-keys: many agents and agents holding funds", async () => {
  const list = Array.from({ length: 7 }, (_, i) => ({ name: `a${i}`, address: `0x${(i + 1).toString(16).padStart(40, "a")}`, validUntil: NOW + 20 * DAY }));
  const o = await run(USER, { agents: { [USER]: list }, funded: { [list[2]!.address]: { perp: "1500.5" }, [list[4]!.address]: { spot: [{ coin: "HYPE", total: "3.5" }] } } });
  assert.ok(rules(o).includes("many-agents"));
  assert.equal(o.flags.filter((f) => f.rule === "agent-holds-funds").length, 2);
  assert.match(o.flags.find((f) => f.rule === "agent-holds-funds")!.detail, /\$1500\.5/);
});

test("agent-keys: per-agent findings are grouped into one flag per rule", async () => {
  // Shape seen live on the HLP vault leader: validUntil null.
  const list = Array.from({ length: 9 }, (_, i) => ({ name: `a${i}`, address: `0x${(i + 1).toString(16).padStart(40, "b")}`, validUntil: null }));
  const o = await run(USER, { agents: { [USER]: list } });
  const noExpiry = o.flags.filter((f) => f.rule === "no-expiry");
  assert.equal(noExpiry.length, 1);
  assert.match(noExpiry[0]!.detail, /^9 agents .*and 3 more$/);
  assert.equal(o.agents.every((a) => a.daysLeft === null), true);
});

test("agent-keys: an agent address is resolved to its account and flagged", async () => {
  const calls: Record<string, unknown>[] = [];
  const o = await run(AGENT_A, { roles: { [AGENT_A]: { role: "agent", data: { user: USER } } }, agents: { [USER]: [{ name: "spot1", address: AGENT_A, validUntil: NOW + 10 * DAY }] } }, calls);
  assert.equal(o.account?.toLowerCase(), USER);
  assert.ok(rules(o).includes("queried-address-is-agent"));
  assert.ok(calls.some((c) => c.type === "extraAgents" && String(c.user).toLowerCase() === USER));
  assert.match(o.advice, /main account/);
});

test("agent-keys: a sub-account is audited through its master, sub-account's own agents included", async () => {
  const o = await run(SUB, {
    roles: { [SUB]: { role: "subAccount", data: { master: USER } } },
    agents: { [USER]: [{ name: "m", address: AGENT_A, validUntil: NOW + 10 * DAY }], [SUB]: [{ name: "s", address: AGENT_B, validUntil: NOW + 10 * DAY }] },
    subs: [{ name: "sub1", subAccountUser: SUB, master: USER, clearinghouseState: { marginSummary: { accountValue: "21699.7" } }, spotState: { balances: [] } }],
  });
  assert.equal(o.role, "subAccount");
  assert.equal(o.agents.length, 2);
  assert.equal(o.subAccounts[0]!.perpAccountValueUsd, 21699.7);
  assert.ok(rules(o).includes("agents-cover-subaccounts"));
});

test("agent-keys: builder fee approvals are read in tenths of a basis point", async () => {
  const o = await run(USER, { builders: [BUILDER, "0xcd254d2a328f7f67c7c6fef930a4757516f7b601"], fees: { [BUILDER]: 100, "0xcd254d2a328f7f67c7c6fef930a4757516f7b601": 1000 } });
  assert.deepEqual(o.builders.map((b) => b.maxFeePct), [0.1, 1]);
  assert.equal(o.flags.filter((f) => f.rule === "high-builder-fee").length, 1);
  assert.match(o.advice, /ApproveBuilderFee/);
});

test("agent-keys: multi-sig signers, vaults and unused addresses", async () => {
  const ms = await run(USER, { multisig: { authorizedUsers: [AGENT_A, AGENT_B], threshold: 2 } });
  assert.equal(ms.multiSig?.threshold, 2);
  assert.ok(rules(ms).includes("multi-sig"));
  const vault = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";
  const v = await run(vault, { roles: { [vault]: { role: "vault" } } });
  assert.equal(v.account?.toLowerCase(), USER, "the vault leader's access is audited");
  const none = await run(AGENT_B, { roles: { [AGENT_B]: { role: "missing" } } });
  assert.equal(none.role, "missing");
  assert.equal(none.verdict, "clean");
});

test("agent-keys: a broken upstream answer is an upstream error, not a crash", async () => {
  await assert.rejects(run(USER, { roles: { [USER]: "nope" } }), /userRole/);
  await assert.rejects(run(USER, { agents: { [USER]: { not: "a list" } } }), /extraAgents/);
  assert.equal(agentKeys.input.safeParse({ user: USER, extra: true }).success, false);
  assert.equal(agentKeys.input.safeParse({ user: "0x123" }).success, false);
});

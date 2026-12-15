import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData, maxUint160, maxUint256, parseAbi } from "viem";
import { lookalike, recipientCheck } from "../src/agents/phylax/recipient-check.ts";
import { decodeCall, signGuard } from "../src/agents/phylax/sign-guard.ts";
import { codeKind, combine, delegationTarget } from "../src/agents/phylax/common.ts";
import { phylax } from "../src/agents/phylax/index.ts";
import { NOW, ctxWith, type FakeClient } from "./phylax-fakes.ts";

/* ---------- common ---------- */

test("common: signals combine without exceeding 100; EIP-7702 code is a wallet, not a contract", () => {
  assert.equal(combine([]), 0);
  assert.equal(combine([{ rule: "a", weight: 50, detail: "" }, { rule: "b", weight: 50, detail: "" }]), 75);
  assert.equal(combine([{ rule: "a", weight: 150, detail: "" }]), 100);
  const delegated = "0xef0100" + "ab".repeat(20);
  assert.equal(codeKind(delegated), "delegated-eoa");
  assert.equal(delegationTarget(delegated)?.toLowerCase(), "0x" + "ab".repeat(20));
  assert.equal(codeKind("0x6080"), "contract");
  assert.equal(codeKind("0x"), "eoa");
});

/* ---------- recipient-check ---------- */

test("recipient: poisoning lookalike is detected, a different address is not poisoning", () => {
  const real = "0x5aE1b2C3d4E5f60718293a4B5c6D7e8F90a1Bc2D";
  const fake = "0x5aE1000000000000000000000000000000a1Bc2D";
  assert.equal(lookalike(real, fake).poisoned, true);
  assert.equal(lookalike(real, "0x1234567890123456789012345678901234567890").poisoned, false);
  assert.equal(lookalike(real, real).poisoned, false);
});

function chainClient(per: { code?: string; nonce?: number; balance?: bigint }): FakeClient {
  return {
    getCode: async () => per.code ?? "0x",
    getTransactionCount: async () => per.nonce ?? 0,
    getBalance: async () => per.balance ?? 0n,
  } as unknown as FakeClient;
}

type RecipientOut = { verdict: string; signals: { rule: string }[]; chains: { chain: string; kind: string; delegatesTo: string | null }[]; hypercore: { role: string | null } };
const recipient = async (inputValue: Record<string, unknown>, client: FakeClient, role: unknown = { role: "missing" }) =>
  (await recipientCheck.run(recipientCheck.input.parse(inputValue), ctxWith(client, () => role))) as RecipientOut;

test("recipient: poisoned address against the expected one says stop", async () => {
  const out = await recipient({ address: "0x5aE1000000000000000000000000000000a1Bc2D", expected: "0x5aE1b2C3d4E5f60718293a4B5c6D7e8F90a1Bc2D" }, chainClient({ nonce: 3 }), { role: "user" });
  assert.equal(out.verdict, "stop");
  assert.ok(out.signals.some((s) => s.rule === "address-poisoning"));
});

test("recipient: an API wallet on HyperCore is a stop; vaults and fresh wallets are a check", async () => {
  const agent = await recipient({ address: "0x57ea93cf8e94a4673c9774e607a4c2f962d2caae" }, chainClient({}), { role: "agent", data: { user: "0xecb63caa47c7c4e77f60f1ce858cf28dc2b82b00" } });
  assert.equal(agent.verdict, "stop");
  const vault = await recipient({ address: "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303" }, chainClient({ nonce: 1 }), { role: "vault" });
  assert.ok(vault.signals.some((s) => s.rule === "hypercore-vault"));
  const fresh = await recipient({ address: "0x1234567890123456789012345678901234567891" }, chainClient({}));
  assert.ok(fresh.signals.some((s) => s.rule === "never-used"));
  assert.equal(fresh.verdict, "ok");
});

test("recipient: burn addresses, token contracts and lookalikes of known contracts", async () => {
  assert.equal((await recipient({ address: "0x000000000000000000000000000000000000dEaD" }, chainClient({}))).verdict, "stop");
  const whype = await recipient({ address: "0x5555555555555555555555555555555555555555" }, chainClient({ code: "0x6080" }), { role: "missing" });
  assert.equal(whype.verdict, "stop", JSON.stringify(whype.signals));
  const fakeUsdc = await recipient({ address: "0xb88339cb71990000000000000000000000ba630f" }, chainClient({ nonce: 1 }), { role: "user" });
  assert.ok(fakeUsdc.signals.some((s) => s.rule === "lookalike-known"), JSON.stringify(fakeUsdc.signals));
});

test("recipient: a contract on only one chain is flagged; EIP-7702 wallets are wallets", async () => {
  const oneChain: FakeClient = {
    getCode: async () => "0x",
    getTransactionCount: async () => 0,
    getBalance: async () => 0n,
  } as unknown as FakeClient;
  let n = 0;
  const split = { ...oneChain, getCode: async () => (n++ % 2 === 0 ? "0x" : "0x6080") } as unknown as FakeClient;
  const o = await recipient({ address: "0x9999999999999999999999999999999999999998" }, split, { role: "missing" });
  assert.ok(o.signals.some((s) => s.rule === "contract-on-one-chain"), JSON.stringify(o));
  const d = await recipient({ address: "0x9999999999999999999999999999999999999998" }, chainClient({ code: "0xef0100" + "cd".repeat(20), nonce: 4 }), { role: "user" });
  assert.equal(d.chains[0]!.kind, "delegated-wallet");
  assert.ok(d.chains[0]!.delegatesTo);
});

test("recipient: an unreachable RPC does not produce a never-used warning", async () => {
  const down = { getCode: async () => Promise.reject(new Error("down")), getTransactionCount: async () => 0, getBalance: async () => 0n } as unknown as FakeClient;
  const o = await recipient({ address: "0x1234567890123456789012345678901234567891" }, down);
  assert.equal(o.chains[0]!.kind, "unreachable");
  assert.ok(!o.signals.some((s) => s.rule === "never-used"));
});

/* ---------- sign-guard ---------- */

const ERC20 = parseAbi(["function approve(address,uint256)", "function transfer(address,uint256)", "function transferOwnership(address)", "function multicall(bytes[])"]);
const WALLET = "0x1111111111111111111111111111111111111111";
const ROUTER = "0x61EbbC3A29f1970aF2Ce862bA9c5364832E14d17";
const WHYPE_E = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const WHYPE_H = "0x5555555555555555555555555555555555555555";

function eoaUnless(contracts: string[], opts: { revert?: boolean; delegated?: string[] } = {}): FakeClient {
  return {
    getCode: async ({ address }: { address: string }) =>
      contracts.map((c) => c.toLowerCase()).includes(address.toLowerCase()) ? "0x6080" : (opts.delegated ?? []).map((c) => c.toLowerCase()).includes(address.toLowerCase()) ? "0xef0100" + "ab".repeat(20) : "0x",
    call: async () => {
      if (opts.revert) throw Object.assign(new Error("x"), { shortMessage: "execution reverted: ERC20: insufficient balance" });
      return { data: "0x" };
    },
  } as unknown as FakeClient;
}

type SignOut = { decision: string; risk: number; effects: { action: string; detail: string }[]; signals: { rule: string }[]; simulation: { ran: boolean; ok: boolean | null } };
const sign = async (inputValue: Record<string, unknown>, client: FakeClient) => (await signGuard.run(signGuard.input.parse(inputValue), ctxWith(client))) as SignOut;
const rulesOf = (o: SignOut) => o.signals.map((s) => s.rule);

test("sign-guard: unlimited approval to a plain wallet is blocked (the example)", async () => {
  const out = await sign(signGuard.example as Record<string, unknown>, eoaUnless([WHYPE_H]));
  assert.equal(out.decision, "block");
  assert.ok(rulesOf(out).includes("approval-to-wallet"));
  assert.ok(rulesOf(out).includes("unlimited-approval"));
});

test("sign-guard: an EIP-7702 wallet as spender still counts as a wallet", async () => {
  const data = encodeFunctionData({ abi: ERC20, functionName: "approve", args: [WALLET, 5n] });
  const out = await sign({ chain: "hyperevm", tx: { to: WHYPE_H, data } }, eoaUnless([WHYPE_H], { delegated: [WALLET] }));
  assert.ok(rulesOf(out).includes("approval-to-wallet"));
});

test("sign-guard: bounded approval to a known router is allowed; approve(0) is a revoke", async () => {
  const data = encodeFunctionData({ abi: ERC20, functionName: "approve", args: [ROUTER, 10n ** 18n] });
  assert.equal((await sign({ chain: "elysium", tx: { to: WHYPE_E, data } }, eoaUnless([ROUTER, WHYPE_E]))).decision, "allow");
  const revoke = await sign({ chain: "elysium", tx: { to: WHYPE_E, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [WALLET, 0n] }) } }, eoaUnless([WHYPE_E]));
  assert.equal(revoke.decision, "allow");
  assert.equal(revoke.effects[0]!.action, "revoke");
});

test("sign-guard: transfers to the zero address or to the token contract itself", async () => {
  const zero = await sign({ chain: "hyperevm", tx: { to: WHYPE_H, data: encodeFunctionData({ abi: ERC20, functionName: "transfer", args: ["0x0000000000000000000000000000000000000000", 1n] }) } }, eoaUnless([WHYPE_H]));
  assert.equal(zero.decision, "block");
  const self = await sign({ chain: "hyperevm", tx: { to: WHYPE_H, data: encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [WHYPE_H, 1n] }) } }, eoaUnless([WHYPE_H]));
  assert.ok(rulesOf(self).includes("transfer-to-token-contract"));
});

test("sign-guard: ownership changes and batches are decoded", async () => {
  const own = await sign({ chain: "hyperevm", tx: { to: ROUTER, data: encodeFunctionData({ abi: ERC20, functionName: "transferOwnership", args: [WALLET] }) } }, eoaUnless([ROUTER]));
  assert.ok(rulesOf(own).includes("admin-action"));
  const inner = encodeFunctionData({ abi: ERC20, functionName: "approve", args: [WALLET, maxUint256] });
  const batch = await sign({ chain: "hyperevm", tx: { to: WHYPE_H, data: encodeFunctionData({ abi: ERC20, functionName: "multicall", args: [[inner, inner]] }) } }, eoaUnless([WHYPE_H]));
  assert.equal(batch.effects[0]!.action, "batch");
  assert.equal(batch.effects.filter((e) => e.action === "approve").length, 2);
  assert.equal(batch.decision, "block");
});

test("sign-guard: simulation failure is reported; calldata to a plain wallet is flagged", async () => {
  const data = encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [WALLET, 1n] });
  const out = await sign({ chain: "elysium", tx: { from: WALLET, to: WHYPE_E, data } }, eoaUnless([WHYPE_E], { revert: true }));
  assert.equal(out.simulation.ran, true);
  assert.equal(out.simulation.ok, false);
  assert.ok(rulesOf(out).includes("simulation-failed"));
  const toWallet = await sign({ chain: "elysium", tx: { to: WALLET, data } }, eoaUnless([]));
  assert.ok(rulesOf(toWallet).includes("calldata-to-wallet"));
});

test("sign-guard: EIP-2612, DAI-style permits and wrong chain", async () => {
  const permit = await sign(
    { chain: "elysium", typedData: { domain: { name: "USDC", chainId: 99901, verifyingContract: "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65" }, primaryType: "Permit", message: { owner: WALLET, spender: WALLET, value: maxUint256.toString(), nonce: 0, deadline: "99999999999999" } } },
    eoaUnless([]),
  );
  assert.equal(permit.decision, "block");
  assert.ok(rulesOf(permit).includes("long-deadline"));
  const dai = await sign({ chain: "elysium", typedData: { domain: { name: "Dai", chainId: 1 }, primaryType: "Permit", message: { holder: WALLET, spender: ROUTER, allowed: true, nonce: 0, expiry: Math.floor(NOW / 1000) + 3600 } } }, eoaUnless([ROUTER]));
  assert.ok(rulesOf(dai).includes("wrong-chain"));
  assert.match(dai.effects[0]!.detail, /ALL/);
});

test("sign-guard: Permit2 allowance and transfer signatures", async () => {
  const single = await sign(
    { chain: "hyperevm", typedData: { domain: { name: "Permit2", chainId: 999 }, primaryType: "PermitSingle", message: { details: { token: WHYPE_H, amount: (maxUint160 - 1n).toString(), expiration: 0, nonce: 0 }, spender: ROUTER, sigDeadline: 0 } } },
    eoaUnless([ROUTER]),
  );
  assert.ok(rulesOf(single).includes("unlimited-approval"));
  const transfer = await sign(
    { chain: "hyperevm", typedData: { domain: { name: "Permit2", chainId: 999 }, primaryType: "PermitTransferFrom", message: { permitted: { token: WHYPE_H, amount: "1000" }, spender: WALLET, nonce: 1, deadline: 1 } } },
    eoaUnless([]),
  );
  assert.ok(rulesOf(transfer).includes("signature-transfer"));
  assert.equal(transfer.decision, "block", "a wallet as the spender of a transfer signature");
});

test("sign-guard: a Seaport listing that pays the offerer nothing is blocked", async () => {
  const free = await sign(
    { chain: "hyperevm", typedData: { domain: { name: "Seaport", chainId: 999 }, primaryType: "OrderComponents", message: { offerer: WALLET, offer: [{ itemType: 2 }], consideration: [{ itemType: 0, startAmount: "1000", endAmount: "1000", recipient: ROUTER }] } } },
    eoaUnless([]),
  );
  assert.equal(free.decision, "block");
  const paid = await sign(
    { chain: "hyperevm", typedData: { domain: { name: "Seaport", chainId: 999 }, primaryType: "OrderComponents", message: { offerer: WALLET, offer: [{ itemType: 2 }], consideration: [{ itemType: 0, startAmount: "1000000000000000000", endAmount: "1000000000000000000", recipient: WALLET }] } } },
    eoaUnless([]),
  );
  assert.equal(paid.decision, "review");
});

const hlTyped = (kind: string, message: Record<string, unknown>) => ({ chain: "hyperevm", typedData: { domain: { name: "HyperliquidSignTransaction", version: "1", chainId: 42161, verifyingContract: "0x0000000000000000000000000000000000000000" }, primaryType: `HyperliquidTransaction:${kind}`, message: { hyperliquidChain: "Mainnet", ...message } } });

test("sign-guard: Hyperliquid agent approval needs review and names the replaced slot", async () => {
  const named = await sign(hlTyped("ApproveAgent", { agentAddress: WALLET, agentName: "bot", nonce: 1 }), eoaUnless([]));
  assert.equal(named.decision, "review");
  assert.match(named.effects[0]!.detail, /"bot"/);
  assert.ok(!rulesOf(named).includes("wrong-chain"), "Hyperliquid signs with its own chain id");
  const unnamed = await sign(hlTyped("ApproveAgent", { agentAddress: WALLET, agentName: "", nonce: 1 }), eoaUnless([]));
  assert.match(unnamed.effects[0]!.detail, /unnamed/);
});

test("sign-guard: Hyperliquid multi-sig conversion is blocked, builder fees above 0.1% flagged, sends reviewed", async () => {
  assert.equal((await sign(hlTyped("ConvertToMultiSigUser", { signers: '{"authorizedUsers":["0x1"],"threshold":1}', nonce: 1 }), eoaUnless([]))).decision, "block");
  const fee = await sign(hlTyped("ApproveBuilderFee", { maxFeeRate: "1%", builder: WALLET, nonce: 1 }), eoaUnless([]));
  assert.ok(rulesOf(fee).includes("high-builder-fee"));
  const low = await sign(hlTyped("ApproveBuilderFee", { maxFeeRate: "0.05%", builder: WALLET, nonce: 1 }), eoaUnless([]));
  assert.ok(!rulesOf(low).includes("high-builder-fee"));
  const send = await sign(hlTyped("UsdSend", { destination: "not-an-address", amount: "100", time: 1 }), eoaUnless([]));
  assert.ok(rulesOf(send).includes("bad-destination"));
  const blind = await sign({ chain: "hyperevm", typedData: { domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" }, primaryType: "Agent", message: { source: "a", connectionId: "0x" + "00".repeat(32) } } }, eoaUnless([]));
  assert.ok(rulesOf(blind).includes("blind-hyperliquid-action"));
  assert.ok(!rulesOf(blind).includes("wrong-chain"));
});

test("sign-guard: decodes calls and rejects input with both or neither of tx and typedData", () => {
  assert.equal(decodeCall(WALLET, encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [WALLET, 1n] }))?.name, "transfer");
  assert.equal(decodeCall(WALLET, "0x12345678"), null);
  assert.equal(signGuard.input.safeParse({ chain: "elysium" }).success, false);
  assert.equal(signGuard.input.safeParse({ chain: "elysium", tx: { to: WALLET }, typedData: { domain: {}, primaryType: "X", message: {} } }).success, false);
  assert.equal(signGuard.input.safeParse({ chain: "elysium", tx: { to: WALLET }, extra: 1 }).success, false);
});

/* ---------- agent ---------- */

test("phylax: four skills, valid examples, unique ids, no model, plain copy", () => {
  assert.deepEqual(phylax.skills.map((s) => s.id).sort(), ["phylax/agent-keys", "phylax/order-check", "phylax/recipient-check", "phylax/sign-guard"]);
  for (const s of phylax.skills) {
    assert.ok(s.input.safeParse(s.example).success, `${s.id} example is invalid`);
    assert.equal(s.agent, "phylax");
    assert.ok(s.timeoutMs && s.timeoutMs <= 30_000);
    assert.ok(Number(s.priceUsd) > 0);
    for (const text of [s.name, s.summary, s.description]) assert.doesNotMatch(text, /AI-powered|seamless|—/i, s.id);
  }
  assert.doesNotMatch(phylax.tagline + phylax.description, /AI-powered|seamless|—/i);
});

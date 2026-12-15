// Tests for the detections and readings added from docs/research/phylax-rules.md. Fixtures follow real drainer and
// incident patterns (Bybit, 0xhabitat, DSProxy setOwner, numeric verifyingContract, CrimeEnjoyor-style 7702, Seaport and
// Blur bulk listings, address poisoning); every victim address is a placeholder.

import { test } from "node:test";
import assert from "node:assert/strict";
import { concat, encodeFunctionData, encodePacked, maxUint256, parseAbi, type Hex } from "viem";
import { signGuard, decodeMultiSend } from "../src/agents/phylax/sign-guard.ts";
import { lookalike, recipientCheck } from "../src/agents/phylax/recipient-check.ts";
import { orderCheck, maxMarketOrderValue, type Finding } from "../src/agents/phylax/order-check.ts";
import { agentKeys, type Flag } from "../src/agents/phylax/agent-keys.ts";
import { clause, isProxyCode, reading, systemAddress } from "../src/agents/phylax/common.ts";
import { MAIN_META, NOW, USER, XYZ_META, clearinghouse, ctxWith, marketRouter, type FakeClient, type HlRouter, type MarketWorld } from "./phylax-fakes.ts";

const DAY = 86_400_000;
/** Placeholders for victims and their contracts. */
const VICTIM = "0x1111111111111111111111111111111111111111";
const SAFE = "0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe";
const DSPROXY = "0xd5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5";
const NFT = "0xc011ec7100000000000000000000000000000001";
/** Attacker-side addresses from public incident reports. */
const BYBIT_ATTACK_CONTRACT = "0x96221423681A6d52E184D440a8eFCEbB105C7242";
const BYBIT_BACKDOOR_IMPL = "0xbDd077f651EBe7f7b3cE16fe5F2b025BE2969516";
const ATTACKER = "0xa77ac4e7a77ac4e7a77ac4e7a77ac4e7a77ac4e7";
const FAKE_MULTISEND = "0x40a2accbd92bca938b02010e17a5b8929b491300";
const MULTISEND_CALL_ONLY_141 = "0x9641d764fc13c8B624c04430C7356C1C7C8102e2";
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const WHYPE_H = "0x5555555555555555555555555555555555555555";
const WHYPE_E = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const USDC_H = "0xb88339CB7199b77E23DB6E890353E22632Ba630f";
const ROUTER = "0x61EbbC3A29f1970aF2Ce862bA9c5364832E14d17";
const DELEGATE = "0xde1e9a7ede1e9a7ede1e9a7ede1e9a7ede1e9a7e";

const ABI = parseAbi([
  "function approve(address,uint256)",
  "function increaseAllowance(address,uint256)",
  "function transfer(address,uint256)",
  "function setOwner(address)",
  "function aggregate((address target, bytes callData)[] calls)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
  "function multiSend(bytes transactions)",
]);

/** Answers getCode from a map (address → bytecode); anything else is a plain wallet. eth_call always succeeds. */
function codeClient(code: Record<string, string>): FakeClient {
  const lower = Object.fromEntries(Object.entries(code).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    getCode: async ({ address }: { address: string }) => lower[address.toLowerCase()] ?? "0x",
    call: async () => ({ data: "0x" }),
  } as unknown as FakeClient;
}
const contracts = (...as: string[]) => codeClient(Object.fromEntries(as.map((a) => [a, "0x6080604052"])));

type SignOut = { decision: string; risk: number; effects: { action: string; detail: string }[]; signals: { rule: string; weight: number; severity: string; detail: string }[]; reading: string };
const sign = async (v: Record<string, unknown>, client: FakeClient) => (await signGuard.run(signGuard.input.parse(v), ctxWith(client))) as SignOut;
const rules = (o: { signals: { rule: string }[] }) => o.signals.map((s) => s.rule);
const sentences = (r: string) => r.split(/(?<=\.)\s+(?=[A-Z])/);

function assertReading(r: string, startsWith: RegExp) {
  assert.match(r, startsWith);
  const n = sentences(r).length;
  assert.ok(n >= 1 && n <= 3, `reading has ${n} sentences: ${r}`);
  assert.doesNotMatch(r, /undefined|null|NaN|\[object/);
  assert.ok(r.endsWith("."), r);
}

const packMulti = (ops: { op: number; to: string; value?: bigint; data: Hex }[]) =>
  concat(ops.map((o) => encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [o.op, o.to as `0x${string}`, o.value ?? 0n, BigInt((o.data.length - 2) / 2), o.data])));

/* ---------- common helpers ---------- */

test("common: reading keeps 1-3 sentences; clause removes inner sentence breaks; proxy and system addresses", () => {
  assert.equal(reading(["a", "b", "c", "d"]), "A. B. C.");
  assert.equal(reading(["one.", null, "two:"]), "One. Two.");
  assert.equal(clause("first part. Second part."), "first part; Second part");
  assert.equal(isProxyCode("0x363d3d373d3d3d363d73" + "ab".repeat(20) + "5af43d82803e903d91602b57fd5bf3"), true);
  assert.equal(isProxyCode("0x60806040" + "360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"), true);
  assert.equal(isProxyCode("0x6080604052"), false);
  assert.deepEqual(systemAddress("0x20000000000000000000000000000000000000c8"), { token: 200 });
  assert.deepEqual(systemAddress("0x2222222222222222222222222222222222222222"), { token: "HYPE" });
  assert.equal(systemAddress("0x20aa000000000000000000000000000000000001"), null);
});

/* ---------- sign-guard: Safe ---------- */

test("sign-guard: a Safe execTransaction that delegatecalls an unknown contract is blocked (Bybit pattern)", async () => {
  const inner = encodeFunctionData({ abi: ABI, functionName: "transfer", args: [BYBIT_BACKDOOR_IMPL, 0n] });
  const data = encodeFunctionData({ abi: ABI, functionName: "execTransaction", args: [BYBIT_ATTACK_CONTRACT, 0n, inner, 1, 45746n, 0n, 0n, "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000", "0x"] });
  const out = await sign({ chain: "hyperevm", tx: { to: SAFE, data } }, contracts(SAFE, BYBIT_ATTACK_CONTRACT));
  assert.equal(out.decision, "block");
  assert.ok(rules(out).includes("safe-delegatecall"));
  assert.equal(out.signals.find((s) => s.rule === "safe-delegatecall")!.severity, "high");
  assertReading(out.reading, /^Block \(risk 85\/100\): this transaction delegatecalls 0x96221423681A6d52E184D440a8eFCEbB105C7242/);
  assert.match(out.reading, /MultiSend/);
});

test("sign-guard: a SafeTx signature delegatecalling a fake MultiSend is blocked (0xhabitat pattern)", async () => {
  const batch = encodeFunctionData({ abi: ABI, functionName: "multiSend", args: [packMulti([{ op: 0, to: USDC_H, data: encodeFunctionData({ abi: ABI, functionName: "transfer", args: [ATTACKER, 1n] }) }])] });
  const out = await sign({ chain: "hyperevm", typedData: { domain: { chainId: 999, verifyingContract: SAFE }, primaryType: "SafeTx", message: { to: FAKE_MULTISEND, value: "0", data: batch, operation: 1, safeTxGas: 0, baseGas: 0, gasPrice: 0, gasToken: "0x0000000000000000000000000000000000000000", refundReceiver: "0x0000000000000000000000000000000000000000", nonce: 7 } } }, contracts(SAFE));
  assert.equal(out.decision, "block");
  assert.ok(rules(out).includes("safe-delegatecall"));
});

test("sign-guard: a SafeTx through Safe's own MultiSendCallOnly is decoded call by call (Request Finance pattern)", async () => {
  const approve = encodeFunctionData({ abi: ABI, functionName: "approve", args: [ATTACKER, maxUint256] });
  const pay = encodeFunctionData({ abi: ABI, functionName: "transfer", args: [ROUTER, 5_000_000n] });
  const batch = encodeFunctionData({ abi: ABI, functionName: "multiSend", args: [packMulti([{ op: 0, to: USDC_H, data: pay }, { op: 0, to: USDC_H, data: approve }])] });
  const out = await sign({ chain: "hyperevm", typedData: { domain: { chainId: 999, verifyingContract: SAFE }, primaryType: "SafeTx", message: { to: MULTISEND_CALL_ONLY_141, value: "0", data: batch, operation: 1, nonce: 8 } } }, contracts(SAFE, USDC_H, ROUTER));
  assert.ok(!rules(out).includes("safe-delegatecall"), JSON.stringify(out.signals));
  assert.ok(out.effects.some((e) => e.action === "safe-delegatecall" && /MultiSendCallOnly 1\.4\.1/.test(e.detail)));
  assert.equal(out.effects.filter((e) => e.action === "transfer" || e.action === "approve").length, 2);
  assert.ok(rules(out).includes("approval-to-wallet"), "the hidden approval is to a plain wallet");
  assert.equal(out.decision, "block");
  const packed = packMulti([{ op: 0, to: USDC_H, data: pay }]);
  assert.equal(decodeMultiSend(packed)?.[0]?.to.toLowerCase(), USDC_H.toLowerCase());
  assert.equal(decodeMultiSend("0x00ab"), null, "truncated batches do not decode");
});

/* ---------- sign-guard: EIP-7702 ---------- */

test("sign-guard: EIP-7702 delegation on every chain to an empty address is blocked", async () => {
  const out = await sign({ chain: "hyperevm", tx: { from: VICTIM, to: VICTIM, authorizationList: [{ address: DELEGATE, chainId: 0, nonce: 12, r: "0x1", s: "0x2", yParity: 1 }] } }, codeClient({}));
  assert.equal(out.decision, "block");
  for (const r of ["eip7702-delegation", "delegation-all-chains", "delegation-to-empty"]) assert.ok(rules(out).includes(r), r);
  assert.ok(!rules(out).includes("calldata-to-wallet"));
  assertReading(out.reading, /^Block \(risk \d+\/100\): this transaction sets your wallet's code to/);
  assert.match(out.reading, /zero address/);
});

test("sign-guard: EIP-7702 to an upgradeable proxy is blocked, to a plain contract reviewed, to zero allowed", async () => {
  const proxy = "0x60806040" + "360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
  const p = await sign({ chain: "hyperevm", tx: { to: VICTIM, authorizationList: [{ address: DELEGATE, chainId: 999 }] } }, codeClient({ [DELEGATE]: proxy }));
  assert.ok(rules(p).includes("delegation-to-proxy"));
  assert.equal(p.decision, "block");
  const plain = await sign({ chain: "hyperevm", tx: { to: VICTIM, authorizationList: [{ address: DELEGATE, chainId: "0x3e7" }] } }, contracts(DELEGATE));
  assert.deepEqual(rules(plain), ["eip7702-delegation"]);
  assert.equal(plain.decision, "review");
  const wrong = await sign({ chain: "elysium", tx: { to: VICTIM, authorizationList: [{ address: DELEGATE, chainId: 1 }] } }, contracts(DELEGATE));
  assert.ok(rules(wrong).includes("wrong-chain"));
  const reset = await sign({ chain: "hyperevm", tx: { to: VICTIM, authorizationList: [{ address: "0x0000000000000000000000000000000000000000", chainId: 999 }] } }, codeClient({}));
  assert.equal(reset.decision, "allow");
  assert.equal(reset.effects[0]!.action, "revoke-delegation");
  assertReading(reset.reading, /^Allow \(risk 0\/100\): this transaction clears your wallet's EIP-7702 code/);
});

/* ---------- sign-guard: calls ---------- */

test("sign-guard: setOwner on a DSProxy to someone else is blocked ($55M DAI pattern)", async () => {
  const data = encodeFunctionData({ abi: ABI, functionName: "setOwner", args: [ATTACKER] });
  const out = await sign({ chain: "hyperevm", tx: { from: VICTIM, to: DSPROXY, data } }, contracts(DSPROXY));
  assert.deepEqual(rules(out).sort(), ["admin-action", "owner-to-other"]);
  assert.equal(out.decision, "block");
  assert.match(out.reading, new RegExp(ATTACKER.slice(0, 10), "i"));
  const self = await sign({ chain: "hyperevm", tx: { from: VICTIM, to: DSPROXY, data: encodeFunctionData({ abi: ABI, functionName: "setOwner", args: [VICTIM] }) } }, contracts(DSPROXY));
  assert.ok(!rules(self).includes("owner-to-other"));
});

test("sign-guard: increaseAllowance is flagged on its own; unlimited to a wallet is blocked", async () => {
  const out = await sign({ chain: "hyperevm", tx: { to: WHYPE_H, data: encodeFunctionData({ abi: ABI, functionName: "increaseAllowance", args: [ATTACKER, maxUint256] }) } }, contracts(WHYPE_H));
  for (const r of ["increase-allowance", "unlimited-approval", "approval-to-wallet"]) assert.ok(rules(out).includes(r), r);
  assert.equal(out.decision, "block");
  assert.match(out.effects[0]!.detail, /on top of any allowance/);
  assertReading(out.reading, /^Block/);
  assert.match(out.reading, /revoke/);
});

test("sign-guard: native value sent to a claim() on an unknown contract is reviewed", async () => {
  const lure = "0xc1a10000000000000000000000000000000c1a1a";
  const out = await sign({ chain: "hyperevm", tx: { to: lure, data: "0x4e71d92d", value: "50000000000000000" } }, contracts(lure));
  assert.ok(rules(out).includes("payable-claim"));
  assert.equal(out.decision, "review");
  assertReading(out.reading, /^Review \(risk 30\/100\): this transaction sends 0\.05 HYPE/);
  const free = await sign({ chain: "hyperevm", tx: { to: lure, data: "0x4e71d92d" } }, contracts(lure));
  assert.ok(!rules(free).includes("payable-claim"), "a claim that costs nothing is not the lure");
});

test("sign-guard: Multicall3 aggregate is unpacked; token transfers to HyperCore system addresses", async () => {
  const inner = encodeFunctionData({ abi: ABI, functionName: "approve", args: [ATTACKER, maxUint256] });
  const agg = await sign({ chain: "hyperevm", tx: { to: MULTICALL3, data: encodeFunctionData({ abi: ABI, functionName: "aggregate", args: [[{ target: WHYPE_H, callData: inner }]] }) } }, contracts(MULTICALL3, WHYPE_H));
  assert.equal(agg.effects[0]!.action, "batch");
  assert.ok(rules(agg).includes("approval-to-wallet"));
  const sys = "0x20000000000000000000000000000000000000c8";
  const wrong = await sign({ chain: "elysium", tx: { to: WHYPE_E, data: encodeFunctionData({ abi: ABI, functionName: "transfer", args: [sys, 10n] }) } }, contracts(WHYPE_E));
  assert.ok(rules(wrong).includes("system-address-wrong-chain"));
  assert.equal(wrong.decision, "block");
  const right = await sign({ chain: "hyperevm", tx: { to: WHYPE_H, data: encodeFunctionData({ abi: ABI, functionName: "transfer", args: [sys, 10n] }) } }, contracts(WHYPE_H));
  assert.equal(right.decision, "allow");
  assert.match(right.effects[0]!.detail, /HyperCore system address/);
});

/* ---------- sign-guard: typed data ---------- */

test("sign-guard: a verifyingContract written as a number is decoded and blocked (stETH permit case)", async () => {
  const out = await sign(
    { chain: "hyperevm", typedData: { domain: { name: "Liquid staked Ether 2.0", version: "2", chainId: 999, verifyingContract: "996101235222674412020337938588541139382869425796" }, primaryType: "Permit", message: { owner: VICTIM, spender: ROUTER, value: "1000", nonce: 0, deadline: Math.floor(NOW / 1000) + 3600 } } },
    contracts(ROUTER),
  );
  assert.ok(rules(out).includes("numeric-address"));
  assert.match(out.signals.find((s) => s.rule === "numeric-address")!.detail.toLowerCase(), /0xae7ab96520de3a18e5e111b5eaab095312d7fe84/);
  assert.ok(rules(out).includes("permit-domain-not-token"), "no token contract at that address on this chain");
  assert.equal(out.decision, "block");
  assertReading(out.reading, /^Block .*this signature lets/);
});

test("sign-guard: wrong chain alone asks for review; a missing chainId is noted on permits", async () => {
  const wrong = await sign({ chain: "hyperevm", typedData: { domain: { name: "Permit2", chainId: 1, verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3" }, primaryType: "PermitSingle", message: { details: { token: WHYPE_H, amount: "1000", expiration: Math.floor(NOW / 1000) + 3600, nonce: 0 }, spender: ROUTER, sigDeadline: Math.floor(NOW / 1000) + 1800 } } }, contracts(ROUTER));
  assert.deepEqual(rules(wrong).sort(), ["offchain-permit", "wrong-chain"]);
  assert.equal(wrong.decision, "review");
  const noChain = await sign({ chain: "hyperevm", typedData: { domain: { name: "USDC", verifyingContract: USDC_H }, primaryType: "Permit", message: { owner: VICTIM, spender: ROUTER, value: "5", deadline: Math.floor(NOW / 1000) + 60 } } }, contracts(ROUTER, USDC_H));
  assert.ok(rules(noChain).includes("no-chain-id"));
  const fake2 = await sign({ chain: "hyperevm", typedData: { domain: { name: "Permit2", chainId: 999, verifyingContract: ATTACKER }, primaryType: "PermitSingle", message: { details: { token: WHYPE_H, amount: "1", expiration: 0, nonce: 0 }, spender: ROUTER, sigDeadline: 0 } } }, contracts(ROUTER));
  assert.ok(rules(fake2).includes("domain-mismatch"));
});

test("sign-guard: Permit2 expiration 0 is same-block only; maximum expiration never expires", async () => {
  const p = (expiration: unknown) => ({ chain: "hyperevm", typedData: { domain: { name: "Permit2", chainId: 999 }, primaryType: "PermitSingle", message: { details: { token: WHYPE_H, amount: "1000", expiration, nonce: 0 }, spender: ROUTER, sigDeadline: Math.floor(NOW / 1000) + 1800 } } });
  const zero = await sign(p(0), contracts(ROUTER));
  assert.match(zero.effects[0]!.detail, /only in the block it is used/);
  assert.ok(!rules(zero).includes("long-allowance"));
  const never = await sign(p("281474976710655"), contracts(ROUTER));
  assert.match(never.effects[0]!.detail, /no expiry/);
  assert.ok(rules(never).includes("long-allowance"));
  const month = await sign(p(Math.floor(NOW / 1000) + 29 * 86400), contracts(ROUTER));
  assert.ok(!rules(month).includes("long-allowance"), "Uniswap's own 30-day allowance is normal");
});

test("sign-guard: Seaport bulk listings that pay nothing and Blur roots", async () => {
  const order = (paid: string) => ({ offerer: VICTIM, offer: [{ itemType: 2, token: NFT, identifierOrCriteria: "1" }], consideration: [{ itemType: 0, startAmount: paid, endAmount: paid, recipient: VICTIM }] });
  const bulk = await sign({ chain: "hyperevm", typedData: { domain: { name: "Seaport", version: "1.6", chainId: 999 }, primaryType: "BulkOrder", message: { tree: [[order("1"), order("0")], [order("1"), order("1")]] } } }, codeClient({}));
  assert.ok(rules(bulk).includes("seaport-free-listing"));
  assert.ok(rules(bulk).includes("seaport-bulk-listing"));
  assert.ok(rules(bulk).includes("many-items"));
  assert.match(bulk.signals.find((s) => s.rule === "seaport-free-listing")!.detail, /4 of 4 orders/);
  assert.equal(bulk.decision, "block");
  const root = await sign({ chain: "hyperevm", typedData: { domain: { name: "Blur Exchange", version: "1.0", chainId: 999, verifyingContract: ATTACKER }, primaryType: "Root", message: { root: "0x" + "ab".repeat(32) } } }, codeClient({}));
  assert.deepEqual(rules(root), ["blur-bulk-root"]);
  assert.equal(root.decision, "review");
  const blur = (price: string) => ({ chain: "hyperevm", typedData: { domain: { name: "Blur Exchange", version: "1.0", chainId: 999 }, primaryType: "Order", message: { trader: VICTIM, side: 1, collection: NFT, tokenId: "7", amount: "1", price, listingTime: 0, expirationTime: 0 } } });
  assert.equal((await sign(blur("0"), codeClient({}))).decision, "block");
  assert.deepEqual(rules(await sign(blur("2000000000000000000"), codeClient({}))), ["blur-order"]);
});

const hlTyped = (kind: string, message: Record<string, unknown>, verifyingContract = "0x0000000000000000000000000000000000000000") => ({ chain: "hyperevm", typedData: { domain: { name: "HyperliquidSignTransaction", version: "1", chainId: 42161, verifyingContract }, primaryType: `HyperliquidTransaction:${kind}`, message: { hyperliquidChain: "Mainnet", ...message } } });

test("sign-guard: Hyperliquid agent expiry, revocations, builder caps and domain spoofing", async () => {
  const far = await sign(hlTyped("ApproveAgent", { agentAddress: ATTACKER, agentName: `bot valid_until ${NOW + 400 * DAY}`, nonce: 1 }), codeClient({}));
  assert.ok(rules(far).includes("agent-expiry-too-long"));
  assert.match(far.effects[0]!.detail, /"bot"/);
  const week = await sign(hlTyped("ApproveAgent", { agentAddress: ATTACKER, agentName: `bot valid_until ${NOW + 7 * DAY}`, nonce: 1 }), codeClient({}));
  assert.deepEqual(rules(week), ["approve-agent"]);
  assert.match(week.effects[0]!.detail, /until 2026-12-21/);
  assert.ok(rules(await sign(hlTyped("ApproveAgent", { agentAddress: ATTACKER, agentName: "bot", nonce: 1 }), codeClient({}))).includes("agent-no-expiry"));
  const revoke = await sign(hlTyped("ApproveAgent", { agentAddress: "0x0000000000000000000000000000000000000000", agentName: "bot", nonce: 1 }), codeClient({}));
  assert.equal(revoke.decision, "allow");
  assert.equal(revoke.effects[0]!.action, "revoke");
  assert.equal((await sign(hlTyped("ApproveBuilderFee", { maxFeeRate: "0%", builder: ATTACKER, nonce: 1 }), codeClient({}))).effects[0]!.action, "revoke");
  assert.ok(rules(await sign(hlTyped("ApproveBuilderFee", { maxFeeRate: "2%", builder: ATTACKER, nonce: 1 }), codeClient({}))).includes("builder-fee-over-cap"));
  const spoof = await sign(hlTyped("UsdSend", { destination: ATTACKER, amount: "100", time: 1 }, ATTACKER), codeClient({}));
  assert.ok(rules(spoof).includes("hyperliquid-domain-mismatch"));
  const evm = await sign(hlTyped("SendToEvmWithData", { token: "USDC:0x6d1e7cde53ba9467b783cb7c530ce054", amount: "10", sourceDex: "", destinationRecipient: ATTACKER, addressEncoding: "hex", destinationChainId: 999, gasLimit: 200000, data: "0xdeadbeef", nonce: 1 }), codeClient({}));
  assert.ok(rules(evm).includes("send-with-calldata"));
  assertReading(far.reading, /^Review \(risk \d+\/100\): this signature authorises/);
  assert.match(far.reading, /valid_until/);
});

/* ---------- recipient-check ---------- */

test("recipient: poisoning threshold follows the CMU study (3 leading, 4 trailing) and its mirror", () => {
  const real = "0xabc1234567890123456789012345678900ef0123";
  const make = (head: string, tail: string) => `0x${head}${"9".repeat(40 - head.length - tail.length)}${tail}`;
  assert.equal(lookalike(real, make("abc", "0123")).poisoned, true, "(3, 4)");
  assert.equal(lookalike(real, make("abc1", "123")).poisoned, true, "(4, 3)");
  assert.equal(lookalike(real, make("abc", "123")).poisoned, false, "(3, 3) is 6 characters: not enough");
  assert.equal(lookalike(real, make("ab", "f0123")).poisoned, false, "(2, 5): the head does not match");
});

function chainClient(per: { code?: string; nonce?: number; balance?: bigint; token?: { symbol: string; decimals: number } }): FakeClient {
  const readContract = async ({ functionName }: { functionName: "symbol" | "decimals" }) => {
    if (!per.token) throw new Error("execution reverted");
    return per.token[functionName];
  };
  return { getCode: async () => per.code ?? "0x", getTransactionCount: async () => per.nonce ?? 0, getBalance: async () => per.balance ?? 0n, readContract } as unknown as FakeClient;
}
type RecipientOut = { verdict: string; signals: { rule: string; detail: string; severity: string }[]; reading: string };
const recipient = async (v: Record<string, unknown>, client: FakeClient, role: unknown = { role: "missing" }) => (await recipientCheck.run(recipientCheck.input.parse(v), ctxWith(client, () => role))) as RecipientOut;

test("recipient: a generated lookalike says stop, with a reading that names both addresses", async () => {
  const expected = "0x7e57ab12c0ffee000000000000000000a11ce0de";
  const fake = "0x7e57ab12999999999999999999999999a11ce0de";
  const out = await recipient({ address: fake, expected }, chainClient({ nonce: 1 }), { role: "user" });
  assert.equal(out.verdict, "stop");
  const s = out.signals.find((x) => x.rule === "address-poisoning")!;
  assert.match(s.detail, /first 8 and last 8/);
  assert.match(s.detail, /generated on purpose/);
  assert.equal(s.severity, "high");
  assertReading(out.reading, /^Stop \(risk \d+\/100\): do not send to 0x/);
  assert.match(out.reading, /0x7e57ab12c0ffee/i);
  assert.match(out.reading, /never from transaction history/);
});

test("recipient: EIP-7702 delegated wallets are a check; token system addresses are recognised", async () => {
  const d = await recipient({ address: "0x9999999999999999999999999999999999999998" }, chainClient({ code: "0xef0100" + "cd".repeat(20), nonce: 4 }), { role: "user" });
  assert.equal(d.verdict, "check");
  assert.ok(d.signals.some((s) => s.rule === "delegated-wallet"));
  assertReading(d.reading, /^Check before sending to 0x9999/);
  assert.match(d.reading, /0xcdcdcdcd/i);
  const sys = await recipient({ address: "0x20000000000000000000000000000000000000c8" }, chainClient({}), { role: "missing" });
  assert.match(sys.signals.find((s) => s.rule === "system-address")!.detail, /spot token #200/);
});

test("recipient: a known token contract is a stop, and the reading says where to send instead", async () => {
  const out = await recipient({ address: WHYPE_H }, chainClient({ code: "0x6080" }), { role: "missing" });
  assert.equal(out.verdict, "stop");
  assert.match(out.signals.find((s) => s.rule === "token-contract")!.detail, /WHYPE \(HyperEVM\) token contract itself.*only wraps into WHYPE/);
  assertReading(out.reading, /^Stop \(risk 70\/100\): do not send to 0x5555555555555555555555555555555555555555/);
  assert.match(out.reading, /their own wallet address/);
});

test("recipient: an unknown contract that answers like an ERC-20 token is a stop; other contracts are not", async () => {
  const addr = "0x1234567890abcdef1234567890abcdef12345678";
  const token = await recipient({ address: addr }, chainClient({ code: "0x6080", token: { symbol: "PURR", decimals: 18 } }), { role: "missing" });
  assert.equal(token.verdict, "stop");
  assert.match(token.signals.find((s) => s.rule === "token-contract")!.detail, /PURR token contract on Elysium and HyperEVM/);
  const plain = await recipient({ address: addr }, chainClient({ code: "0x6080" }), { role: "missing" });
  assert.ok(!plain.signals.some((s) => s.rule === "token-contract"));
  assert.equal(plain.verdict, "ok");
});

test("recipient: the ok reading describes every chain", async () => {
  const out = await recipient({ address: "0x1234567890abcdef1234567890abcdef12345678" }, chainClient({ nonce: 3, balance: 10n ** 18n }), { role: "user" });
  assert.equal(out.verdict, "ok");
  assertReading(out.reading, /^OK \(risk 0\/100\): 0x1234567890(abcdef|ABCDEF|AbCdEf)/i);
  assert.match(out.reading, /a wallet on Elysium \(3 transactions, 1 HYPE\), a wallet on HyperEVM/);
  const vault = await recipient({ address: "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303" }, chainClient({ nonce: 1 }), { role: "vault" });
  assert.match(vault.signals.find((s) => s.rule === "hypercore-vault")!.detail, /4 days for HLP/);
});

/* ---------- order-check ---------- */

type OrderOut = { verdict: string; findings: Finding[]; reading: string; normalized: { size: string; price: string | null } | null };
const order = async (o: Record<string, unknown>, w: MarketWorld = {}) => (await orderCheck.run(orderCheck.input.parse(o), ctxWith({}, marketRouter(w)))) as OrderOut;
const lv = (o: OrderOut, check: string) => o.findings.filter((f) => f.check === check).map((f) => f.level);

test("order-check: Hyperliquid's maximum order value by max leverage", async () => {
  assert.deepEqual([40, 25, 20, 10, 5, 3].map(maxMarketOrderValue), [30e6, 30e6, 5e6, 2e6, 5e5, 5e5]);
  assert.deepEqual(lv(await order({ coin: "HPOS", side: "buy", size: "6000000" }), "max-order-value"), ["reject"], "$600k market order on a 3x market");
  assert.deepEqual(lv(await order({ coin: "SOL", side: "buy", size: "1000000", price: "58" }), "max-order-value"), ["reject"], "$58M limit on a 20x market (cap $50M)");
  assert.deepEqual(lv(await order({ coin: "BTC", side: "buy", size: "0.01", price: "46000" }), "max-order-value"), []);
});

test("order-check: a large share of a thin market's volume is a warning", async () => {
  const o = await order({ coin: "PURR/USDC", side: "buy", size: "1500000", price: "0.0553" });
  assert.deepEqual(lv(o, "thin-market"), ["warn"]);
  assert.match(o.findings.find((f) => f.check === "thin-market")!.detail, /10\.26% of PURR\/USDC's 24h volume/);
  assert.deepEqual(lv(await order({ coin: "PURR/USDC", side: "buy", size: "1000", price: "0.0553" }), "thin-market"), []);
  assertReading(o.reading, /^Warn: buy 1500000 PURR\/USDC at 0\.0553 \(about 82950 USDC\) can be sent, but 1 check needs a look \(thin-market\)/);
});

test("order-check: mark far from oracle warns on the main dex, is info on a builder dex", async () => {
  const meta = structuredClone(MAIN_META) as [unknown, Record<string, string>[]];
  meta[1][0]!.oraclePx = "48000.0";
  assert.deepEqual(lv(await order({ coin: "BTC", side: "buy", size: "0.01", price: "46000" }, { meta }), "mark-oracle-gap"), ["warn"]);
  assert.deepEqual(lv(await order({ coin: "BTC", side: "buy", size: "0.01", price: "46000" }), "mark-oracle-gap"), []);
  const xyzMeta = structuredClone(XYZ_META) as [unknown, Record<string, string>[]];
  xyzMeta[1][0]!.oraclePx = "340.0";
  const tsla = await order({ coin: "xyz:TSLA", side: "buy", size: "1", price: "350" }, { xyzMeta });
  assert.deepEqual(lv(tsla, "mark-oracle-gap"), ["info"]);
  assert.deepEqual(lv(tsla, "builder-dex"), ["info"]);
});

test("order-check: liquidation distance for a new position at the given leverage", async () => {
  const o = await order({ coin: "BTC", side: "buy", size: "0.01", price: "46000", leverage: 10 });
  const f = o.findings.find((x) => x.check === "liquidation-estimate")!;
  assert.match(f.detail, /at 10x isolated, a move of 8\.75% against the position \(to about 41975\)/);
  const long = { state: clearinghouse([{ coin: "BTC", szi: "0.5" }]) };
  assert.deepEqual(lv(await order({ coin: "BTC", side: "sell", size: "0.2", price: "47000", reduceOnly: true, user: USER }, long), "liquidation-estimate"), [], "closing has no liquidation price");
});

test("order-check: open-order limit and address rate limit", async () => {
  const long = clearinghouse([{ coin: "BTC", szi: "0.5" }]);
  const full = Array.from({ length: 1000 }, (_, i) => ({ coin: "BTC", oid: i }));
  const ro = await order({ coin: "BTC", side: "sell", size: "0.2", price: "47000", reduceOnly: true, user: USER }, { state: long, openOrders: full, rateLimit: { cumVlm: "50000000000", nRequestsUsed: 1, nRequestsCap: 50000010000 } });
  assert.deepEqual(lv(ro, "open-orders"), ["reject"]);
  const capped = await order({ coin: "BTC", side: "buy", size: "0.01", price: "46000", user: USER }, { openOrders: full, rateLimit: { cumVlm: "100.0", nRequestsUsed: 10, nRequestsCap: 10100 } });
  assert.deepEqual(lv(capped, "open-orders"), ["warn"]);
  const limited = await order({ coin: "BTC", side: "buy", size: "0.01", price: "46000", user: USER }, { rateLimit: { cumVlm: "100.0", nRequestsUsed: 10100, nRequestsCap: 10100, nRequestsSurplus: 0 } });
  assert.deepEqual(lv(limited, "rate-limit"), ["warn"]);
  assert.deepEqual(lv(await order({ coin: "BTC", side: "buy", size: "0.01", price: "46000", user: USER }), "rate-limit"), []);
});

test("order-check: readings for a fixable reject, a market order and a plain pass", async () => {
  const fix = await order({ coin: "BTC", side: "buy", size: "0.0012345", price: "46000.5" });
  assertReading(fix.reading, /^Reject: buy 0\.0012345 BTC perp at 46000\.5 \(about \$56\.\d+\) fails 2 checks \(size-precision, price-tick\)/);
  assert.match(fix.reading, /Send it as size 0\.00123 at 46000 instead\.$/);
  const unfixable = await order({ coin: "MATIC", side: "buy", size: "100", price: "0.37" });
  assert.match(unfixable.reading, /Do not send it until these are fixed\.$/);
  const market = await order({ coin: "BTC", side: "buy", size: "0.8" });
  assertReading(market.reading, /^OK: buy 0\.8 BTC perp at market \(about \$37483\.\d+\) passes every check/);
  assert.match(market.reading, /IOC limit at 46855/);
  const plain = await order({ coin: "BTC", side: "buy", size: "0.002", price: "45000", leverage: 10 });
  assertReading(plain.reading, /^OK: buy 0\.002 BTC perp at 45000 \(about \$90\) passes every check\. At 10x isolated/);
});

/* ---------- agent-keys ---------- */

const AGENT = "0x57ea93cf8e94a4673c9774e607a4c2f962d2caae";
function keysRouter(w: { agents?: unknown[]; multisig?: unknown; builders?: string[]; perp?: string; role?: unknown }): HlRouter {
  return (b) => {
    switch (b.type) {
      case "userRole":
        return w.role ?? { role: "user" };
      case "extraAgents":
        return String(b.user).toLowerCase() === USER ? (w.agents ?? []) : [];
      case "subAccounts":
        return null;
      case "userToMultiSigSigners":
        return w.multisig ?? null;
      case "approvedBuilders":
        return w.builders ?? [];
      case "maxBuilderFee":
        return 50;
      case "clearinghouseState":
        return clearinghouse([], String(b.user).toLowerCase() === USER ? (w.perp ?? "1000.0") : "0.0", "0.0");
      case "spotClearinghouseState":
        return { balances: [] };
      default:
        return new Error(`unexpected ${String(b.type)}`);
    }
  };
}
type KeysOut = { verdict: string; flags: Flag[]; reading: string };
const keys = async (user: string, w: Parameters<typeof keysRouter>[0]) => (await agentKeys.run(agentKeys.input.parse({ user }), ctxWith({}, keysRouter(w)))) as KeysOut;
const flagRules = (o: KeysOut) => o.flags.map((f) => f.rule);

test("agent-keys: unfunded accounts, expired agents and replay; single-signer multi-sig; builder cap", async () => {
  const unfunded = await keys(USER, { perp: "0.0", agents: [{ name: "bot", address: AGENT, validUntil: NOW + 10 * DAY }, { name: "old", address: "0x059f234f83c2cc1606625f52593b5e60c6c01759", validUntil: NOW - DAY }] });
  assert.ok(flagRules(unfunded).includes("unfunded-account"));
  assert.match(unfunded.flags.find((f) => f.rule === "expired")!.detail, /replayed/);
  assert.equal(unfunded.verdict, "clean", "both are info");
  const ms = await keys(USER, { multisig: { authorizedUsers: [AGENT, "0xcab81d4a7594749046bfa36ca5ea74b11a3f4ae7"], threshold: 1 } });
  assert.ok(flagRules(ms).includes("multisig-single-signer"));
  assert.match(ms.flags.find((f) => f.rule === "multi-sig")!.detail, /HyperEVM side stays/);
  const ten = Array.from({ length: 10 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "b")}`);
  assert.ok(flagRules(await keys(USER, { builders: ten })).includes("builder-cap"));
  assert.ok(!flagRules(await keys(USER, { builders: ten.slice(0, 9) })).includes("builder-cap"));
});

test("agent-keys: readings for clean, review and unused accounts", async () => {
  const empty = await keys(USER, {});
  assertReading(empty.reading, /^Clean: only the main wallet can act for 0xECB63/i);
  const forever = await keys(USER, { agents: [{ name: "forever", address: AGENT, validUntil: null }] });
  assert.equal(forever.verdict, "review");
  assertReading(forever.reading, /^Review: 1 API wallet, 0 builder approvals can act for 0x[0-9a-fA-F]{40}, and 1 flag needs attention \(no-expiry\)/);
  assert.match(forever.reading, /"forever" \(0x57ea…2caae\)|"forever" \(0x57EA/i);
  assert.match(forever.reading, /valid_until of at most 180 days/);
  const fine = await keys(USER, { agents: [{ name: "bot", address: AGENT, validUntil: NOW + 30 * DAY }] });
  assertReading(fine.reading, /^Clean: 1 API wallet, 0 builder approvals can act for 0x[0-9a-fA-F]{40}, and none is flagged/);
  const unused = await keys(AGENT, { role: { role: "missing" } });
  assertReading(unused.reading, /^Clean: 0x57ea93cf8e94a4673c9774e607a4c2f962d2caae has never been used on Hyperliquid/i);
});

test("common: a slow RPC call times out instead of stalling the skill", async () => {
  const { withTimeout } = await import("../src/agents/phylax/common.ts");
  await assert.rejects(withTimeout(new Promise(() => {}), 20), /timed out after 20 ms/);
  assert.equal(await withTimeout(Promise.resolve(7), 20), 7);
});

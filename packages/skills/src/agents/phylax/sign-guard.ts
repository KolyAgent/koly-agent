import { decodeFunctionData, formatEther, getAddress, isAddress, isHex, maxUint160, maxUint256, parseAbi, toFunctionSelector, type Address, type Hex } from "viem";
import { z } from "zod";
import type { SkillContext, SkillDef } from "../../types.ts";
import { RPC_TIMEOUT_MS, SAFE_DELEGATECALL_TARGETS, addressSchema, chainSchema, clause, codeKind, combine, isProxyCode, knownName, reading, severity, systemAddress, withTimeout, type Signal } from "./common.ts";

// The last look before a wallet signs. Decodes what a transaction or EIP-712 signature would actually allow, runs the
// transaction as an eth_call against the live chain, and answers allow / review / block with every reason.
// Rule sources and which thresholds are researched vs. Phylax's own: docs/research/phylax-rules.md, section 1.

const authInput = z
  .object({
    address: addressSchema.describe("The delegate contract the wallet's code would point to."),
    chainId: z
      .union([z.number().int().nonnegative(), z.string().regex(/^(\d{1,20}|0x[0-9a-fA-F]{1,16})$/)])
      .describe("The chain the authorization is for; 0 means every chain."),
    nonce: z.union([z.number().int().nonnegative(), z.string().max(80)]).optional(),
  })
  .describe("One EIP-7702 authorization tuple. Signature fields (r, s, yParity) may be included and are ignored.");

const txInput = z
  .object({
    from: addressSchema.optional().describe("The wallet that would sign. Needed to simulate the transaction."),
    to: addressSchema.describe("The contract or wallet the transaction is sent to."),
    data: z.string().refine((s) => isHex(s) && s.length % 2 === 0, "hex bytes starting with 0x").default("0x").describe("Calldata, as hex."),
    value: z.string().regex(/^\d{1,78}$/).default("0").describe("HYPE sent with the call, in wei (decimal string)."),
    authorizationList: z.array(authInput).max(16).optional().describe("EIP-7702 authorizations sent with the transaction (a type-4 transaction). Each one sets the signer's wallet code."),
  })
  .strict();

const typedInput = z
  .object({
    domain: z.record(z.string(), z.unknown()).describe("The EIP-712 domain (name, version, chainId, verifyingContract)."),
    primaryType: z.string().max(100).describe('The type being signed, e.g. "Permit", "PermitSingle", "SafeTx", "HyperliquidTransaction:ApproveAgent".'),
    message: z.record(z.string(), z.unknown()).describe("The message fields."),
    types: z.record(z.string(), z.unknown()).optional().describe("The type definitions (optional, not needed for the check)."),
  })
  .describe("An EIP-712 signature request, as eth_signTypedData_v4 receives it.");

const input = z
  .object({
    chain: chainSchema,
    tx: txInput.optional().describe("A transaction the wallet is asked to send."),
    typedData: typedInput.optional(),
  })
  .strict()
  .refine((v) => !!v.tx !== !!v.typedData, "give exactly one of tx or typedData");

const ABI = parseAbi([
  "function approve(address spender, uint256 amount)",
  "function increaseAllowance(address spender, uint256 addedValue)",
  "function decreaseAllowance(address spender, uint256 subtractedValue)",
  "function setApprovalForAll(address operator, bool approved)",
  "function transfer(address to, uint256 amount)",
  "function transferFrom(address from, address to, uint256 amount)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "function deposit()",
  "function withdraw(uint256 amount)",
  "function multicall(bytes[] data)",
  "function multicall(uint256 deadline, bytes[] data)",
  "function aggregate((address target, bytes callData)[] calls)",
  "function tryAggregate(bool requireSuccess, (address target, bytes callData)[] calls)",
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls)",
  "function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls)",
  "function transferOwnership(address newOwner)",
  "function setOwner(address newOwner)",
  "function changeOwner(address newOwner)",
  "function renounceOwnership()",
  "function upgradeTo(address newImplementation)",
  "function upgradeToAndCall(address newImplementation, bytes data)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
  "function multiSend(bytes transactions)",
]);
const PERMIT2_ABI = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)", "function lockdown((address token, address spender)[] approvals)"]);
const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const UNLIMITED = maxUint256 / 2n;
const UNLIMITED_160 = maxUint160 / 2n;
const MAX_UINT48 = 2n ** 48n - 1n;
const ZERO = "0x0000000000000000000000000000000000000000";
const DAY = 86_400_000;
/** Builder fees above this are only possible on spot (Hyperliquid caps perps at 0.1%, spot at 1%). [R] builder codes docs. */
const BUILDER_PERP_CAP_PCT = 0.1;
const BUILDER_SPOT_CAP_PCT = 1;
/** Hyperliquid's longest API-wallet validity (approveAgent valid_until). [R] exchange endpoint docs. */
const AGENT_MAX_DAYS = 180;
/** Uniswap's own front end signs Permit2 allowances for 30 days (and signatures for 30 minutes): longer is unusual. [R] */
const LONG_DEADLINE_DAYS = 30;
/** A marketplace payment to the seller at or below this many base units is treated as nothing ("0 or 1 wei" listings). [J] */
const DUST = 1000n;
/** Argument-less claim-style functions that phishing sites ask users to call with native value. [J] */
const LURE_SELECTORS = new Set<string>(["claim()", "Claim()", "claimReward()", "ClaimReward()", "claimRewards()", "ClaimRewards()", "SecurityUpdate()", "securityUpdate()"].map((f) => toFunctionSelector(`function ${f}`)));

export interface Effect {
  action: string;
  detail: string;
}

type Ctx = SkillContext;
type Chain = "elysium" | "hyperevm";
interface Run {
  ctx: Ctx;
  chain: Chain;
  /** The signer, when known. */
  from: Address | null;
  effects: Effect[];
  s: Signal[];
}

const chainIdOf = (chain: Chain) => (chain === "elysium" ? 99901n : 999n);

async function codeAt(ctx: Ctx, chain: Chain, a: Address): Promise<string | null> {
  try {
    return (await withTimeout(ctx.chains.evm(chain).getCode({ address: a }), RPC_TIMEOUT_MS)) ?? "0x";
  } catch {
    return null;
  }
}

/** True for a plain wallet (no code, or an EIP-7702 delegated wallet), false for a contract, null when the RPC fails. */
async function isWallet(ctx: Ctx, chain: Chain, a: Address): Promise<boolean | null> {
  const code = await codeAt(ctx, chain, a);
  return code === null ? null : codeKind(code) !== "contract";
}

function who(a: string): string {
  const n = knownName(a);
  return n ? `${a} (${n})` : a;
}

const amountText = (v: bigint, cap: bigint) => (v >= cap ? "ALL" : v.toString());

async function spenderSignals(r: Run, spender: Address, unlimited: boolean, what: string) {
  const known = knownName(spender);
  if (unlimited) r.s.push({ rule: "unlimited-approval", weight: known ? 15 : 40, detail: `grants ${who(spender)} unlimited access to ${what}` });
  if (!known && (await isWallet(r.ctx, r.chain, spender)) === true)
    r.s.push({ rule: "approval-to-wallet", weight: 65, detail: `the spender ${spender} is a plain wallet or has no code yet, not a deployed contract: real apps have a contract spend for you, drainers use a wallet or an address they deploy to later` });
}

export function decodeCall(to: Address, data: Hex): { name: string; args: readonly unknown[] } | null {
  if (data === "0x" || data.length < 10) return null;
  if (to.toLowerCase() === PERMIT2) {
    try {
      const d = decodeFunctionData({ abi: PERMIT2_ABI, data });
      return { name: `permit2.${d.functionName}`, args: d.args ?? [] };
    } catch {
      /* fall through */
    }
  }
  try {
    const d = decodeFunctionData({ abi: ABI, data });
    return { name: d.functionName, args: d.args ?? [] };
  } catch {
    return null;
  }
}

/** Safe MultiSend packs each call as operation (1 byte) | to (20) | value (32) | data length (32) | data. */
export function decodeMultiSend(packed: Hex): { operation: number; to: Address; value: bigint; data: Hex }[] | null {
  const h = packed.slice(2);
  const out: { operation: number; to: Address; value: bigint; data: Hex }[] = [];
  let i = 0;
  while (i < h.length) {
    if (i + 170 > h.length) return null;
    const operation = parseInt(h.slice(i, i + 2), 16);
    const to = getAddress(`0x${h.slice(i + 2, i + 42)}`);
    const value = BigInt(`0x${h.slice(i + 42, i + 106)}`);
    const len = Number(BigInt(`0x${h.slice(i + 106, i + 170)}`)) * 2;
    if (i + 170 + len > h.length || out.length >= 100) return null;
    out.push({ operation, to, value, data: `0x${h.slice(i + 170, i + 170 + len)}` as Hex });
    i += 170 + len;
  }
  return out;
}

/** A call made by a Safe (from execTransaction, a SafeTx signature or a MultiSend entry). operation 1 is delegatecall. */
async function analyseSafeOp(r: Run, to: Address, value: bigint, data: Hex, operation: number, depth: number) {
  if (operation === 1) {
    const lib = SAFE_DELEGATECALL_TARGETS[to.toLowerCase()];
    if (!lib) {
      r.effects.push({ action: "safe-delegatecall", detail: `delegatecalls ${who(to)}: that contract's code would run inside the Safe with full control of its funds, owners and implementation` });
      r.s.push({ rule: "safe-delegatecall", weight: 85, detail: `a delegatecall to ${to}, which is not one of Safe's own MultiSend or SignMessageLib contracts: this is how the Bybit Safe lost $1.5B` });
      return;
    }
    r.effects.push({ action: "safe-delegatecall", detail: `delegatecalls ${lib} (${to}), the Safe library built for this` });
  }
  await analyseCall(r, to, data, value, depth + 1);
}

async function analyseCall(r: Run, to: Address, data: Hex, value: bigint, depth: number) {
  const { effects, s } = r;
  const sys = systemAddress(to);
  if (value > 0n) {
    effects.push({ action: "send-hype", detail: `sends ${formatEther(value)} HYPE to ${who(to)}${sys && r.chain === "hyperevm" ? ", which credits it to your own HyperCore balance" : ""}` });
    if (sys) await systemAddressOnElysium(r, to);
  }
  const call = decodeCall(to, data);
  if (!call) {
    if (data !== "0x") {
      effects.push({ action: "unknown-call", detail: `calls function ${data.slice(0, 10)} on ${who(to)} (not a standard token function, could not decode)` });
      if (value > 0n && data.length === 10 && LURE_SELECTORS.has(data.slice(0, 10).toLowerCase()) && !knownName(to))
        s.push({ rule: "payable-claim", weight: 30, detail: `pays ${formatEther(value)} HYPE into a claim-style function on an unknown contract: fake airdrop and "security update" sites collect money this way` });
    }
    return;
  }
  const a = call.args;
  switch (call.name) {
    case "approve":
    case "increaseAllowance": {
      const [spender, amount] = a as [Address, bigint];
      if (call.name === "approve" && amount === 0n) {
        effects.push({ action: "revoke", detail: `sets ${who(spender)}'s allowance on token ${who(to)} to zero` });
        break;
      }
      const unlimited = amount >= UNLIMITED;
      effects.push({ action: "approve", detail: `lets ${who(spender)} spend ${unlimited ? "ALL" : amount.toString()} (base units) of token ${who(to)}${call.name === "increaseAllowance" ? " on top of any allowance it already has" : ""}` });
      if (call.name === "increaseAllowance")
        s.push({ rule: "increase-allowance", weight: 15, detail: "increaseAllowance is a non-standard approval (dropped from OpenZeppelin 5) that drainers favour because wallets often show it less clearly than approve" });
      await spenderSignals(r, spender, unlimited, `token ${who(to)}`);
      break;
    }
    case "decreaseAllowance": {
      const [spender] = a as [Address, bigint];
      effects.push({ action: "revoke", detail: `lowers ${who(spender)}'s allowance on token ${who(to)}` });
      break;
    }
    case "setApprovalForAll": {
      const [operator, approved] = a as [Address, boolean];
      effects.push({ action: approved ? "approve-all" : "revoke", detail: `${approved ? "gives" : "removes"} ${who(operator)} control of every item in collection ${who(to)}` });
      if (approved) {
        s.push({ rule: "approve-all", weight: knownName(operator) ? 20 : 50, detail: `setApprovalForAll lets ${who(operator)} move every NFT you hold in this collection` });
        await spenderSignals(r, operator, false, "the collection");
      }
      break;
    }
    case "permit2.approve": {
      const [token, spender, amount, expiration] = a as [Address, Address, bigint, number];
      const unlimited = amount >= UNLIMITED_160;
      effects.push({ action: "permit2-approve", detail: `through Permit2, lets ${who(spender)} spend ${amountText(amount, UNLIMITED_160)} of ${who(token)}, ${permit2Expiry(expiration, r.ctx.now()).text}` });
      if (amount > 0n) await spenderSignals(r, spender, unlimited, `token ${who(token)} via Permit2`);
      break;
    }
    case "permit2.lockdown":
      effects.push({ action: "revoke", detail: "revokes Permit2 approvals" });
      break;
    case "transfer": {
      const [dest, amount] = a as [Address, bigint];
      const destSys = systemAddress(dest);
      effects.push({ action: "transfer", detail: `sends ${amount.toString()} (base units) of token ${who(to)} to ${who(dest)}${destSys && r.chain === "hyperevm" ? ", a HyperCore system address that bridges the tokens to your own HyperCore balance if this token is linked" : ""}` });
      if (dest.toLowerCase() === ZERO) s.push({ rule: "transfer-to-zero", weight: 80, detail: "sends the tokens to the zero address: they are gone" });
      else if (dest.toLowerCase() === to.toLowerCase()) s.push({ rule: "transfer-to-token-contract", weight: 60, detail: "sends the tokens to the token's own contract, where they are usually stuck for good" });
      else if (destSys) await systemAddressOnElysium(r, dest);
      break;
    }
    case "transferFrom":
    case "safeTransferFrom": {
      const [from, dest, amount] = a as [Address, Address, bigint];
      effects.push({ action: "transfer-from", detail: `moves ${amount.toString()} of ${who(to)} from ${from} to ${who(dest)}` });
      break;
    }
    case "permit": {
      const [, spender, amount] = a as [Address, Address, bigint];
      effects.push({ action: "permit", detail: `submits a signed permit letting ${who(spender)} spend ${amountText(amount, UNLIMITED)} of ${who(to)}` });
      await spenderSignals(r, spender, amount >= UNLIMITED, `token ${who(to)}`);
      break;
    }
    case "deposit":
      effects.push({ action: "wrap", detail: `wraps HYPE${knownName(to) ? "" : ` (but ${to} is not a WHYPE contract we recognise)`}` });
      if (!knownName(to)) s.push({ rule: "unknown-wrapper", weight: 30, detail: "deposit() on a contract that is not a known WHYPE" });
      break;
    case "withdraw":
      effects.push({ action: "unwrap", detail: `withdraws ${(a[0] as bigint).toString()} from ${who(to)}` });
      break;
    case "transferOwnership":
    case "setOwner":
    case "changeOwner":
    case "renounceOwnership":
    case "upgradeTo":
    case "upgradeToAndCall": {
      const target = a[0] as Address | undefined;
      effects.push({ action: "admin", detail: `${call.name}${target ? ` to ${who(target)}` : ""} on ${who(to)}: changes who controls the contract or what code it runs` });
      s.push({ rule: "admin-action", weight: 50, detail: `${call.name} hands over or changes control of ${who(to)}; only sign it if you own the contract and meant to` });
      if ((call.name === "setOwner" || call.name === "changeOwner" || call.name === "transferOwnership") && target && r.from && target.toLowerCase() !== r.from.toLowerCase())
        s.push({ rule: "owner-to-other", weight: 40, detail: `makes ${target}, not the signer ${r.from}, the owner: a $55M DAI loss in 2024 came from signing setOwner on a DSProxy to an attacker` });
      break;
    }
    case "execTransaction": {
      const [innerTo, innerValue, innerData, operation] = a as [Address, bigint, Hex, number];
      effects.push({ action: "safe-exec", detail: `executes a transaction from Safe ${who(to)}: a ${operation === 1 ? "delegatecall" : "call"} to ${who(innerTo)}${innerValue > 0n ? ` with ${formatEther(innerValue)} HYPE` : ""}` });
      if (depth >= 3) break;
      await analyseSafeOp({ ...r, from: to }, getAddress(innerTo), innerValue, innerData, Number(operation), depth);
      break;
    }
    case "multiSend": {
      const calls = decodeMultiSend(a[0] as Hex);
      if (!calls) {
        s.push({ rule: "bad-batch", weight: 30, detail: "a MultiSend batch that does not decode: it cannot be reviewed" });
        break;
      }
      effects.push({ action: "batch", detail: `runs ${calls.length} Safe calls in one transaction` });
      if (depth >= 3) break;
      for (const c of calls.slice(0, 20)) await analyseSafeOp(r, c.to, c.value, c.data, c.operation, depth);
      if (calls.length > 20) s.push({ rule: "large-batch", weight: 20, detail: `${calls.length} calls in one batch, only the first 20 were reviewed` });
      break;
    }
    case "multicall":
    case "aggregate":
    case "tryAggregate":
    case "aggregate3":
    case "aggregate3Value": {
      if (depth >= 2) {
        s.push({ rule: "deep-batch", weight: 30, detail: "batch inside a batch: hard to review" });
        break;
      }
      let calls: { target: Address; callData: Hex; value: bigint }[];
      if (call.name === "multicall") {
        const list = (typeof a[0] === "bigint" ? a[1] : a[0]) as Hex[];
        calls = list.map((d) => ({ target: to, callData: d, value: 0n }));
      } else {
        const raw = (call.name === "tryAggregate" ? a[1] : a[0]) as { target: Address; callData: Hex; value?: bigint }[];
        calls = raw.map((c) => ({ target: getAddress(c.target), callData: c.callData, value: c.value ?? 0n }));
      }
      effects.push({ action: "batch", detail: `runs ${calls.length} calls in one transaction` });
      for (const c of calls.slice(0, 20)) await analyseCall(r, c.target, c.callData, c.value, depth + 1);
      if (calls.length > 20) s.push({ rule: "large-batch", weight: 20, detail: `${calls.length} calls in one batch, only the first 20 were reviewed` });
      break;
    }
  }
}

/** HyperCore system addresses exist only on HyperEVM: on Elysium nothing credits funds sent there back to anyone. */
async function systemAddressOnElysium(r: Run, dest: Address) {
  if (r.chain !== "elysium") return;
  const code = await codeAt(r.ctx, r.chain, dest);
  if (code !== null && codeKind(code) === "eoa")
    r.s.push({ rule: "system-address-wrong-chain", weight: 60, detail: `${dest} is a HyperCore system address, which only works on HyperEVM: on Elysium nothing is deployed there, so funds sent to it are lost` });
}

async function analyseAuthorizations(r: Run, list: z.infer<typeof authInput>[]) {
  for (const auth of list) {
    const delegate = auth.address;
    const cid = asBig(auth.chainId);
    if (delegate.toLowerCase() === ZERO) {
      r.effects.push({ action: "revoke-delegation", detail: "clears your wallet's EIP-7702 code, so it is a plain wallet again" });
      continue;
    }
    r.effects.push({ action: "eip7702-delegation", detail: `sets your wallet's code to ${who(delegate)} on ${cid === 0n ? "every EVM chain" : `chain ${cid}`}: every call to your address would then run that contract` });
    r.s.push({ rule: "eip7702-delegation", weight: 50, detail: `an EIP-7702 delegation to ${delegate}: most delegations seen since Pectra point at sweeper contracts that forward everything the wallet receives to an attacker` });
    if (cid === 0n) r.s.push({ rule: "delegation-all-chains", weight: 40, detail: "chain id 0 makes the delegation valid on every EVM chain where your nonce matches, not only this one" });
    else if (cid !== null && cid !== chainIdOf(r.chain)) r.s.push({ rule: "wrong-chain", weight: 40, detail: `the authorization is for chain ${cid}, not ${r.chain}` });
    const code = await codeAt(r.ctx, r.chain, delegate);
    if (code === null) continue;
    const kind = codeKind(code);
    if (kind !== "contract")
      r.s.push({ rule: "delegation-to-empty", weight: 60, detail: `nothing is deployed at ${delegate} on ${r.chain}: whoever deploys there later decides what your wallet does` });
    else if (isProxyCode(code)) r.s.push({ rule: "delegation-to-proxy", weight: 40, detail: `${delegate} is an upgradeable proxy: its admin can change the code your wallet runs at any time` });
  }
}

function asBig(v: unknown): bigint | null {
  try {
    if (typeof v === "bigint") return v;
    if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
    if (typeof v === "string" && /^(\d+|0x[0-9a-fA-F]+)$/.test(v)) return BigInt(v);
    return null;
  } catch {
    return null;
  }
}

/** An address field as a wallet would sign it. Wallets also accept a number (decimal string or integer) and pad it to 20
 *  bytes, which hides the address from the user: a known drainer trick ([S12]). */
function addrField(v: unknown): { address: Address | null; numeric: boolean } {
  if (typeof v === "string" && isAddress(v, { strict: false })) return { address: getAddress(v), numeric: false };
  const n = typeof v === "string" && /^\d{1,49}$/.test(v) ? BigInt(v) : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : typeof v === "string" && /^0x[0-9a-fA-F]{1,39}$/.test(v) ? BigInt(v) : null;
  if (n === null || n >= 2n ** 160n) return { address: null, numeric: false };
  return { address: getAddress(`0x${n.toString(16).padStart(40, "0")}`), numeric: true };
}

function addr(v: unknown): Address | null {
  return addrField(v).address;
}

function numericSignal(r: Run, field: string, raw: unknown, a: Address) {
  r.s.push({ rule: "numeric-address", weight: 60, detail: `${field} is written as the number ${String(raw).slice(0, 60)} instead of an address; the wallet signs it as ${a}, but shows a number: drainers use this to hide the real contract` });
}

/** Seconds-since-epoch deadline → readable, with how far away it is. */
function deadlineText(v: unknown, nowMs: number): { text: string; farDays: number | null } {
  const d = asBig(v);
  if (d === null) return { text: "no deadline given", farDays: null };
  if (d >= 10n ** 12n) return { text: "no real deadline (never expires)", farDays: Infinity };
  const days = (Number(d) * 1000 - nowMs) / DAY;
  return { text: `valid until ${new Date(Number(d) * 1000).toISOString()}`, farDays: days };
}

/** Permit2 allowance expiration: 0 means "expires at block.timestamp" (usable only in the same block). */
function permit2Expiry(v: unknown, nowMs: number): { text: string; farDays: number | null } {
  const d = asBig(v);
  if (d === null) return { text: "with no expiration given", farDays: null };
  if (d === 0n) return { text: "valid only in the block it is used (expiration 0)", farDays: 0 };
  if (d >= MAX_UINT48) return { text: "with no expiry (maximum expiration)", farDays: Infinity };
  return deadlineText(d, nowMs);
}

function longDeadline(r: Run, rule: string, what: string, farDays: number | null) {
  if (farDays !== null && farDays > LONG_DEADLINE_DAYS)
    r.s.push({ rule, weight: 10, detail: farDays === Infinity ? `${what} never expires` : `${what} stays usable for ${Math.round(farDays)} days (Uniswap's own app uses at most ${LONG_DEADLINE_DAYS})` });
}

function analyseHyperliquid(r: Run, kind: string, m: Record<string, unknown>) {
  const { effects, s } = r;
  const dest = addr(m.destination);
  const testnet = m.hyperliquidChain === "Testnet";
  const where = testnet ? " on Hyperliquid testnet" : "";
  const now = r.ctx.now();
  switch (kind) {
    case "ApproveAgent": {
      const rawName = typeof m.agentName === "string" ? m.agentName : "";
      const until = /valid_until\s+(\d{9,16})/.exec(rawName);
      const name = rawName.replace(/\s*valid_until\s+\d+\s*/, "").trim();
      const agent = addr(m.agentAddress);
      if (agent?.toLowerCase() === ZERO) {
        effects.push({ action: "revoke", detail: `removes the ${name ? `API wallet named "${name}"` : "unnamed API wallet"} from your Hyperliquid account${where}` });
        break;
      }
      const untilMs = until ? (Number(until[1]) >= 1e12 ? Number(until[1]) : Number(until[1]) * 1000) : null;
      const days = untilMs === null ? null : (untilMs - now) / DAY;
      effects.push({
        action: "hyperliquid-approve-agent",
        detail: `authorises ${String(m.agentAddress ?? "an agent wallet")} to trade for your Hyperliquid account and its sub-accounts${name ? ` under the name "${name}" (replacing any agent with that name)` : " as your unnamed agent (replacing the current unnamed one)"}, ${untilMs === null ? "with no expiry" : `until ${new Date(untilMs).toISOString().slice(0, 10)}`}${where}`,
      });
      s.push({ rule: "approve-agent", weight: 45, detail: "an API wallet can place and cancel orders for you until it expires or is replaced: approve only keys you or an app you trust created" });
      if (days === null) s.push({ rule: "agent-no-expiry", weight: 10, detail: "no valid_until is set, so the key works until it is replaced" });
      else if (days > AGENT_MAX_DAYS) s.push({ rule: "agent-expiry-too-long", weight: 20, detail: `valid_until is ${Math.round(days)} days away; Hyperliquid allows at most ${AGENT_MAX_DAYS}, so this request was not made by a standard client` });
      break;
    }
    case "ApproveBuilderFee": {
      const rate = typeof m.maxFeeRate === "string" ? m.maxFeeRate : String(m.maxFeeRate ?? "?");
      const p = Number(rate.replace("%", ""));
      if (p === 0) {
        effects.push({ action: "revoke", detail: `withdraws builder ${String(m.builder ?? "?")}'s permission to charge a fee${where}` });
        break;
      }
      effects.push({ action: "hyperliquid-builder-fee", detail: `lets builder ${String(m.builder ?? "?")} add a fee of up to ${rate} to orders sent through its app${where}` });
      if (Number.isFinite(p) && p > BUILDER_SPOT_CAP_PCT) s.push({ rule: "builder-fee-over-cap", weight: 40, detail: `${rate} is above Hyperliquid's 1% maximum builder fee: no honest app asks for it, and Hyperliquid rejects it` });
      else if (Number.isFinite(p) && p > BUILDER_PERP_CAP_PCT) s.push({ rule: "high-builder-fee", weight: 30, detail: `${rate} is above Hyperliquid's 0.1% perp cap and can apply to every spot trade through that app` });
      else s.push({ rule: "builder-fee", weight: 10, detail: "a builder fee approval: check you are on the app you think you are" });
      break;
    }
    case "ConvertToMultiSigUser":
      effects.push({ action: "hyperliquid-multisig", detail: `converts your Hyperliquid account into a multi-sig controlled by: ${String(m.signers ?? "?").slice(0, 400)}${where}` });
      s.push({ rule: "convert-to-multisig", weight: 70, detail: "after this every HyperCore action needs the listed signers and your own key alone can no longer act (only the HyperEVM side stays with it): a known account-takeover trick" });
      break;
    case "Withdraw":
    case "UsdSend":
    case "SpotSend":
    case "SendAsset": {
      const sys = dest ? systemAddress(dest) : null;
      const sub = typeof m.fromSubAccount === "string" && m.fromSubAccount ? ` from sub-account ${m.fromSubAccount}` : "";
      const dexes = kind === "SendAsset" && (m.sourceDex !== undefined || m.destinationDex !== undefined) ? ` (dex "${String(m.sourceDex ?? "")}" to "${String(m.destinationDex ?? "")}")` : "";
      effects.push({ action: "hyperliquid-send", detail: `${kind} of ${String(m.amount ?? "?")}${m.token ? ` ${String(m.token).split(":")[0]}` : ""}${sub} to ${dest ?? String(m.destination ?? "?")}${dexes}${sys ? ", a system address: the funds go to your own HyperEVM balance" : ""}${where}` });
      if (!sys) s.push({ rule: "moves-funds", weight: 15, detail: "moves funds out of your Hyperliquid account: confirm the destination address character by character" });
      if (!dest) s.push({ rule: "bad-destination", weight: 40, detail: "the destination is not a valid address" });
      break;
    }
    case "SendToEvmWithData": {
      const data = typeof m.data === "string" ? m.data : "";
      effects.push({ action: "hyperliquid-send-to-evm", detail: `sends ${String(m.amount ?? "?")}${m.token ? ` ${String(m.token).split(":")[0]}` : ""} to ${String(m.destinationRecipient ?? "?")} on chain ${String(m.destinationChainId ?? "?")}${data && data !== "0x" ? ` and runs ${Math.floor((data.length - 2) / 2)} bytes of call data there` : ""}${where}` });
      s.push({ rule: "moves-funds", weight: 15, detail: "moves funds out of your Hyperliquid account: confirm the recipient and chain" });
      if (data && data !== "0x") s.push({ rule: "send-with-calldata", weight: 25, detail: "the transfer also executes call data on the destination chain, which this check cannot decode" });
      break;
    }
    case "UsdClassTransfer": {
      const sub = /subaccount:(0x[0-9a-fA-F]{40})/.exec(String(m.amount ?? ""));
      effects.push({ action: "hyperliquid-internal", detail: `moves ${String(m.amount ?? "?").split(" ")[0]} USDC ${m.toPerp === false ? "from perp to spot" : m.toPerp === true ? "from spot to perp" : "between your perp and spot balances"}${sub ? ` for sub-account ${sub[1]}` : ""}${where}` });
      break;
    }
    case "CDeposit":
    case "CWithdraw":
      effects.push({ action: "hyperliquid-stake", detail: `${kind === "CDeposit" ? "moves" : "unstakes"} ${String(m.wei ?? "?")} HYPE (base units) ${kind === "CDeposit" ? "into your staking balance" : "from staking (it unlocks after Hyperliquid's unstaking queue)"}${where}` });
      break;
    case "TokenDelegate":
      effects.push({ action: "hyperliquid-stake", detail: `${m.isUndelegate ? "undelegates" : "delegates"} ${String(m.wei ?? "?")} staked HYPE (base units) ${m.isUndelegate ? "from" : "to"} validator ${String(m.validator ?? "?")}${where}` });
      break;
    case "UserDexAbstraction":
    case "UserSetAbstraction":
      effects.push({ action: "hyperliquid-account-mode", detail: `changes how margin is shared across your Hyperliquid balances (${kind === "UserDexAbstraction" ? `dex abstraction ${m.enabled ? "on" : "off"}` : `mode "${String(m.abstraction ?? "?")}"`}) for ${String(m.user ?? "your account")}${where}` });
      break;
    default:
      effects.push({ action: "hyperliquid-action", detail: `signs a Hyperliquid ${kind} action${dest ? ` to ${dest}` : ""}${m.amount ? ` for ${String(m.amount)}` : ""}${where}` });
      s.push({ rule: "unfamiliar-hyperliquid-action", weight: 20, detail: `${kind} is not an action Phylax decodes in detail: read every field before signing` });
  }
}

/** Every Seaport order in a message: OrderComponents itself, or the leaves of a BulkOrder tree. */
function seaportOrders(v: unknown, out: Record<string, unknown>[] = [], depth = 0): Record<string, unknown>[] {
  if (depth > 24 || out.length >= 300) return out;
  if (Array.isArray(v)) for (const x of v) seaportOrders(x, out, depth + 1);
  else if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.offer) || Array.isArray(o.consideration)) out.push(o);
    else if ("tree" in o) seaportOrders(o.tree, out, depth + 1);
  }
  return out;
}

function analyseSeaport(r: Run, primaryType: string, m: Record<string, unknown>) {
  const orders = seaportOrders(primaryType === "BulkOrder" ? m.tree : m);
  let free = 0;
  let items = 0;
  for (const o of orders) {
    const offerer = addr(o.offerer);
    const offer = Array.isArray(o.offer) ? o.offer : [];
    items += offer.length;
    const consideration = Array.isArray(o.consideration) ? (o.consideration as Record<string, unknown>[]) : [];
    const paid = consideration.filter((c) => offerer && addr(c?.recipient)?.toLowerCase() === offerer.toLowerCase()).reduce((t, c) => t + (asBig(c?.endAmount) ?? asBig(c?.startAmount) ?? 0n), 0n);
    if (offerer && paid <= DUST) free++;
  }
  r.effects.push({ action: "marketplace-order", detail: primaryType === "BulkOrder" ? `signs ${orders.length} Seaport listings at once, offering ${items} item${items === 1 ? "" : "s"}` : `signs a Seaport listing offering ${items} item${items === 1 ? "" : "s"}` });
  if (free) r.s.push({ rule: "seaport-free-listing", weight: 80, detail: `${free === orders.length && free === 1 ? "nothing in this order pays you" : `${free} of ${orders.length} orders pay you nothing (or ${DUST} base units at most)`}: signing gives the listed items away` });
  else r.s.push({ rule: "seaport-order", weight: 25, detail: "a Seaport order: check the price you receive against what you list" });
  if (primaryType === "BulkOrder") r.s.push({ rule: "seaport-bulk-listing", weight: 30, detail: `one signature lists ${orders.length} orders: a single bulk listing signature cost one collector over $1.1M` });
  if (items > 3) r.s.push({ rule: "many-items", weight: 30, detail: `the signature offers ${items} items at once` });
}

type Typed = z.infer<typeof typedInput>;

/** What the typed-data handlers share: the message, the parsed domain and whether it targets this chain. */
interface TypedView {
  m: Record<string, unknown>;
  domainName: string;
  vc: { address: Address | null; numeric: boolean };
  /** The verifying contract as given, for display. */
  verifying: string;
  sameChain: boolean;
}

/** Checks on the EIP-712 domain: the chain it names and whether its verifying contract fits the app it claims to be. */
function domainChecks(r: Run, t: Typed): TypedView {
  const { s } = r;
  const domainName = typeof t.domain.name === "string" ? t.domain.name : "";
  const isHyperliquid = domainName === "HyperliquidSignTransaction" || (domainName === "Exchange" && t.primaryType === "Agent");
  const domainChain = asBig(t.domain.chainId);
  const wanted = chainIdOf(r.chain);
  const valueMoving = /^(Permit|PermitSingle|PermitBatch|Permit(Batch)?(Witness)?TransferFrom|OrderComponents|BulkOrder|SafeTx)$/.test(t.primaryType) || domainName === "Blur Exchange";
  if (domainChain !== null && domainChain !== wanted && !isHyperliquid) s.push({ rule: "wrong-chain", weight: 40, detail: `the signature is for chain ${domainChain}, not ${r.chain} (${wanted}): wallets should refuse a domain for another chain` });
  if (domainChain === null && valueMoving && !isHyperliquid) s.push({ rule: "no-chain-id", weight: 10, detail: "the domain has no chainId, so the same signature can be valid on any chain where this contract exists" });

  const vc = addrField(t.domain.verifyingContract);
  const verifying = vc.address ?? (typeof t.domain.verifyingContract === "string" ? t.domain.verifyingContract : "");
  if (vc.numeric && vc.address) numericSignal(r, "the domain's verifyingContract", t.domain.verifyingContract, vc.address);
  if (isHyperliquid && vc.address && vc.address.toLowerCase() !== ZERO)
    s.push({ rule: "hyperliquid-domain-mismatch", weight: 40, detail: `the domain claims to be Hyperliquid but names verifying contract ${vc.address}; Hyperliquid signatures always use the zero address` });
  if (domainName === "Permit2" && vc.address && vc.address.toLowerCase() !== PERMIT2)
    s.push({ rule: "domain-mismatch", weight: 35, detail: `the domain says Permit2 but the verifying contract is ${vc.address}, not the canonical Permit2 ${getAddress(PERMIT2)}` });
  return { m: t.message, domainName, vc, verifying, sameChain: domainChain === null || domainChain === wanted };
}

/** EIP-2612 or DAI-style permit: an off-chain allowance anyone holding the signature can submit. */
async function typedPermit(r: Run, v: TypedView) {
  const { effects, s } = r;
  const { m, vc, verifying } = v;
  const sp = addrField(m.spender);
  const spender = sp.address;
  if (!spender) {
    s.push({ rule: "bad-permit", weight: 40, detail: "a Permit without a valid spender address" });
    return;
  }
  if (sp.numeric) numericSignal(r, "the spender", m.spender, spender);
  // EIP-2612 has value; DAI-style permits have allowed (true = unlimited).
  const value = m.allowed === true ? maxUint256 : (asBig(m.value) ?? 0n);
  const dl = deadlineText(m.deadline ?? m.expiry, r.ctx.now());
  effects.push({ action: "permit-signature", detail: `lets ${who(spender)} spend ${amountText(value, UNLIMITED)} of ${verifying ? who(verifying) : "an unnamed token"}, ${dl.text}; anyone holding the signature can submit it` });
  s.push({ rule: "offchain-permit", weight: 25, detail: "an off-chain permit costs no gas to sign and is the most common drainer signature (56.7% of 2024's large losses)" });
  longDeadline(r, "long-deadline", "the permit", dl.farDays);
  if (vc.address && v.sameChain && (await isWallet(r.ctx, r.chain, vc.address)) === true)
    s.push({ rule: "permit-domain-not-token", weight: 30, detail: `the token named in the domain, ${vc.address}, is not a contract on ${r.chain}: the request does not match a real token here` });
  if (value > 0n) await spenderSignals(r, spender, value >= UNLIMITED, `token ${verifying ? who(verifying) : "(unnamed)"}`);
}

/** Permit2 AllowanceTransfer (PermitSingle, PermitBatch): sets allowances on one or more tokens. */
async function typedPermit2Allowance(r: Run, primaryType: string, v: TypedView) {
  const { effects, s } = r;
  const { m } = v;
  const details = (primaryType === "PermitSingle" ? [m.details] : Array.isArray(m.details) ? m.details : []) as Record<string, unknown>[];
  const sp = addrField(m.spender);
  const spender = sp.address;
  if (!spender) {
    s.push({ rule: "bad-permit", weight: 40, detail: "a Permit2 signature without a valid spender address" });
    return;
  }
  if (sp.numeric) numericSignal(r, "the spender", m.spender, spender);
  let unlimited = false;
  let longest: number | null = null;
  for (const d of details) {
    const amount = asBig(d?.amount) ?? 0n;
    if (amount >= UNLIMITED_160) unlimited = true;
    const exp = permit2Expiry(d?.expiration, r.ctx.now());
    if (exp.farDays !== null && (longest === null || exp.farDays > longest)) longest = exp.farDays;
    effects.push({ action: "permit2-signature", detail: `signs a Permit2 allowance of ${amountText(amount, UNLIMITED_160)} of ${who(String(d?.token))} to ${who(spender)}, ${exp.text}` });
  }
  s.push({ rule: "offchain-permit", weight: 25, detail: `a Permit2 ${primaryType} signature costs no gas and sets real allowances` });
  longDeadline(r, "long-allowance", "the Permit2 allowance", longest);
  longDeadline(r, "long-deadline", "the signature", deadlineText(m.sigDeadline, r.ctx.now()).farDays);
  await spenderSignals(r, spender, unlimited, "tokens via Permit2");
  if (details.length > 3) s.push({ rule: "many-tokens", weight: 30, detail: `the signature covers ${details.length} tokens at once` });
}

/** Permit2 SignatureTransfer: the signature itself moves the tokens once the spender submits it. */
async function typedSignatureTransfer(r: Run, v: TypedView) {
  const { effects, s } = r;
  const { m } = v;
  const permitted = (Array.isArray(m.permitted) ? m.permitted : [m.permitted]) as Record<string, unknown>[];
  const sp = addrField(m.spender);
  const spender = sp.address;
  if (sp.numeric && spender) numericSignal(r, "the spender", m.spender, spender);
  for (const p of permitted) effects.push({ action: "permit2-transfer-signature", detail: `lets ${spender ? who(spender) : "the submitter"} take ${amountText(asBig(p?.amount) ?? 0n, UNLIMITED)} of ${who(String(p?.token))} from your wallet in one go` });
  s.push({ rule: "signature-transfer", weight: 35, detail: "a Permit2 transfer signature: whoever holds it can pull the tokens without another approval from you" });
  longDeadline(r, "long-deadline", "the transfer signature", deadlineText(m.deadline, r.ctx.now()).farDays);
  if (spender) await spenderSignals(r, spender, permitted.some((p) => (asBig(p?.amount) ?? 0n) >= UNLIMITED), "tokens via Permit2");
  if (permitted.length > 3) s.push({ rule: "many-tokens", weight: 30, detail: `the signature covers ${permitted.length} tokens at once` });
}

/** A Safe owner's approval of a transaction: analysed as the call the Safe would make. */
async function typedSafeTx(r: Run, v: TypedView) {
  const { m, vc, verifying } = v;
  const to = addr(m.to);
  const operation = Number(asBig(m.operation) ?? 0n);
  const value = asBig(m.value) ?? 0n;
  const data = typeof m.data === "string" && isHex(m.data) ? (m.data as Hex) : ("0x" as Hex);
  r.effects.push({ action: "safe-signature", detail: `approves a transaction from Safe ${verifying || "(unnamed)"}${m.nonce !== undefined ? ` (nonce ${String(m.nonce)})` : ""}: a ${operation === 1 ? "delegatecall" : "call"} to ${to ? who(to) : "?"}${value > 0n ? ` with ${formatEther(value)} HYPE` : ""}` });
  if (!to) {
    r.s.push({ rule: "bad-safe-tx", weight: 40, detail: "a SafeTx without a valid target address" });
    return;
  }
  await analyseSafeOp({ ...r, from: vc.address }, to, value, data, operation, 0);
}

/** Blur's bulk-listing root and single orders; other apps' Root and Order messages are only described. */
function typedBlur(r: Run, primaryType: "Root" | "Order", v: TypedView) {
  const { effects, s } = r;
  const { m, domainName } = v;
  if (domainName !== "Blur Exchange") {
    const article = primaryType === "Order" ? "an" : "a";
    effects.push({ action: "typed-signature", detail: `signs ${article} ${primaryType} message for ${domainName || "an unnamed app"}` });
    return;
  }
  if (primaryType === "Root") {
    effects.push({ action: "marketplace-order", detail: "signs a Blur bulk-listing root: one hash that can stand for any number of listings, none of which the wallet can show" });
    s.push({ rule: "blur-bulk-root", weight: 45, detail: "a blind Blur bulk-listing signature: fake Blur sites use it to list every NFT you approved and buy them for nothing" });
    return;
  }
  const price = asBig(m.price) ?? 0n;
  const sell = String(m.side) === "1";
  effects.push({ action: "marketplace-order", detail: `signs a Blur ${sell ? "listing" : "bid"} for collection ${String(m.collection ?? "?")} at ${price.toString()} (base units)` });
  if (sell && price <= DUST) s.push({ rule: "blur-free-listing", weight: 80, detail: "the Blur listing price is zero or dust: signing gives the item away" });
  else s.push({ rule: "blur-order", weight: 25, detail: "a Blur order: check the price against what you meant" });
}

/** Hyperliquid's L1 action signature ("Agent" on the "Exchange" domain) carries only a hash of the action. */
function typedAgent(r: Run, v: TypedView) {
  const { m, domainName } = v;
  if (domainName !== "Exchange") {
    r.effects.push({ action: "typed-signature", detail: `signs an Agent message for ${domainName || "an unnamed app"}` });
    return;
  }
  r.effects.push({ action: "hyperliquid-l1-action", detail: `signs a Hyperliquid exchange action (orders, cancels, leverage, vault or staking moves) whose contents are only a hash here: the wallet cannot show what it does${m.source === "b" ? " (testnet)" : ""}` });
  r.s.push({ rule: "blind-hyperliquid-action", weight: 30, detail: "a blind Hyperliquid action signature: sign it only on app.hyperliquid.xyz or with your own code" });
}

async function analyseTyped(r: Run, t: Typed) {
  const v = domainChecks(r, t);
  switch (t.primaryType) {
    case "Permit":
      return typedPermit(r, v);
    case "PermitSingle":
    case "PermitBatch":
      return typedPermit2Allowance(r, t.primaryType, v);
    case "PermitTransferFrom":
    case "PermitBatchTransferFrom":
    case "PermitWitnessTransferFrom":
    case "PermitBatchWitnessTransferFrom":
      return typedSignatureTransfer(r, v);
    case "OrderComponents":
    case "BulkOrder":
      return analyseSeaport(r, t.primaryType, v.m);
    case "SafeTx":
      return typedSafeTx(r, v);
    case "Root":
    case "Order":
      return typedBlur(r, t.primaryType, v);
    case "Agent":
      return typedAgent(r, v);
    default:
      if (t.primaryType.startsWith("HyperliquidTransaction:")) analyseHyperliquid(r, t.primaryType.split(":")[1] ?? "", v.m);
      else r.effects.push({ action: "typed-signature", detail: `signs a ${t.primaryType} message for ${v.domainName || "an unnamed app"}` });
  }
}

/** What to do next, keyed by the strongest rule. */
const NEXT: Record<string, string> = {
  "approval-to-wallet": "do not sign it, and if you already approved this spender, revoke it (for example on revoke.cash)",
  "unlimited-approval": "approve only the amount this action needs, or do not sign",
  "seaport-free-listing": "do not sign it: a real listing names the price you receive",
  "blur-free-listing": "do not sign it: a real listing names the price you receive",
  "blur-bulk-root": "do not sign it unless you are listing on blur.io itself",
  "eip7702-delegation": "do not sign it unless you started a wallet upgrade in your own wallet app; if one was already signed, delegate to the zero address to reset",
  "delegation-to-empty": "do not sign it; if one was already signed, delegate to the zero address to reset the wallet",
  "delegation-all-chains": "do not sign it; if one was already signed, reset the delegation on every chain you use",
  "safe-delegatecall": "do not sign it: every signer should check the target against Safe's published MultiSend addresses",
  "numeric-address": "do not sign it: a real app never writes an address as a number",
  "convert-to-multisig": "do not sign it unless you set up this multi-sig yourself",
  "transfer-to-zero": "do not send it: fix the destination",
  "system-address-wrong-chain": "do not send it: use HyperEVM for HyperCore transfers",
  "owner-to-other": "do not sign it unless you mean to give the contract away",
  "signature-transfer": "sign only on the app you meant to use, and only for the amount shown",
  "approve-agent": "approve the key only if you or an app you trust just created it, and prefer a valid_until of days, not months",
};

function signReading(kind: "transaction" | "signature", decision: "allow" | "review" | "block", risk: number, effects: Effect[], signals: Signal[], simulation: { ran: boolean; ok: boolean | null; error: string | null }): string {
  const main = effects.find((e) => e.action !== "batch" && e.action !== "safe-exec") ?? effects[0];
  const what = main ? `this ${kind} ${clause(main.detail)}${effects.length > 1 ? ` (plus ${effects.length - 1} more effect${effects.length === 2 ? "" : "s"})` : ""}` : `this ${kind} moves no funds and calls no function`;
  const top = [...signals].sort((a, b) => b.weight - a.weight);
  const label = decision === "block" ? "Block" : decision === "review" ? "Review" : "Allow";
  const s1 = `${label} (risk ${risk}/100): ${what}`;
  if (decision === "allow") {
    const s2 = top[0] ? `Only a minor note: ${clause(top[0].detail)}` : simulation.ran ? `No rule fired and the live simulation ${simulation.ok ? "succeeded" : "failed"}` : "No rule fired";
    return reading([s1, s2, "Still confirm the amounts and addresses in the wallet before signing"]);
  }
  const s2 = `${top.length > 1 ? "Main reasons" : "Reason"}: ${clause(top[0]!.detail)}${top[1] ? `; and ${clause(top[1].detail)}` : ""}`;
  const next = NEXT[top[0]!.rule];
  const s3 = decision === "block" ? (next ?? "do not sign it; if a site or message pushed it, leave and revoke any approval already given to the same spender") : `sign only if every effect is what you meant${next ? `, otherwise ${next}` : ""}`;
  return reading([s1, s2, s3]);
}



export const signGuard: SkillDef<typeof input> = {
  id: "phylax/sign-guard",
  agent: "phylax",
  name: "Signature and transaction check",
  summary: "Tells an agent what a transaction or signature would really allow, and whether to sign it.",
  description:
    "Pass the transaction a wallet is about to send (to, data, value, the signer for a simulation, and any EIP-7702 authorizations) or the EIP-712 message it is about to sign, on Elysium or HyperEVM. Phylax decodes token approvals and revocations, unlimited allowances, increaseAllowance, approvals to a plain wallet or an address with no code instead of a contract, setApprovalForAll, EIP-2612 and DAI permits, Permit2 allowances and transfer signatures with their expiry, Seaport listings and bulk listings that pay you nothing, Blur listings and blind bulk roots, ownership and upgrade calls (including DSProxy setOwner), multicall and Multicall3 batches, Safe transactions and MultiSend batches with delegatecalls to anything but Safe's own libraries, EIP-7702 delegations (all-chain, to empty addresses or upgradeable proxies), addresses hidden as numbers, domains for the wrong chain, WHYPE wraps, token transfers to the zero address, the token contract or a HyperCore system address on the wrong chain, and Hyperliquid signatures: agent wallet approvals and their expiry, builder fee approvals against the 0.1% and 1% caps, multi-sig conversion, withdrawals, transfers and sends with call data, and blind exchange actions. With a signer it runs the transaction as an eth_call against the live chain to catch reverts. Answers allow, review or block, with a score, each reason with its severity, and a plain reading. Nothing is signed or sent, and the input never leaves the server.",
  priceUsd: "0.01",
  input,
  example: { chain: "hyperevm", tx: { to: "0x5555555555555555555555555555555555555555", data: "0x095ea7b30000000000000000000000001111111111111111111111111111111111111111ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", value: "0" } },
  timeoutMs: 30_000,
  async run({ chain, tx, typedData }, ctx) {
    const effects: Effect[] = [];
    const signals: Signal[] = [];
    let simulation: { ran: boolean; ok: boolean | null; error: string | null } = { ran: false, ok: null, error: null };
    const r: Run = { ctx, chain, from: tx?.from ?? null, effects, s: signals };
    if (tx) {
      const data = tx.data as Hex;
      const value = BigInt(tx.value);
      if (tx.authorizationList?.length) await analyseAuthorizations(r, tx.authorizationList);
      await analyseCall(r, tx.to, data, value, 0);
      if (tx.from) {
        try {
          await withTimeout(ctx.chains.evm(chain).call({ account: tx.from, to: tx.to, data, value }), RPC_TIMEOUT_MS * 2);
          simulation = { ran: true, ok: true, error: null };
        } catch (e) {
          if (/^timed out/.test((e as Error).message ?? "")) {
            // A slow RPC is not a revert: report that the simulation could not run.
            simulation = { ran: false, ok: null, error: "the RPC did not answer in time" };
          } else {
            const msg = (e as { shortMessage?: string }).shortMessage ?? "reverted";
            simulation = { ran: true, ok: false, error: msg.slice(0, 300) };
            signals.push({ rule: "simulation-failed", weight: 30, detail: `the transaction would fail right now: ${msg.slice(0, 160)}` });
          }
        }
      }
      if (data !== "0x") {
        const kind = await codeAt(ctx, chain, tx.to).then((c) => (c === null ? null : codeKind(c)));
        if (kind === "eoa" && !tx.authorizationList?.length) signals.push({ rule: "calldata-to-wallet", weight: 20, detail: "sends call data to a plain wallet, which does nothing: check the address" });
      }
    } else if (typedData) {
      await analyseTyped(r, typedData);
    }
    const score = combine(signals);
    const decision = score >= 60 ? ("block" as const) : score >= 25 ? ("review" as const) : ("allow" as const);
    return {
      chain,
      decision,
      risk: score,
      effects,
      signals: signals.map((x) => ({ ...x, severity: severity(x.weight) })),
      simulation,
      advice:
        decision === "block"
          ? "Do not sign. If a site or message pushed this, leave it, and revoke any approval you already gave the same spender."
          : decision === "review"
            ? "Read each effect and sign only if every one is what you meant to do."
            : "Nothing alarming found. Still confirm the amounts and addresses in the wallet before signing.",
      reading: signReading(tx ? "transaction" : "signature", decision, score, effects, signals, simulation),
    };
  },
};

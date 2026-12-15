import { erc20Abi, formatEther, type Address, type PublicClient } from "viem";
import { z } from "zod";
import type { SkillDef } from "../../types.ts";
import type { EvmChainId } from "../../chains.ts";
import { KNOWN_ADDRESSES, RPC_TIMEOUT_MS, addressSchema, clause, codeKind, combine, delegationTarget, knownName, knownToken, reading, severity, systemAddress, withTimeout, type Signal } from "./common.ts";

// "Is this the address I mean to pay?" Looks the address up on Elysium, HyperEVM and HyperCore, and, given the address
// the payer expected, catches address poisoning: a lookalike that shares the first and last characters.
// Thresholds and sources: docs/research/phylax-rules.md, section 2.

const input = z
  .object({
    address: addressSchema.describe("The address about to receive funds or be interacted with."),
    expected: addressSchema.optional().describe("Optional: the address you meant to use, from your own records. Used to catch lookalike (poisoned) addresses."),
  })
  .strict();

/** Poisoning needs at least this many matching leading and trailing hex characters, and this many in total. The CMU
 *  measurement of 270M attacks flags (3 leading, 4 trailing); (3, 3) added only 0.36% more. [R] [S27] A random address
 *  meets (3, 3, 7) with probability 16^-7, about 4 in a billion. */
export const POISON_MIN_END = 3;
export const POISON_MIN_TOTAL = 7;
/** At or above this many matched characters the lookalike was ground out on purpose (GPU vanity search). [J] */
export const VANITY_DIGITS = 10;

/** Address poisoning: same visible head and tail, different middle. */
export function lookalike(a: string, b: string): { head: number; tail: number; poisoned: boolean } {
  const x = a.toLowerCase().slice(2);
  const y = b.toLowerCase().slice(2);
  let head = 0;
  while (head < 40 && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < 40 - head && x[39 - tail] === y[39 - tail]) tail++;
  return { head, tail, poisoned: x !== y && head >= POISON_MIN_END && tail >= POISON_MIN_END && head + tail >= POISON_MIN_TOTAL };
}

interface ChainView {
  chain: EvmChainId;
  kind: "contract" | "delegated-wallet" | "wallet" | "unused" | "unreachable";
  /** EIP-7702 delegate, when the wallet runs contract code. */
  delegatesTo: string | null;
  nonce: number | null;
  balanceHype: string | null;
  /** Set when the contract answers the ERC-20 symbol() and decimals() calls. */
  token: { symbol: string; decimals: number } | null;
  explorer: string;
}

const CHAIN_NAME: Record<EvmChainId, string> = { elysium: "Elysium", hyperevm: "HyperEVM" };

function describeView(v: ChainView): string {
  const where = CHAIN_NAME[v.chain];
  switch (v.kind) {
    case "contract":
      return `a contract on ${where}`;
    case "delegated-wallet":
      return `a wallet running delegated code on ${where}`;
    case "wallet":
      return `a wallet on ${where} (${v.nonce ?? 0} transaction${v.nonce === 1 ? "" : "s"}, ${v.balanceHype ?? "?"} HYPE)`;
    case "unused":
      return `unused on ${where}`;
    default:
      return `not checked on ${where} (RPC unreachable)`;
  }
}

const ROLE_TEXT: Record<string, string> = { user: "a regular account", vault: "a vault", subAccount: "a sub-account", agent: "an API wallet", missing: "unused" };

/** What to do next, keyed by the strongest rule. */
function nextStep(rule: string | undefined, expected: string | undefined, role: { data?: Record<string, unknown> } | null): string | null {
  switch (rule) {
    case "token-contract":
      return "ask the payee for their own wallet address; to pay in this token, transfer it to that address, never to the token contract";
    case "address-poisoning":
    case "different-address":
      return `copy ${expected ?? "the address"} again from your own records, never from transaction history, and compare all 40 characters`;
    case "api-agent-wallet":
      return `ask the payee for their account address: this key only signs for ${String(role?.data?.user ?? "another account")}`;
    case "burn-address":
      return "pick a real destination: nothing sent here can be recovered";
    case "lookalike-known":
      return "take the contract address from the project's own documentation instead";
    case "delegated-wallet":
      return "confirm with the payee that they set up this delegation; a sweeper would pass anything received straight on";
    case "contract-on-one-chain":
      return "send only on the chain where the contract exists";
    default:
      return null;
  }
}

/** Asks a contract for its ERC-20 symbol and decimals. Null when it does not answer like a token. */
async function probeToken(client: PublicClient, address: Address): Promise<ChainView["token"]> {
  try {
    const [symbol, decimals] = await withTimeout(
      Promise.all([client.readContract({ address, abi: erc20Abi, functionName: "symbol" }), client.readContract({ address, abi: erc20Abi, functionName: "decimals" })]),
      RPC_TIMEOUT_MS,
    );
    if (decimals > 36) return null;
    return { symbol: symbol.replace(/[^\x20-\x7e]/g, "").slice(0, 16) || "unnamed", decimals };
  } catch {
    return null;
  }
}

export const recipientCheck: SkillDef<typeof input> = {
  id: "phylax/recipient-check",
  agent: "phylax",
  name: "Recipient check",
  summary: "Looks up a payee address on Elysium, HyperEVM and HyperCore before funds go to it, and catches lookalike addresses.",
  description:
    "Before an agent pays an address: on Elysium and HyperEVM it reports whether the address is a contract, a wallet (including EIP-7702 wallets that run delegated code, which it flags because most delegations seen so far are sweepers) or never used, with transaction count and HYPE balance; it flags a contract that exists on only one of the two chains, because funds sent to the same address on the other chain usually cannot be recovered. On HyperCore it reports the address's role: regular account, vault (with its lock-up), sub-account, or API (agent) wallet, which only signs for another account and should never receive funds. It recognises known contracts, burn addresses and HyperCore system addresses (HYPE's and every spot token's). A token contract, whether known or detected because it answers the ERC-20 symbol and decimals calls, is a stop: it is nobody's deposit address, and tokens sent to it are usually stuck. Given the address you expected, it compares the two: at least 3 matching characters at each end and 7 in total with a different middle is the mark of address poisoning (the threshold from a study of 270 million poisoning attempts). Answers ok, check or stop, with each reason, its severity and a plain reading.",
  priceUsd: "0.003",
  input,
  example: { address: "0x5555555555555555555555555555555555555555" },
  timeoutMs: 20_000,
  async run({ address, expected }, ctx) {
    const look = async (chain: EvmChainId): Promise<ChainView> => {
      const client = ctx.chains.evm(chain);
      const explorer = ctx.chains.explorerAddress(chain, address);
      try {
        const [code, nonce, balance] = await withTimeout(Promise.all([client.getCode({ address }), client.getTransactionCount({ address }), client.getBalance({ address })]), RPC_TIMEOUT_MS);
        const k = codeKind(code);
        const kind = k === "contract" ? "contract" : k === "delegated-eoa" ? "delegated-wallet" : nonce > 0 || balance > 0n ? "wallet" : "unused";
        const token = kind === "contract" ? await probeToken(client, address) : null;
        return { chain, kind, delegatesTo: delegationTarget(code), nonce, balanceHype: formatEther(balance), token, explorer };
      } catch {
        return { chain, kind: "unreachable", delegatesTo: null, nonce: null, balanceHype: null, token: null, explorer };
      }
    };
    const [elysium, hyperevm, role] = await Promise.all([
      look("elysium"),
      look("hyperevm"),
      withTimeout(ctx.chains.hlInfo<{ role?: string; data?: Record<string, unknown> }>({ type: "userRole", user: address }), RPC_TIMEOUT_MS).catch(() => null),
    ]);

    const signals: Signal[] = [];
    const known = knownName(address);
    const hyperCoreRole = typeof role?.role === "string" ? role.role : null;
    const lower = address.toLowerCase();

    if (hyperCoreRole === "agent")
      signals.push({ rule: "api-agent-wallet", weight: 60, detail: `on HyperCore this is an API (agent) wallet that signs for ${String(role?.data?.user ?? "another account")}: it is not an account, and funds sent to it are not that account's` });
    if (hyperCoreRole === "vault")
      signals.push({ rule: "hypercore-vault", weight: 20, detail: "on HyperCore this is a vault: a plain transfer does not buy vault shares, use the vault deposit instead (deposits lock for 1 day, 4 days for HLP)" });
    if (hyperCoreRole === "subAccount") signals.push({ rule: "hypercore-subaccount", weight: 5, detail: `on HyperCore this is a sub-account of ${String(role?.data?.master ?? "another account")}` });
    const sys = systemAddress(address);
    if (sys?.token === "HYPE")
      signals.push({ rule: "system-address", weight: 20, detail: "HyperCore's HYPE system address: HYPE sent here on HyperEVM is credited to the sender's own HyperCore account, not to a third party" });
    else if (sys)
      signals.push({ rule: "system-address", weight: 20, detail: `the HyperCore system address of spot token #${sys.token}: tokens sent here on HyperEVM go to the sender's own HyperCore balance (only if that token is linked, which Hyperliquid does not check), not to a third party` });
    if (/^0x0{40}$/.test(lower) || /^0x0{36}dead$/.test(lower) || /^0xdead0{36}$/.test(lower)) signals.push({ rule: "burn-address", weight: 90, detail: "a burn address: anything sent here is gone" });
    const views = [elysium, hyperevm];
    // A token contract is never anyone's deposit address: tokens sent to it are usually stuck for good.
    const tokenViews = views.filter((v) => v.token);
    if (knownToken(address) || tokenViews.length) {
      const what = known ? `the ${known} token contract itself` : `the ${tokenViews[0]!.token!.symbol} token contract on ${tokenViews.map((v) => CHAIN_NAME[v.chain]).join(" and ")}`;
      const wrap = known?.startsWith("WHYPE") ? ", and HYPE sent to it only wraps into WHYPE for the sender" : "";
      signals.push({ rule: "token-contract", weight: 70, detail: `this is ${what}, not a wallet: tokens sent to a token contract are usually stuck for good${wrap}` });
    }
    const contractOn = views.filter((v) => v.kind === "contract").map((v) => v.chain);
    const reachable = views.filter((v) => v.kind !== "unreachable");
    if (contractOn.length === 1 && reachable.length === 2 && !known) {
      const other = contractOn[0] === "elysium" ? "hyperevm" : "elysium";
      signals.push({ rule: "contract-on-one-chain", weight: 30, detail: `a contract on ${contractOn[0]} only: on ${other} nothing is deployed at this address, so funds sent there (for example to a multisig) are usually lost` });
    }
    if (reachable.length === 2 && views.every((v) => v.kind === "unused") && (hyperCoreRole === "missing" || hyperCoreRole === null))
      signals.push({ rule: "never-used", weight: 15, detail: "never used on Elysium, HyperEVM or HyperCore: fine for a fresh wallet, but check it was copied in full" });
    // EIP-7702: most delegations observed since Pectra point at sweeper contracts that pass on whatever the wallet receives. [S19]–[S21]
    const delegated = views.filter((v) => v.kind === "delegated-wallet");
    if (delegated.length)
      signals.push({ rule: "delegated-wallet", weight: 30, detail: `on ${delegated.map((v) => `${CHAIN_NAME[v.chain]} it runs code from ${v.delegatesTo}`).join(" and on ")} (EIP-7702): most delegations seen so far are sweepers that forward everything the wallet receives` });

    // Lookalike of a well-known contract (poisoned token or router addresses).
    if (!known) {
      for (const k of Object.keys(KNOWN_ADDRESSES)) {
        const l = lookalike(address, k);
        if (l.poisoned && l.head + l.tail >= 8) {
          signals.push({ rule: "lookalike-known", weight: 70, detail: `looks like ${KNOWN_ADDRESSES[k]!.name} (${k}) but is a different address` });
          break;
        }
      }
    }

    let comparison: { expected: Address; same: boolean; matchingHead: number; matchingTail: number; poisoned: boolean } | null = null;
    if (expected) {
      const l = lookalike(address, expected);
      comparison = { expected, same: lower === expected.toLowerCase(), matchingHead: l.head, matchingTail: l.tail, poisoned: l.poisoned };
      if (l.poisoned)
        signals.push({
          rule: "address-poisoning",
          weight: 95,
          detail: `matches the expected address ${expected} in the first ${l.head} and last ${l.tail} characters but differs in the middle: classic address poisoning${l.head + l.tail >= VANITY_DIGITS ? `, and ${l.head + l.tail} matching characters means it was generated on purpose` : ""}`,
        });
      else if (!comparison.same) signals.push({ rule: "different-address", weight: 60, detail: `not the address you expected (${expected})` });
    }

    const score = combine(signals);
    const verdict = score >= 60 ? ("stop" as const) : score >= 25 ? ("check" as const) : ("ok" as const);
    const top = [...signals].sort((a, b) => b.weight - a.weight);
    const roleText = hyperCoreRole ? (ROLE_TEXT[hyperCoreRole] ?? hyperCoreRole) : "not checked";
    const where = `${known ? `${known}, ` : ""}${views.map(describeView).join(", ")}; on HyperCore ${roleText}`;
    const reasons = top[0] ? `${top.length > 1 ? "Reasons" : "Reason"}: ${clause(top[0].detail)}${top[1] ? `; and ${clause(top[1].detail)}` : ""}` : null;
    const next = nextStep(top[0]?.rule, expected, role);
    const text =
      verdict === "stop"
        ? reading([`Stop (risk ${score}/100): do not send to ${address}`, reasons, next ?? "copy the address again from its original source, never from transaction history"])
        : verdict === "check"
          ? reading([`Check before sending to ${address} (risk ${score}/100): it is ${where}`, reasons, next ?? "confirm the address with the payee through a second channel, then send"])
          : reading([`OK (risk ${score}/100): ${address} is ${where}`, top[0] ? `Minor note: ${clause(top[0].detail)}` : "No warning signs", "compare the full address, not only its first and last characters, before sending"]);
    return {
      address,
      knownAs: known,
      verdict,
      risk: score,
      chains: views,
      hypercore: { role: hyperCoreRole, data: role?.data ?? null },
      comparison,
      signals: signals.map((x) => ({ ...x, severity: severity(x.weight) })),
      advice:
        verdict === "stop"
          ? "Do not send. Copy the address again from its original source, never from transaction history."
          : verdict === "check"
            ? "Read each reason and confirm the address with the payee through a second channel before sending."
            : "No warning signs. Still compare the full address, not only its first and last characters.",
      reading: text,
    };
  },
};

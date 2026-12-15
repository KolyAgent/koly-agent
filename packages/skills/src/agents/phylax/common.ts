import { getAddress, isAddress, type Address } from "viem";
import { z } from "zod";

export const chainSchema = z.enum(["elysium", "hyperevm"]).describe('Which EVM chain: "elysium" (chain 99901) or "hyperevm" (chain 999).');

export const addressSchema = z
  .string()
  .refine((s) => isAddress(s, { strict: false }), "must be a 0x address (40 hex characters)")
  .transform((s) => getAddress(s) as Address);

export interface Signal {
  /** Stable rule id, e.g. "unlimited-approval". */
  rule: string;
  /** 0-100: how strongly this signal alone points to the risk. */
  weight: number;
  detail: string;
}

/** Combines independent signals: 1 − Π(1 − w). Two medium signals outweigh one, and nothing exceeds 100. */
export function combine(signals: Signal[]): number {
  let keep = 1;
  for (const s of signals) keep *= 1 - Math.min(100, Math.max(0, s.weight)) / 100;
  return Math.round((1 - keep) * 100);
}

/** Contracts worth recognising by address. Verified against chain docs on 2026-12-14. */
export const KNOWN_ADDRESSES: Record<string, { name: string; chains: ("elysium" | "hyperevm")[]; token?: true }> = {
  "0xba876237b0f021a6c6d852d6c26e107997cc5e81": { name: "WHYPE (Elysium, bridged from HyperEVM)", chains: ["elysium"], token: true },
  "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65": { name: "USDC (Elysium, bridged from HyperEVM)", chains: ["elysium"], token: true },
  "0x5555555555555555555555555555555555555555": { name: "WHYPE (HyperEVM)", chains: ["hyperevm"], token: true },
  "0xb88339cb7199b77e23db6e890353e22632ba630f": { name: "USDC (HyperEVM)", chains: ["hyperevm"], token: true },
  "0x000000000022d473030f116ddee9f6b43ac78ba3": { name: "Permit2 (Uniswap, canonical)", chains: ["elysium", "hyperevm"] },
  "0x402085c248eea27d92e8b30b2c58ed07f9e20001": { name: "x402 Permit2 proxy (canonical)", chains: ["elysium", "hyperevm"] },
  "0xca11bde05977b3631167028862be2a173976ca11": { name: "Multicall3", chains: ["elysium", "hyperevm"] },
  "0x61ebbc3a29f1970af2ce862ba9c5364832e14d17": { name: "Elysium token bridge router", chains: ["elysium"] },
  "0x5d24f760dd7664b4214bdd4b04a3f62b9edd68c0": { name: "HyperEVM → Elysium bridge router", chains: ["hyperevm"] },
  "0x2222222222222222222222222222222222222222": { name: "HyperCore HYPE system address (sending HYPE here moves it to HyperCore)", chains: ["hyperevm"] },
};

export function knownName(address: string): string | null {
  return KNOWN_ADDRESSES[address.toLowerCase()]?.name ?? null;
}

/** True for the token contracts in KNOWN_ADDRESSES. */
export function knownToken(address: string): boolean {
  return KNOWN_ADDRESSES[address.toLowerCase()]?.token === true;
}

/** EIP-7702: an EOA that delegates to contract code carries the marker 0xef0100 followed by the delegate address. */
export function delegationTarget(code: string | undefined | null): string | null {
  if (!code || !/^0xef0100[0-9a-f]{40}$/i.test(code)) return null;
  return getAddress(`0x${code.slice(8)}`);
}

/** "contract" for real contract code, "delegated-eoa" for an EIP-7702 account, "eoa" for no code. */
export function codeKind(code: string | undefined | null): "contract" | "delegated-eoa" | "eoa" {
  if (!code || code === "0x") return "eoa";
  return delegationTarget(code) ? "delegated-eoa" : "contract";
}

/* ---------- Safe (Gnosis) ---------- */

/** Safe libraries that are meant to be delegatecalled. Canonical and EIP-155 deployments from safe-global/safe-deployments,
 *  all deployed on chains 999 and 99901 (checked 2026-12-15). Any other delegatecall target is how Bybit and 0xhabitat were
 *  drained (docs/research/phylax-rules.md [S22]–[S25]). */
export const SAFE_DELEGATECALL_TARGETS: Record<string, string> = {
  "0xa238cbeb142c10ef7ad8442c6d1f9e89e07e7761": "Safe MultiSend 1.3.0",
  "0x998739bfdaadde7c933b942a68053933098f9eda": "Safe MultiSend 1.3.0 (EIP-155)",
  "0x40a2accbd92bca938b02010e17a5b8929b49130d": "Safe MultiSendCallOnly 1.3.0",
  "0xa1dabef33b3b82c7814b6d82a79e50f4ac44102b": "Safe MultiSendCallOnly 1.3.0 (EIP-155)",
  "0x38869bf66a61cf6bdb996a6ae40d5853fd43b526": "Safe MultiSend 1.4.1",
  "0x9641d764fc13c8b624c04430c7356c1c7c8102e2": "Safe MultiSendCallOnly 1.4.1",
  "0xa65387f16b013cf2af4605ad8aa5ec25a2cba3a2": "Safe SignMessageLib 1.3.0",
  "0x98ffbbf51bb33a056b08ddf711f289936aaff717": "Safe SignMessageLib 1.3.0 (EIP-155)",
  "0xd53cd0ab83d845ac265be939c57f53ad838012c9": "Safe SignMessageLib 1.4.1",
};

/** EIP-1967 implementation slot, or the EIP-1167 minimal-proxy prefix, in runtime bytecode: the code can be swapped. */
export function isProxyCode(code: string | undefined | null): boolean {
  if (!code || code === "0x") return false;
  const c = code.toLowerCase();
  return c.includes("360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc") || c.startsWith("0x363d3d373d3d3d363d73");
}

/** HyperCore system addresses on HyperEVM: 0x2222…2222 for HYPE, 0x20 + zeros + big-endian token index for other tokens. */
export function systemAddress(address: string): { token: "HYPE" | number } | null {
  const a = address.toLowerCase();
  if (a === "0x2222222222222222222222222222222222222222") return { token: "HYPE" };
  if (/^0x20[0-9a-f]{38}$/.test(a)) {
    const rest = a.slice(4);
    const idx = rest.replace(/^0+/, "");
    if (idx.length <= 8) return { token: idx ? parseInt(idx, 16) : 0 };
  }
  return null;
}

/* ---------- readings ---------- */

/** 0x1234…abcd */
export const shortAddr = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** Turns a finding's detail into a clause that can sit inside a sentence: no inner sentence breaks, no final period. */
export function clause(s: string): string {
  return s.trim().replace(/\.\s+(?=\S)/g, "; ").replace(/[.;:]+$/, "");
}

/** Joins sentences into a reading: each starts with a capital and ends with exactly one period. */
export function reading(sentences: (string | null | undefined | false)[]): string {
  return sentences
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .slice(0, 3)
    .map((s) => {
      const t = s.trim().replace(/[.;:]+$/, "");
      return `${t.charAt(0).toUpperCase()}${t.slice(1)}.`;
    })
    .join(" ");
}

/** Severity band of a signal weight, matching the verdict cut-offs (60 stops on its own, 25 asks for a review). */
export const severity = (w: number): "high" | "medium" | "low" => (w >= 60 ? "high" : w >= 25 ? "medium" : "low");

/** Rejects after `ms`, so one slow RPC degrades to "unreachable" instead of timing out the whole skill. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** Per-lookup limit for one chain RPC call. */
export const RPC_TIMEOUT_MS = 8_000;

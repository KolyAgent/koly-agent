import { getAddress } from "viem";
import { z } from "zod";
import type { SkillDef } from "../../types.ts";
import { SkillError } from "../../types.ts";
import { addressSchema, clause, reading, shortAddr } from "./common.ts";
import { num, sig } from "./hl.ts";

// Who else can act for a Hyperliquid account. Reads the public info API: approved API (agent) wallets, the address's own
// role, sub-accounts, multi-sig signers and approved builder fees. Shapes checked live on 2026-12-14.
// Rule sources and thresholds: docs/research/phylax-rules.md, section 3.

const input = z
  .object({
    user: addressSchema.describe("The Hyperliquid account to audit. An API wallet or sub-account address also works: the audit then covers the account it belongs to."),
  })
  .strict();

const DAY = 86_400_000;
/** Agents valid for longer than this are flagged as long-lived: Hyperliquid's valid_until allows at most 180 days. [R] */
export const LONG_LIVED_DAYS = 180;
/** More approved agents than this is flagged. One account holds at most 1 unnamed + 3 named agents, so more than 5 means
 *  sub-account agents as well: many separate keys. [J] */
export const MANY_AGENTS = 5;
/** Hyperliquid allows at most 10 active builder fee approvals per user. [R] */
export const BUILDER_APPROVAL_CAP = 10;
/** Funds checked on at most this many agent addresses (two info calls each). */
const FUND_CHECKS = 15;
/** maxBuilderFee is in tenths of a basis point: 100 = 0.1%, Hyperliquid's cap on perps (spot allows up to 1%). */
const PERP_BUILDER_CAP = 100;

interface ExtraAgent {
  name?: string | null;
  address: string;
  validUntil?: number | null;
}
interface Role {
  role?: "user" | "agent" | "vault" | "subAccount" | "missing";
  data?: { user?: string; master?: string };
}
interface SubAccount {
  name?: string;
  subAccountUser: string;
  master?: string;
  clearinghouseState?: { marginSummary?: { accountValue?: string } };
  spotState?: { balances?: { coin: string; total: string }[] };
}
interface MultiSig {
  authorizedUsers?: string[];
  threshold?: number;
}

export interface Flag {
  rule: string;
  level: "info" | "warn";
  detail: string;
}

const short = shortAddr;

export const agentKeys: SkillDef<typeof input> = {
  id: "phylax/agent-keys",
  agent: "phylax",
  name: "Account access audit",
  summary: "Lists every key and party that can act for a Hyperliquid account, and flags the ones to revoke.",
  description:
    "Give it a Hyperliquid address. It reports what the address is (account, API wallet, sub-account, vault or unused), the API (agent) wallets approved to trade for the account with their names and expiry dates, its sub-accounts and their balances, multi-sig signers if the account was converted to a multi-sig, and the builders it has allowed to charge fees with the maximum fee each may take. Flags: the address you gave is itself an API wallet, agents with no expiry or valid for more than 180 days (Hyperliquid's own maximum), many agents, unnamed agents, agents that hold funds of their own, expired agents and accounts with no funds (Hyperliquid may prune those keys, after which old signatures could be replayed if the address is approved again), builder fee approvals above the 0.1% perp cap or at the limit of 10, and single-signer multi-sigs. Ends with a plain reading and steps to revoke. API wallets can trade for the account and its sub-accounts, so a leaked agent key can lose money through trades even though it cannot withdraw. Reads only public data; nothing is signed.",
  priceUsd: "0.005",
  input,
  example: { user: "0xecb63caa47c7c4e77f60f1ce858cf28dc2b82b00" },
  timeoutMs: 25_000,
  async run({ user }, ctx) {
    const hl = ctx.chains.hlInfo;
    const flags: Flag[] = [];
    const now = ctx.now();

    const role = await hl<Role>({ type: "userRole", user });
    if (!role || typeof role.role !== "string") throw new SkillError("upstream_unavailable", "Hyperliquid returned an unexpected userRole answer.");

    // Resolve the account whose access is being audited.
    let account = user as string;
    let note: string;
    switch (role.role) {
      case "agent":
        account = getAddress(String(role.data?.user));
        note = `${user} is an API wallet: it signs trades for ${account}. The audit below covers ${account}.`;
        flags.push({ rule: "queried-address-is-agent", level: "warn", detail: `${user} is an API wallet of ${account}, not an account: never send funds to it or use it as a deposit address` });
        break;
      case "subAccount":
        account = getAddress(String(role.data?.master));
        note = `${user} is a sub-account of ${account}. API wallets approved by the master can trade for every sub-account, so the audit covers ${account}.`;
        break;
      case "vault":
        note = `${user} is a vault: its leader trades it, and the leader's API wallets can too.`;
        break;
      case "missing":
        note = `${user} has never been used on Hyperliquid: nobody can act for it there.`;
        break;
      default:
        note = `${user} is a regular Hyperliquid account.`;
    }

    let vaultLeader: string | null = null;
    if (role.role === "vault") {
      const v = await hl<{ leader?: string }>({ type: "vaultDetails", vaultAddress: user }).catch(() => null);
      vaultLeader = v?.leader ? getAddress(v.leader) : null;
      if (vaultLeader) account = vaultLeader;
    }

    if (role.role === "missing") {
      return {
        user,
        role: "missing",
        account: null,
        note,
        verdict: "clean" as const,
        agents: [],
        subAccounts: [],
        multiSig: null,
        builders: [],
        flags,
        advice: "Nothing to revoke: the address has no Hyperliquid account.",
        reading: reading([`Clean: ${user} has never been used on Hyperliquid, so no API wallet, builder or signer can act for it there`, "Nothing to revoke"]),
      };
    }

    const [agentsRaw, subsRaw, multiSigRaw, buildersRaw, ownAgentsRaw, perpState, spotState] = await Promise.all([
      hl<ExtraAgent[]>({ type: "extraAgents", user: account }),
      hl<SubAccount[] | null>({ type: "subAccounts", user: account }),
      hl<MultiSig | null>({ type: "userToMultiSigSigners", user: account }).catch(() => null),
      hl<string[]>({ type: "approvedBuilders", user: account }).catch(() => null),
      // A sub-account can have agents of its own as well.
      role.role === "subAccount" ? hl<ExtraAgent[]>({ type: "extraAgents", user }).catch(() => []) : Promise.resolve([] as ExtraAgent[]),
      // The account's own funds: agents of an account with no funds can be pruned. [S46]
      hl<{ marginSummary?: { accountValue?: string } }>({ type: "clearinghouseState", user: account }).catch(() => null),
      hl<{ balances?: { coin: string; total: string }[] }>({ type: "spotClearinghouseState", user: account }).catch(() => null),
    ]);
    if (!Array.isArray(agentsRaw)) throw new SkillError("upstream_unavailable", "Hyperliquid returned an unexpected extraAgents answer.");

    const all = [...agentsRaw.map((a) => ({ ...a, approvedBy: account })), ...(Array.isArray(ownAgentsRaw) ? ownAgentsRaw : []).map((a) => ({ ...a, approvedBy: user as string }))];

    // Funds on agent addresses: an agent key usually lives on a server, so money there is exposed with it.
    const funds = await Promise.all(
      all.slice(0, FUND_CHECKS).map(async (a) => {
        const [perp, spot] = await Promise.all([
          hl<{ marginSummary?: { accountValue?: string } }>({ type: "clearinghouseState", user: a.address }).catch(() => null),
          hl<{ balances?: { coin: string; total: string }[] }>({ type: "spotClearinghouseState", user: a.address }).catch(() => null),
        ]);
        if (!perp && !spot) return null;
        const perpUsd = num(perp?.marginSummary?.accountValue) ?? 0;
        const spotHeld = (spot?.balances ?? []).filter((b) => Number(b.total) > 0).map((b) => `${sig(Number(b.total))} ${b.coin}`);
        return { perpAccountValueUsd: sig(perpUsd), spotBalances: spotHeld };
      }),
    );

    // Per-agent findings, grouped into one flag per rule so a long list stays readable.
    const groups: Record<"no-expiry" | "expired" | "long-lived" | "unnamed", string[]> = { "no-expiry": [], expired: [], "long-lived": [], unnamed: [] };
    const agents = all.map((a, i) => {
      const validUntil = typeof a.validUntil === "number" ? a.validUntil : null;
      const daysLeft = validUntil === null ? null : Math.round(((validUntil - now) / DAY) * 10) / 10;
      const f = i < FUND_CHECKS ? funds[i] : undefined;
      const holdsFunds = f ? f.perpAccountValueUsd > 0 || f.spotBalances.length > 0 : null;
      const name = typeof a.name === "string" && a.name.trim() ? a.name : null;
      const label = name ? `"${name}" (${short(a.address)})` : short(a.address);
      if (validUntil === null) groups["no-expiry"].push(label);
      else if (validUntil < now) groups.expired.push(`${label} on ${new Date(validUntil).toISOString().slice(0, 10)}`);
      else if (daysLeft! > LONG_LIVED_DAYS) groups["long-lived"].push(`${label} until ${new Date(validUntil).toISOString().slice(0, 10)}`);
      if (!name) groups.unnamed.push(label);
      if (holdsFunds) flags.push({ rule: "agent-holds-funds", level: "warn", detail: `agent ${label} holds funds of its own (${[f!.perpAccountValueUsd > 0 ? `$${f!.perpAccountValueUsd} perp account` : "", ...f!.spotBalances].filter(Boolean).join(", ")}): agent keys sit on servers and bots, keep money on the main account` });
      return {
        name,
        address: getAddress(a.address),
        approvedBy: getAddress(a.approvedBy),
        validUntil: validUntil === null ? null : new Date(validUntil).toISOString(),
        daysLeft,
        expired: validUntil !== null && validUntil < now,
        holdsFunds,
        funds: f ?? null,
      };
    });
    const list = (xs: string[]) => (xs.length > 6 ? `${xs.slice(0, 6).join(", ")} and ${xs.length - 6} more` : xs.join(", "));
    const n = (k: number) => (k === 1 ? "1 agent" : `${k} agents`);
    if (groups["no-expiry"].length) flags.push({ rule: "no-expiry", level: "warn", detail: `${n(groups["no-expiry"].length)} with no expiry date, valid until replaced: ${list(groups["no-expiry"])}` });
    if (groups["long-lived"].length) flags.push({ rule: "long-lived", level: "warn", detail: `${n(groups["long-lived"].length)} valid for more than ${LONG_LIVED_DAYS} days: ${list(groups["long-lived"])}` });
    if (groups.unnamed.length) flags.push({ rule: "unnamed", level: "info", detail: `${n(groups.unnamed.length)} without a name, so nothing records which app or bot holds the key (the unnamed slot is often a front-end one-click trading key): ${list(groups.unnamed)}` });
    if (groups.expired.length)
      flags.push({ rule: "expired", level: "info", detail: `${n(groups.expired.length)} already expired and can no longer sign: ${list(groups.expired)}; Hyperliquid may prune their nonce history, after which actions they signed could be replayed, so never approve these addresses again` });
    const live = agents.filter((a) => !a.expired);
    if (live.length > MANY_AGENTS) flags.push({ rule: "many-agents", level: "warn", detail: `${live.length} API wallets can trade for this account; each is a separate key that can be leaked` });
    const accountFunded = perpState || spotState ? (num(perpState?.marginSummary?.accountValue) ?? 0) > 0 || (spotState?.balances ?? []).some((b) => Number(b.total) > 0) : null;
    if (accountFunded === false && live.length)
      flags.push({ rule: "unfunded-account", level: "info", detail: `${account} holds no funds, so Hyperliquid may prune its ${live.length} API wallet${live.length === 1 ? "" : "s"}; after that, actions they signed before could be replayed if the same addresses are approved again` });
    if (all.length > FUND_CHECKS) flags.push({ rule: "funds-not-checked", level: "info", detail: `funds were checked on the first ${FUND_CHECKS} of ${all.length} agents only` });

    const subAccounts = (Array.isArray(subsRaw) ? subsRaw : []).map((s) => ({
      name: s.name ?? null,
      address: getAddress(s.subAccountUser),
      perpAccountValueUsd: sig(num(s.clearinghouseState?.marginSummary?.accountValue) ?? 0),
      spotBalances: (s.spotState?.balances ?? []).filter((b) => Number(b.total) > 0).length,
    }));
    if (subAccounts.length && live.length) flags.push({ rule: "agents-cover-subaccounts", level: "info", detail: `the ${live.length} API wallet${live.length === 1 ? "" : "s"} approved by the master can also trade for its ${subAccounts.length} sub-account${subAccounts.length === 1 ? "" : "s"}` });

    let multiSig: { signers: string[]; threshold: number | null } | null = null;
    if (multiSigRaw && Array.isArray(multiSigRaw.authorizedUsers)) {
      multiSig = { signers: multiSigRaw.authorizedUsers.map((a) => getAddress(a)), threshold: typeof multiSigRaw.threshold === "number" ? multiSigRaw.threshold : null };
      flags.push({ rule: "multi-sig", level: "info", detail: `the account is a multi-sig: ${multiSig.threshold ?? "?"} of ${multiSig.signers.length} signers must approve each HyperCore action (its HyperEVM side stays with the original key)` });
      if (multiSig.threshold === 1 && multiSig.signers.length > 1)
        flags.push({ rule: "multisig-single-signer", level: "info", detail: `with a threshold of 1, any one of the ${multiSig.signers.length} signers can act for the account alone` });
    }

    const builderList = Array.isArray(buildersRaw) ? buildersRaw : [];
    const builders = await Promise.all(
      builderList.slice(0, 20).map(async (b) => {
        const fee = await hl<number>({ type: "maxBuilderFee", user: account, builder: b }).catch(() => null);
        const tenthsBp = typeof fee === "number" ? fee : null;
        return { builder: getAddress(b), maxFeeTenthsBp: tenthsBp, maxFeePct: tenthsBp === null ? null : tenthsBp / 1000 };
      }),
    );
    for (const b of builders) {
      if (b.maxFeeTenthsBp !== null && b.maxFeeTenthsBp > PERP_BUILDER_CAP)
        flags.push({ rule: "high-builder-fee", level: "warn", detail: `builder ${short(b.builder)} may charge up to ${b.maxFeePct}% per trade (above the 0.1% perp cap, so it applies to spot)` });
    }
    if (builderList.length >= BUILDER_APPROVAL_CAP)
      flags.push({ rule: "builder-cap", level: "info", detail: `${builderList.length} builder approvals, Hyperliquid's limit of ${BUILDER_APPROVAL_CAP}: a new app cannot be approved until one is set to 0%` });
    if (builders.length) flags.push({ rule: "builder-approvals", level: "info", detail: `${builders.length} builder${builders.length === 1 ? "" : "s"} may add a fee to orders sent through their app, up to the maximum you approved` });

    const verdict = flags.some((f) => f.level === "warn") ? ("review" as const) : ("clean" as const);
    const steps: string[] = [];
    if (live.length) {
      steps.push(
        "To remove an API wallet, connect the main wallet at app.hyperliquid.xyz/API and remove it there. From code, the main wallet signs an ApproveAgent action with the same agent name: the new key replaces the old one (an unnamed approval replaces the unnamed one).",
        "Never approve an agent address you removed before: once Hyperliquid prunes its nonce history, actions it signed earlier could be replayed.",
      );
    }
    if (builders.length) steps.push("To withdraw a builder's fee allowance, the main wallet signs ApproveBuilderFee for that builder with a maximum fee of 0%.");
    if (role.role === "agent") steps.push(`Audit and revoke from the main account ${account}; the agent itself cannot remove its own approval.`);

    return {
      user,
      role: role.role,
      account,
      note,
      vaultLeader,
      verdict,
      agents,
      subAccounts,
      multiSig,
      builders,
      flags,
      advice:
        verdict === "clean"
          ? live.length || builders.length
            ? `Nothing alarming. ${live.length} API wallet${live.length === 1 ? "" : "s"} and ${builders.length} builder approval${builders.length === 1 ? "" : "s"}: keep only the ones you still use. ${steps.join(" ")}`
            : "No API wallets or builder approvals: only the main wallet can act for this account."
          : `Review the flags and revoke what you no longer use. ${steps.join(" ")}`,
      reading: keysReading({ verdict, account, live: live.length, builders: builders.length, subAccounts: subAccounts.length, multiSig, flags, isAgent: role.role === "agent" }),
    };
  },
};

/** What to do next, keyed by the first warning. */
const KEY_STEPS: Record<string, string> = {
  "queried-address-is-agent": "audit and revoke from the main account; the API wallet cannot remove its own approval",
  "agent-holds-funds": "move those funds back to the main account and keep agent keys empty",
  "no-expiry": "remove the keys you no longer use at app.hyperliquid.xyz/API, and re-approve the ones you keep with a valid_until of at most 180 days under a fresh address",
  "long-lived": "remove the keys you no longer use at app.hyperliquid.xyz/API",
  "many-agents": "remove the keys you no longer use at app.hyperliquid.xyz/API, one key per bot or app",
  "high-builder-fee": "sign ApproveBuilderFee with a 0% maximum for any builder you no longer use",
};

function keysReading(o: { verdict: "clean" | "review"; account: string; live: number; builders: number; subAccounts: number; multiSig: { signers: string[]; threshold: number | null } | null; flags: Flag[]; isAgent: boolean }): string {
  const plural = (k: number, w: string) => `${k} ${w}${k === 1 ? "" : "s"}`;
  const parts = [plural(o.live, "API wallet"), plural(o.builders, "builder approval")];
  if (o.multiSig) parts.push(`${o.multiSig.threshold ?? "?"}-of-${o.multiSig.signers.length} multi-sig signers`);
  const who = `${parts.join(", ")} can act for ${o.account}${o.subAccounts ? ` (with ${plural(o.subAccounts, "sub-account")})` : ""}`;
  const warns = o.flags.filter((f) => f.level === "warn");
  if (o.verdict === "review") {
    return reading([
      `Review: ${who}, and ${plural(warns.length, "flag")} need${warns.length === 1 ? "s" : ""} attention (${[...new Set(warns.map((f) => f.rule))].join(", ")})`,
      `${clause(warns[0]!.detail)}${warns[1] ? `; and ${clause(warns[1].detail)}` : ""}`,
      KEY_STEPS[warns[0]!.rule] ?? "revoke what you no longer use from the main wallet",
    ]);
  }
  if (!o.live && !o.builders && !o.multiSig) return reading([`Clean: only the main wallet can act for ${o.account}`, "No API wallets, builder approvals or multi-sig signers are set"]);
  const info = o.flags.find((f) => f.rule !== "builder-approvals" && f.rule !== "agents-cover-subaccounts") ?? o.flags[0];
  return reading([`Clean: ${who}, and none is flagged`, info ? `Note: ${clause(info.detail)}` : null, o.live ? "Remove any key you no longer use at app.hyperliquid.xyz/API" : "Set a builder to 0% with ApproveBuilderFee when you stop using its app"]);
}

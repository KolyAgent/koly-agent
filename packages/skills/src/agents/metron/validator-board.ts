import { z } from "zod";
import { SkillError, type SkillContext, type SkillDef } from "../../types.ts";
import { addressInput, fixed, iso, num, shortAddr } from "./shared.ts";

// HYPE staking on HyperCore. Shapes checked against the live info API on 2026-12-14:
// - validatorSummaries: validator, signer, name, description, nRecentBlocks, stake (integer, in 1e-8 HYPE: HYPE has
//   8 wei decimals), isJailed, unjailableAfter, isActive, commission ("0.04" = 4%), and stats as
//   [["day"|"week"|"month", { uptimeFraction, predictedApr, nSamples }]]. predictedApr is what a delegator earns: it
//   equals the zero-commission rate times (1 - commission).
// - delegatorSummary: delegated, undelegated, totalPendingWithdrawal (decimal HYPE strings), nPendingWithdrawals.
// - delegations: [{ validator, amount, lockedUntilTimestamp }].
// - delegatorRewards: [{ time, source, totalAmount }], newest first.

export const STAKE_DECIMALS = 8;
export const DEFAULT_MAX_COMMISSION_PCT = 10;
export const DEFAULT_MIN_UPTIME_PCT = 99;
/** Delegations smaller than this are listed but raise no flags. */
export const DUST_HYPE = 0.01;

// Staking rules from Hyperliquid's staking docs and validator-selection practice; sources in
// docs/research/metron-rules.md (section 4).
export const STAKING_RULES = {
  /** A validator holding at least this share of all stake is flagged: stake concentration is a network risk. */
  largeSharePct: 10,
  /** Consensus needs more than two thirds of stake; validators with more than a third together can halt it. */
  haltingSharePct: 33.33,
  /** A validator needs 10,000 HYPE of self-delegation to be active; below it, new delegations are disabled. */
  selfDelegationMinHype: 10_000,
  lockupDays: 1,
  unstakingQueueDays: 7,
  maxPendingWithdrawals: 5,
  /** Self-delegation is read for at most this many of the delegator's validators. */
  maxSelfDelegationReads: 5,
} as const;

/** Fewest validators, largest first, whose stake together exceeds the fraction of all stake (a third by default). */
export function nakamotoCoefficient(stakes: number[], fraction = 1 / 3): number | null {
  const total = stakes.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return null;
  const sorted = [...stakes].sort((a, b) => b - a);
  let acc = 0;
  for (let i = 0; i < sorted.length; i++) {
    acc += sorted[i]!;
    if (acc > fraction * total * (1 + 1e-12)) return i + 1;
  }
  return sorted.length;
}
const DAY = 86_400_000;

interface WindowStats {
  uptimeFraction: string;
  predictedApr: string;
  nSamples: number;
}

export interface ValidatorRaw {
  validator: string;
  signer: string;
  name: string;
  description: string;
  nRecentBlocks: number;
  stake: number;
  isJailed: boolean;
  unjailableAfter: number | null;
  isActive: boolean;
  commission: string;
  stats: [string, WindowStats][];
}

export interface Flag {
  level: "info" | "warning" | "danger";
  code: string;
  message: string;
}

const input = z
  .object({
    user: addressInput.optional().describe("Optional HyperCore address. Adds its staking balances, each delegation with the validator's flags, and recent rewards."),
    sortBy: z
      .enum(["stake", "apr", "commission"])
      .default("stake")
      .describe('Order of the validator list: "stake" (largest first), "apr" (highest predicted APR over the week first) or "commission" (lowest first). Active validators always come before inactive ones. Default "stake".'),
    maxCommissionPct: z.number().min(0).max(100).default(DEFAULT_MAX_COMMISSION_PCT).describe("Commission at or above this percent is flagged as high. Default 10."),
    minUptimePct: z.number().min(0).max(100).default(DEFAULT_MIN_UPTIME_PCT).describe("Active validators whose day or week uptime is below this percent are flagged. Default 99."),
  })
  .strict();

type Input = z.output<typeof input>;

const windowOf = (v: ValidatorRaw, w: string): WindowStats | null => (Array.isArray(v.stats) ? (v.stats.find((s) => Array.isArray(s) && s[0] === w)?.[1] ?? null) : null);
const ratioPct = (s: string | undefined, d = 2) => {
  const n = num(s);
  return n === null ? null : fixed(n * 100, d);
};

export function validatorFlags(v: ValidatorRaw, opts: { maxCommissionPct: number; minUptimePct: number }): Flag[] {
  const flags: Flag[] = [];
  const name = v.name || shortAddr(v.validator);
  if (v.isJailed) flags.push({ level: "danger", code: "jailed", message: `${name} is jailed; its predicted APR is ${ratioPct(windowOf(v, "week")?.predictedApr) ?? 0}%.` });
  else if (!v.isActive) flags.push({ level: "warning", code: "inactive", message: `${name} is not in the active validator set.` });
  const commission = (num(v.commission) ?? 0) * 100;
  if (commission >= opts.maxCommissionPct) flags.push({ level: "warning", code: "high_commission", message: `${name} takes ${fixed(commission, 2)}% commission.` });
  if (v.isActive && !v.isJailed) {
    const low = ["day", "week"]
      .map((w) => ({ w, up: num(windowOf(v, w)?.uptimeFraction) }))
      .filter((x): x is { w: string; up: number } => x.up !== null && x.up * 100 < opts.minUptimePct);
    if (low.length)
      flags.push({ level: "warning", code: "low_uptime", message: `${name} uptime is below ${opts.minUptimePct}%: ${low.map((x) => `${fixed(x.up * 100, 2)}% over the ${x.w}`).join(", ")}.` });
  }
  return flags;
}

const toHype = (rawStake: number) => rawStake / 10 ** STAKE_DECIMALS;

function validatorRow(v: ValidatorRaw, totalStake: number, opts: { maxCommissionPct: number; minUptimePct: number }) {
  const stats = (w: string) => {
    const s = windowOf(v, w);
    return { uptimePct: ratioPct(s?.uptimeFraction, 3), predictedAprPct: ratioPct(s?.predictedApr, 3) };
  };
  const stake = toHype(num(v.stake) ?? 0);
  return {
    name: v.name,
    validator: v.validator,
    signer: v.signer,
    stakeHype: fixed(stake, 2),
    stakeSharePct: totalStake > 0 ? fixed((stake / totalStake) * 100, 3) : null,
    commissionPct: ratioPct(v.commission, 3),
    active: v.isActive === true,
    jailed: v.isJailed === true,
    unjailableAfterMs: v.unjailableAfter ?? null,
    recentBlocks: num(v.nRecentBlocks),
    day: stats("day"),
    week: stats("week"),
    month: stats("month"),
    flags: [
      ...validatorFlags(v, opts),
      ...(totalStake > 0 && (stake / totalStake) * 100 >= STAKING_RULES.largeSharePct
        ? [{ level: "info" as const, code: "large_stake_share", message: `${v.name || shortAddr(v.validator)} holds ${fixed((stake / totalStake) * 100, 2)}% of all staked HYPE.` }]
        : []),
    ],
  };
}

type Row = ReturnType<typeof validatorRow>;

function sortRows(rows: Row[], by: Input["sortBy"]): Row[] {
  const key = (r: Row) => (by === "stake" ? -(r.stakeHype ?? 0) : by === "apr" ? -(r.week.predictedAprPct ?? -1) : (r.commissionPct ?? 101));
  return [...rows].sort((a, b) => Number(b.active && !b.jailed) - Number(a.active && !a.jailed) || key(a) - key(b) || (b.stakeHype ?? 0) - (a.stakeHype ?? 0));
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

interface DelegatorSummaryRaw {
  delegated: string;
  undelegated: string;
  totalPendingWithdrawal: string;
  nPendingWithdrawals: number;
}
interface DelegationRaw {
  validator: string;
  amount: string;
  lockedUntilTimestamp: number;
}
interface RewardRaw {
  time: number;
  source: string;
  totalAmount: string;
}

export function sumRewards(rewards: RewardRaw[], now: number) {
  const window = (days: number) => {
    const from = now - days * DAY;
    const bySource = new Map<string, number>();
    let total = 0;
    for (const r of rewards) {
      if (typeof r.time !== "number" || r.time < from || r.time > now) continue;
      const a = num(r.totalAmount) ?? 0;
      total += a;
      bySource.set(r.source, (bySource.get(r.source) ?? 0) + a);
    }
    return { totalHype: fixed(total, 8), bySource: Object.fromEntries([...bySource].map(([k, v]) => [k, fixed(v, 8)])) };
  };
  return { last7d: window(7), last30d: window(30), entries: rewards.length };
}

async function delegator(ctx: SkillContext, user: string, byAddr: Map<string, Row>) {
  const [summary, delegations, rewards] = await Promise.all([
    ctx.chains.hlInfo<DelegatorSummaryRaw>({ type: "delegatorSummary", user }),
    ctx.chains.hlInfo<DelegationRaw[]>({ type: "delegations", user }),
    ctx.chains.hlInfo<RewardRaw[]>({ type: "delegatorRewards", user }).catch(() => null),
  ]);
  if (!summary || typeof summary !== "object" || !Array.isArray(delegations)) throw new SkillError("upstream_unavailable", "Hyperliquid answered the delegator queries with an unexpected shape.");
  const now = ctx.now();
  const delegated = num(summary.delegated) ?? 0;
  const undelegated = num(summary.undelegated) ?? 0;
  const pending = num(summary.totalPendingWithdrawal) ?? 0;
  const flags: Flag[] = [];

  const positions = delegations
    .map((d) => {
      const amount = num(d.amount) ?? 0;
      const v = byAddr.get(d.validator.toLowerCase()) ?? null;
      const dust = amount < DUST_HYPE;
      if (!dust) {
        if (!v) flags.push({ level: "warning", code: "unknown_validator", message: `${fixed(amount, 4)} HYPE is delegated to ${d.validator}, which is not in Hyperliquid's validator list.` });
        else for (const f of v.flags) flags.push({ level: f.level, code: `delegated_to_${f.code}`, message: `${fixed(amount, 4)} HYPE is delegated here: ${f.message}` });
      }
      return {
        validator: d.validator,
        name: v?.name ?? null,
        amountHype: fixed(amount, 8),
        sharePct: delegated > 0 ? fixed((amount / delegated) * 100, 2) : null,
        lockedUntil: typeof d.lockedUntilTimestamp === "number" ? iso(d.lockedUntilTimestamp) : null,
        locked: typeof d.lockedUntilTimestamp === "number" && d.lockedUntilTimestamp > now,
        dust,
        commissionPct: v?.commissionPct ?? null,
        weekPredictedAprPct: v?.week.predictedAprPct ?? null,
        active: v?.active ?? null,
        jailed: v?.jailed ?? null,
        flagCodes: v ? v.flags.map((f) => f.code) : ["unknown_validator"],
        /** The validator's delegation to itself; read for the largest few delegations only, else null. */
        validatorSelfDelegationHype: null as number | null,
      };
    })
    .sort((a, b) => (b.amountHype ?? 0) - (a.amountHype ?? 0));

  // Self-delegation of the validators this address uses, read from each validator's own delegations.
  const toCheck = positions.filter((p) => !p.dust && p.name !== null).slice(0, STAKING_RULES.maxSelfDelegationReads);
  const selfRes = await Promise.allSettled(toCheck.map((p) => ctx.chains.hlInfo<DelegationRaw[]>({ type: "delegations", user: p.validator })));
  const selfStake = new Map<string, number>();
  selfRes.forEach((r, i) => {
    if (r.status !== "fulfilled" || !Array.isArray(r.value)) return;
    const v = toCheck[i]!.validator.toLowerCase();
    selfStake.set(v, r.value.filter((d) => d?.validator?.toLowerCase() === v).reduce((a, d) => a + (num(d.amount) ?? 0), 0));
  });
  for (const p of positions) {
    const own = selfStake.get(p.validator.toLowerCase());
    p.validatorSelfDelegationHype = own === undefined ? null : fixed(own, 2);
    if (own !== undefined && own < STAKING_RULES.selfDelegationMinHype)
      flags.push({
        level: "warning",
        code: "delegated_to_low_self_delegation",
        message: `${p.name ?? shortAddr(p.validator)} self-delegates ${fixed(own, 2)} HYPE, under the 10,000 HYPE requirement, so it cannot take new delegations.`,
      });
  }
  if ((num(summary.nPendingWithdrawals) ?? 0) >= STAKING_RULES.maxPendingWithdrawals)
    flags.push({ level: "info", code: "withdrawal_queue_full", message: `${summary.nPendingWithdrawals} withdrawals are pending, the most an address may have at once.` });

  if (undelegated >= DUST_HYPE) flags.push({ level: "info", code: "undelegated_balance", message: `${fixed(undelegated, 4)} HYPE sits in the staking account without being delegated to a validator.` });
  if (pending > 0) flags.push({ level: "info", code: "pending_withdrawal", message: `${fixed(pending, 4)} HYPE is on its way out of staking in ${summary.nPendingWithdrawals} pending withdrawal(s).` });

  // Weighted by amount, from the API's own per-validator predicted APR (week window); positions without one are left out.
  let w = 0;
  let wSum = 0;
  for (const p of positions) if (p.weekPredictedAprPct !== null && p.amountHype !== null) {
    w += p.amountHype * p.weekPredictedAprPct;
    wSum += p.amountHype;
  }

  return {
    address: user,
    status: delegated + undelegated + pending > 0 || positions.length > 0 ? ("staking" as const) : ("no_staking" as const),
    delegatedHype: fixed(delegated, 8),
    undelegatedHype: fixed(undelegated, 8),
    pendingWithdrawalHype: fixed(pending, 8),
    pendingWithdrawals: num(summary.nPendingWithdrawals) ?? 0,
    delegations: positions,
    weightedWeekPredictedAprPct: wSum > 0 ? fixed(w / wSum, 3) : null,
    lockedCount: positions.filter((p) => p.locked && !p.dust).length,
    rewards: Array.isArray(rewards) ? sumRewards(rewards, now) : null,
    flags,
  };
}

type Delegator = Awaited<ReturnType<typeof delegator>>;

export interface StakingReadingInput {
  counts: { validators: number; active: number; jailed: number };
  totalStakedHype: number | null;
  concentration: { nakamotoCoefficient: number | null; haltingSharePct: number; top3SharePct: number | null };
  rewards: { bestActiveWeekAprPct: number | null; grossWeekAprPct: number | null };
  medianActiveCommissionPct: number | null;
  delegator: Delegator | null;
}

const hype = (x: number | null) => (x === null ? "n/a" : `${x.toLocaleString("en-US", { maximumFractionDigits: 2 })} HYPE`);
const millions = (x: number | null) => (x === null ? "n/a" : `${fixed(x / 1e6, 2)}M HYPE`);

/** One to three sentences from fixed templates; every number is a field of the same answer. */
export function stakingReading(x: StakingReadingInput): string {
  const c = x.concentration;
  const parts = [
    `${x.counts.active} of ${x.counts.validators} validators are active and ${x.counts.jailed} jailed; ${millions(x.totalStakedHype)} is staked${
      c.nakamotoCoefficient === null
        ? ""
        : c.nakamotoCoefficient === 1
          ? ", and the largest validator alone holds more than a third of it, enough to halt consensus"
          : `, and the ${c.nakamotoCoefficient} largest validators together hold more than a third of it, enough to halt consensus`
    }.`,
  ];
  const d = x.delegator;
  if (d && d.status === "staking") {
    const live = d.delegations.filter((p) => !p.dust);
    const worst = d.flags.find((f) => f.level === "danger") ?? d.flags.find((f) => f.level === "warning");
    const apr = d.weightedWeekPredictedAprPct;
    parts.push(
      `${shortAddr(d.address)} has ${hype(d.delegatedHype)} delegated to ${live.length} validator(s)${apr === null ? "" : ` at a weighted predicted ${apr}% a year`}${x.rewards.bestActiveWeekAprPct === null || apr === null ? "" : `, against ${x.rewards.bestActiveWeekAprPct}% at the highest-paying active validator`}.`,
    );
    parts.push(worst ? `Its most serious flag: ${worst.message}` : "None of its validators is flagged as jailed, inactive, high-commission or low-uptime.");
  } else if (d) {
    parts.push(`${shortAddr(d.address)} has no HYPE in staking.`);
  } else if (x.rewards.bestActiveWeekAprPct !== null && x.rewards.grossWeekAprPct !== null) {
    parts.push(
      `Over the week the highest predicted delegator rate among active validators was ${x.rewards.bestActiveWeekAprPct}% a year; before commission the median active validator earned ${x.rewards.grossWeekAprPct}%, and the median active commission is ${x.medianActiveCommissionPct}%.`,
    );
  }
  return parts.slice(0, 3).join(" ");
}

async function run(inp: Input, ctx: SkillContext) {
  const raw = await ctx.chains.hlInfo<ValidatorRaw[]>({ type: "validatorSummaries" });
  if (!Array.isArray(raw)) throw new SkillError("upstream_unavailable", "Hyperliquid answered validatorSummaries with an unexpected shape.");
  const opts = { maxCommissionPct: inp.maxCommissionPct, minUptimePct: inp.minUptimePct };
  const totalStake = raw.reduce((s, v) => s + toHype(num(v.stake) ?? 0), 0);
  const rows = sortRows(raw.map((v) => validatorRow(v, totalStake, opts)), inp.sortBy).map((r, i) => ({ rank: i + 1, ...r }));
  const byAddr = new Map(rows.map((r) => [r.validator.toLowerCase(), r]));
  const active = rows.filter((r) => r.active && !r.jailed);
  const notes = [
    "predictedAprPct is Hyperliquid's own prediction for delegators and already reflects the commission; Metron does not compute APR.",
    "recentBlocks is the API's nRecentBlocks: blocks the validator proposed recently.",
    "Stake is in HYPE (the API's integer stake divided by 10^8).",
    "Hyperliquid's staking rules: a validator cannot raise its commission unless the new rate is at most 1%, so the rate you see is a ceiling above 1%; delegations are locked for 1 day; leaving staking takes a 7-day queue with at most 5 pending withdrawals; a jailed validator earns its delegators nothing; there is no automatic slashing. The protocol rate falls as total stake grows (inversely with its square root).",
    "concentration.nakamotoCoefficient is the fewest validators whose stake together exceeds a third of the total: consensus needs more than two thirds, so that group could halt it. rewards.grossWeekAprPct is the median active validator's predicted APR divided by one minus its commission.",
  ];

  const user = inp.user ? await delegator(ctx, inp.user, byAddr) : null;
  if (user?.rewards === null) notes.push("Staking rewards for the address could not be read.");

  const counts = {
    validators: rows.length,
    active: active.length,
    jailed: rows.filter((r) => r.jailed).length,
    inactiveNotJailed: rows.filter((r) => !r.active && !r.jailed).length,
    // Rows with a warning or danger flag; the info flag for a large stake share does not count.
    flagged: rows.filter((r) => r.flags.some((f) => f.level !== "info")).length,
  };
  const medianCommission = median(active.map((r) => r.commissionPct ?? 0));
  const shares = [...rows].map((r) => r.stakeSharePct ?? 0).sort((a, b) => b - a);
  const concentration = {
    nakamotoCoefficient: nakamotoCoefficient(rows.map((r) => r.stakeHype ?? 0)),
    haltingSharePct: STAKING_RULES.haltingSharePct,
    top1SharePct: shares.length ? fixed(shares[0]!, 2) : null,
    top3SharePct: shares.length ? fixed(shares.slice(0, 3).reduce((a, b) => a + b, 0), 2) : null,
    largeValidators: rows.filter((r) => (r.stakeSharePct ?? 0) >= STAKING_RULES.largeSharePct).length,
  };
  // The protocol's rate before commission, backed out of each active validator's predicted APR; the median smooths
  // validators whose uptime trimmed their figure.
  const gross = active
    .filter((r) => r.week.predictedAprPct !== null && r.commissionPct !== null && r.commissionPct < 100)
    .map((r) => r.week.predictedAprPct! / (1 - r.commissionPct! / 100));
  const best = active.map((r) => r.week.predictedAprPct ?? -1).reduce((a, b) => Math.max(a, b), -1);
  const rewardsView = { grossWeekAprPct: gross.length ? fixed(median(gross), 3) : null, bestActiveWeekAprPct: best >= 0 ? best : null };
  let summary = `${counts.validators} validators: ${counts.active} active, ${counts.jailed} jailed, ${counts.inactiveNotJailed} inactive; ${fixed(totalStake / 1e6, 2)}M HYPE staked; median active commission ${medianCommission}%.`;
  if (user) {
    const worst = user.flags.find((f) => f.level === "danger") ?? user.flags.find((f) => f.level === "warning");
    summary +=
      user.status === "no_staking"
        ? ` ${shortAddr(user.address)} has no HYPE in staking.`
        : ` ${shortAddr(user.address)}: ${user.delegatedHype} HYPE delegated to ${user.delegations.filter((d) => !d.dust).length} validator(s)${worst ? `; ${worst.code.replace(/_/g, " ")}` : "; no validator flags"}.`;
  }

  return {
    summary,
    totalStakedHype: fixed(totalStake, 2),
    counts,
    medianActiveCommissionPct: medianCommission,
    concentration,
    rewards: rewardsView,
    reading: stakingReading({ counts, totalStakedHype: fixed(totalStake, 2), concentration, rewards: rewardsView, medianActiveCommissionPct: medianCommission, delegator: user }),
    sortBy: inp.sortBy,
    thresholds: { ...opts, ...STAKING_RULES },
    validators: rows,
    delegator: user,
    asOf: iso(ctx.now()),
    basis: "rules" as const,
    notes,
  };
}

export const validatorBoard: SkillDef<typeof input> = {
  id: "metron/validator-board",
  agent: "metron",
  name: "Validator board",
  summary: "HYPE staking validators with stake, commission, uptime and predicted APR, flagged, with stake concentration; plus one address's delegations and a plain-English reading.",
  description:
    "Lists every HyperCore validator with its stake in HYPE and share of the total, commission, whether it is active or jailed, recent blocks, and Hyperliquid's own uptime and predicted delegator APR over the last day, week and month. Validators are flagged when jailed, outside the active set, charging high commission (10% by default) or below an uptime floor (99% by default), and noted when they hold 10% or more of all stake. The board adds stake concentration (the Nakamoto coefficient: fewest validators holding more than a third, enough to halt consensus, plus the top one and top three shares) and the week's protocol rate before commission next to the best rate an active validator paid delegators. Give an address and it adds that delegator's delegated, undelegated and pending-withdrawal HYPE, each delegation with its lock time, the flags of its validator and, for the largest five, the validator's self-delegation (flagged below the 10,000 HYPE Hyperliquid requires to accept new delegations), the rewards received over the last 7 and 30 days, and a note when the 5-withdrawal queue is full. A reading of one to three sentences states the picture with the answer's own numbers. APR figures are the API's predictions, not computed or promised by Metron; no language model is used.",
  priceUsd: "0.005",
  input,
  example: { user: "0x45d26f28196d226497130c4bac709d808fed4029", sortBy: "stake" },
  timeoutMs: 15_000,
  run,
};

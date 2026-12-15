import assert from "node:assert/strict";
import { test } from "node:test";
import { validatorBoard } from "../src/agents/metron/index.ts";
import { nakamotoCoefficient, STAKING_RULES, sumRewards, validatorFlags, type ValidatorRaw } from "../src/agents/metron/validator-board.ts";
import { runSkill } from "../src/runtime.ts";
import { ADVICE, assertNumbersTrace, deps, NOW, out, sentences, type Handler } from "./metron-fakes.ts";

// Shapes copied from Hyperliquid's live validatorSummaries / delegatorSummary / delegations / delegatorRewards
// answers (2026-12-14). Stake is an integer in 1e-8 HYPE.

const DAY = 86_400_000;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const stats = (up: [string, string, string], apr: string): ValidatorRaw["stats"] => [
  ["day", { uptimeFraction: up[0], predictedApr: apr, nSamples: 1440 }],
  ["week", { uptimeFraction: up[1], predictedApr: apr, nSamples: 10080 }],
  ["month", { uptimeFraction: up[2], predictedApr: apr, nSamples: 43200 }],
];
const val = (n: number, over: Partial<ValidatorRaw>): ValidatorRaw => ({
  validator: addr(n),
  signer: addr(n + 1000),
  name: `V${n}`,
  description: "",
  nRecentBlocks: 3,
  stake: 0,
  isJailed: false,
  unjailableAfter: null,
  isActive: true,
  commission: "0.03",
  stats: stats(["1.0", "1.0", "1.0"], "0.0218202028"),
  ...over,
});

const VALIDATORS: ValidatorRaw[] = [
  val(1, { name: "Solid", stake: 600_000_000_000_000, commission: "0.03" }), // 6,000,000 HYPE
  val(2, { name: "Greedy", stake: 200_000_000_000_000, commission: "0.15", stats: stats(["1.0", "1.0", "1.0"], "0.0191") }),
  val(3, { name: "Flaky", stake: 150_000_000_000_000, commission: "0.0", stats: stats(["0.97", "0.995", "0.999"], "0.0224950545") }),
  val(4, { name: "Jailbird", stake: 10_300_000_000, isJailed: true, isActive: false, unjailableAfter: 0, commission: "0.01", nRecentBlocks: 0, stats: stats(["0.0", "0.0", "0.0"], "0.0") }),
  val(5, { name: "Benched", stake: 49_989_700_000_000, isActive: false, nRecentBlocks: 0, stats: stats(["0.0", "0.0", "0.0"], "0.0") }),
];
const USER = "0x45d26f28196d226497130c4bac709d808fed4029";
const UNKNOWN = "0x00000000000000000000000000000000000000ff";

function handler(opts: { empty?: boolean; rewardsFail?: boolean } = {}): Handler {
  return (body) => {
    switch (body.type) {
      case "validatorSummaries":
        return VALIDATORS;
      case "delegatorSummary":
        return opts.empty
          ? { delegated: "0.0", undelegated: "0.0", totalPendingWithdrawal: "0.0", nPendingWithdrawals: 0 }
          : { delegated: "1500.00000816", undelegated: "25.5", totalPendingWithdrawal: "10.0", nPendingWithdrawals: 1 };
      case "delegations":
        // A validator address answers with its own self-delegation: Solid keeps 20,000 HYPE, Jailbird only 5,000.
        if (String(body.user).toLowerCase() === addr(1)) return [{ validator: addr(1), amount: "20000.0", lockedUntilTimestamp: NOW + 300 * DAY }];
        if (String(body.user).toLowerCase() === addr(4)) return [{ validator: addr(4), amount: "5000.0", lockedUntilTimestamp: NOW - DAY }, { validator: addr(1), amount: "7.0", lockedUntilTimestamp: NOW - DAY }];
        return opts.empty
          ? []
          : [
              { validator: addr(1), amount: "1000.0", lockedUntilTimestamp: NOW + DAY },
              { validator: addr(4), amount: "400.0", lockedUntilTimestamp: NOW - 30 * DAY },
              { validator: UNKNOWN, amount: "100.0", lockedUntilTimestamp: NOW - DAY },
              { validator: addr(2), amount: "0.00000816", lockedUntilTimestamp: NOW - 200 * DAY },
            ];
      case "delegatorRewards":
        if (opts.rewardsFail) throw new Error("boom");
        return opts.empty
          ? []
          : [
              { time: NOW - 1 * DAY, source: "delegation", totalAmount: "1.5" },
              { time: NOW - 2 * DAY, source: "delegation", totalAmount: "1.25" },
              { time: NOW - 3 * DAY, source: "commission", totalAmount: "0.5" },
              { time: NOW - 20 * DAY, source: "delegation", totalAmount: "2.0" },
              { time: NOW - 40 * DAY, source: "delegation", totalAmount: "9.0" },
            ];
      default:
        throw new Error(`unexpected info call ${JSON.stringify(body)}`);
    }
  };
}

const OPTS = { maxCommissionPct: 10, minUptimePct: 99 };

test("validatorFlags: jailed, inactive, high commission and low uptime", () => {
  const codes = (v: ValidatorRaw, o = OPTS) => validatorFlags(v, o).map((f) => `${f.code}:${f.level}`);
  assert.deepEqual(codes(VALIDATORS[0]!), []);
  assert.deepEqual(codes(VALIDATORS[1]!), ["high_commission:warning"]);
  assert.deepEqual(codes(VALIDATORS[2]!), ["low_uptime:warning"]);
  assert.match(validatorFlags(VALIDATORS[2]!, OPTS)[0]!.message, /97% over the day/);
  assert.doesNotMatch(validatorFlags(VALIDATORS[2]!, OPTS)[0]!.message, /week/, "99.5% over the week is above the floor");
  assert.deepEqual(codes(VALIDATORS[3]!), ["jailed:danger"], "a jailed validator is not also flagged for uptime");
  assert.deepEqual(codes(VALIDATORS[4]!), ["inactive:warning"]);
  // Thresholds are the caller's.
  assert.deepEqual(codes(VALIDATORS[0]!, { maxCommissionPct: 3, minUptimePct: 99 }), ["high_commission:warning"]);
  assert.deepEqual(codes(VALIDATORS[2]!, { maxCommissionPct: 10, minUptimePct: 90 }), []);
});

test("sumRewards: 7- and 30-day windows by source", () => {
  const r = sumRewards(handler()({ type: "delegatorRewards" }) as never, NOW);
  assert.deepEqual(r.last7d, { totalHype: 3.25, bySource: { delegation: 2.75, commission: 0.5 } });
  assert.deepEqual(r.last30d, { totalHype: 5.25, bySource: { delegation: 4.75, commission: 0.5 } });
  assert.equal(r.entries, 5);
});

test("validator-board: ranked list with stake in HYPE, shares, flags and the API's own APR", async () => {
  const { deps: d, calls } = deps(handler());
  const o = out(await runSkill(validatorBoard, {}, d));
  assert.equal(o.delegator, null);
  assert.ok(calls.every((c) => c.type === "validatorSummaries"), "no delegator calls without a user");
  assert.deepEqual(o.validators.map((v: any) => v.name), ["Solid", "Greedy", "Flaky", "Benched", "Jailbird"], "active by stake first, then the rest");
  const solid = o.validators[0];
  assert.equal(solid.rank, 1);
  assert.equal(solid.stakeHype, 6_000_000);
  assert.equal(o.totalStakedHype, 6_000_000 + 2_000_000 + 1_500_000 + 103 + 499_897);
  assert.equal(solid.stakeSharePct, 60);
  assert.equal(solid.commissionPct, 3);
  assert.deepEqual(solid.week, { uptimePct: 100, predictedAprPct: 2.182 });
  assert.equal(solid.recentBlocks, 3);
  const jail = o.validators.find((v: any) => v.name === "Jailbird");
  assert.deepEqual([jail.jailed, jail.active, jail.unjailableAfterMs, jail.stakeHype], [true, false, 0, 103]);
  assert.deepEqual(o.counts, { validators: 5, active: 3, jailed: 1, inactiveNotJailed: 1, flagged: 4 });
  assert.equal(o.medianActiveCommissionPct, 3);
  assert.equal(o.summary, "5 validators: 3 active, 1 jailed, 1 inactive; 10.00M HYPE staked; median active commission 3%.".replace("10.00M", `${Math.round(o.totalStakedHype / 1e4) / 100}M`));
  assert.ok(o.notes.some((n: string) => n.includes("does not compute APR")));

  const byApr = out(await runSkill(validatorBoard, { sortBy: "apr" }, d));
  assert.deepEqual(byApr.validators.map((v: any) => v.name), ["Flaky", "Solid", "Greedy", "Benched", "Jailbird"]);
  const byCommission = out(await runSkill(validatorBoard, { sortBy: "commission" }, d));
  assert.deepEqual(byCommission.validators.slice(0, 3).map((v: any) => v.name), ["Flaky", "Solid", "Greedy"]);
});

test("validator-board: a delegator's positions carry their validators' flags", async () => {
  const { deps: d, calls } = deps(handler());
  const o = out(await runSkill(validatorBoard, { user: USER }, d));
  const u = o.delegator;
  assert.equal(u.address, "0x45d26f28196d226497130c4bAc709d808fEd4029");
  const own = calls.filter((c) => c.user === u.address).map((c) => c.type).sort();
  assert.deepEqual(own, ["delegations", "delegatorRewards", "delegatorSummary"]);
  // Self-delegation is read for the named, non-dust validators only: Solid and Jailbird.
  assert.deepEqual(calls.filter((c) => c.user && c.user !== u.address).map((c) => String(c.user).toLowerCase()).sort(), [addr(1), addr(4)]);
  assert.equal(u.status, "staking");
  assert.deepEqual([u.delegatedHype, u.undelegatedHype, u.pendingWithdrawalHype, u.pendingWithdrawals], [1500.00000816, 25.5, 10, 1]);
  assert.deepEqual(
    u.delegations.map((p: any) => [p.name, p.amountHype, p.locked, p.dust, p.flagCodes]),
    [
      ["Solid", 1000, true, false, ["large_stake_share"]],
      ["Jailbird", 400, false, false, ["jailed"]],
      [null, 100, false, false, ["unknown_validator"]],
      ["Greedy", 0.00000816, false, true, ["high_commission", "large_stake_share"]],
    ],
  );
  assert.equal(u.delegations[0].sharePct, 66.67);
  assert.equal(u.delegations[0].lockedUntil, new Date(NOW + DAY).toISOString());
  // Weighted over positions with an APR: (1000 x 2.182 + 400 x 0 + 0.00000816 x 1.91) / 1400.00000816.
  assert.equal(u.weightedWeekPredictedAprPct, Number(((1000 * 2.182 + 0.00000816 * 1.91) / 1400.00000816).toFixed(3)));
  const codes = u.flags.map((f: any) => `${f.code}:${f.level}`);
  assert.deepEqual(
    codes,
    ["delegated_to_large_stake_share:info", "delegated_to_jailed:danger", "unknown_validator:warning", "delegated_to_low_self_delegation:warning", "undelegated_balance:info", "pending_withdrawal:info"],
    "dust raises no flag",
  );
  assert.deepEqual(u.delegations.map((p: any) => p.validatorSelfDelegationHype), [20000, 5000, null, null]);
  assert.match(u.flags[3].message, /^Jailbird self-delegates 5000 HYPE, under the 10,000 HYPE requirement/);
  assert.match(u.flags[1].message, /^400 HYPE is delegated here: Jailbird is jailed/);
  assert.deepEqual(u.rewards.last7d.totalHype, 3.25);
  assert.match(o.summary, / 0x45d2…4029: 1500\.00000816 HYPE delegated to 3 validator\(s\); delegated to jailed\.$/);
});

test("validator-board: no staking, unreadable rewards, and bad input", async () => {
  const none = out(await runSkill(validatorBoard, { user: USER }, deps(handler({ empty: true })).deps));
  assert.equal(none.delegator.status, "no_staking");
  assert.deepEqual(none.delegator.flags, []);
  assert.match(none.summary, /has no HYPE in staking\.$/);

  const noRewards = out(await runSkill(validatorBoard, { user: USER }, deps(handler({ rewardsFail: true })).deps));
  assert.equal(noRewards.delegator.rewards, null);
  assert.ok(noRewards.notes.some((n: string) => n.includes("rewards")));

  const { deps: d, calls } = deps(handler());
  for (const bad of [{ user: "0x123" }, { sortBy: "uptime" }, { maxCommissionPct: 101 }, { minUptimePct: -1 }, { limit: 5 }]) {
    const r = await runSkill(validatorBoard, bad, d);
    assert.equal(r.ok, false, JSON.stringify(bad));
    if (!r.ok) assert.equal(r.error.code, "invalid_input");
  }
  assert.equal(calls.length, 0);

  const broken = await runSkill(validatorBoard, {}, deps(() => ({ not: "a list" })).deps);
  assert.equal(broken.ok, false);
  if (!broken.ok) assert.equal(broken.error.code, "upstream_unavailable");
});

test("nakamotoCoefficient: fewest validators above a third of stake", () => {
  assert.equal(nakamotoCoefficient([40, 30, 20, 10]), 1);
  assert.equal(nakamotoCoefficient([12, 12, 12, 10, 10, 10, 10, 8, 8, 8]), 3);
  assert.equal(nakamotoCoefficient([1, 1, 1]), 2, "exactly a third is not more than a third");
  assert.equal(nakamotoCoefficient([]), null);
  assert.equal(nakamotoCoefficient([50, 50], 2 / 3), 2);
});

test("validator-board: concentration, rewards, large-share notes and a traced reading", async () => {
  const o = out(await runSkill(validatorBoard, {}, deps(handler()).deps));
  // Stakes 6M, 2M, 1.5M, 0.5M, 103 of 10M: Solid alone holds 60%.
  assert.deepEqual(o.concentration, { nakamotoCoefficient: 1, haltingSharePct: 33.33, top1SharePct: 60, top3SharePct: 95, largeValidators: 3 });
  assert.ok(o.validators[0].flags.some((f: any) => f.code === "large_stake_share" && f.level === "info"));
  assert.equal(o.counts.flagged, 4, "info flags do not count as flagged");
  // Gross rates from the rounded predicted APRs: Solid 2.182 / 0.97 = 2.2495, Greedy 1.91 / 0.85 = 2.247, Flaky 2.25 / 1.
  assert.equal(o.rewards.grossWeekAprPct, 2.249);
  assert.equal(o.rewards.bestActiveWeekAprPct, 2.25);
  assert.deepEqual(o.thresholds, { maxCommissionPct: 10, minUptimePct: 99, ...STAKING_RULES });
  assert.equal(
    o.reading,
    "3 of 5 validators are active and 1 jailed; 10M HYPE is staked, and the largest validator alone holds more than a third of it, enough to halt consensus. Over the week the highest predicted delegator rate among active validators was 2.25% a year; before commission the median active validator earned 2.249%, and the median active commission is 3%.",
  );
  for (const x of [o]) {
    assertNumbersTrace(x.reading, x);
    assert.doesNotMatch(x.reading, ADVICE);
  }

  const u = out(await runSkill(validatorBoard, { user: USER }, deps(handler()).deps));
  const s = sentences(u.reading);
  assert.equal(s.length, 3);
  assert.equal(s[1], "0x45d2…4029 has 1,500 HYPE delegated to 3 validator(s) at a weighted predicted 1.559% a year, against 2.25% at the highest-paying active validator.");
  assert.equal(s[2], "Its most serious flag: 400 HYPE is delegated here: Jailbird is jailed; its predicted APR is 0%.");
  assertNumbersTrace(u.reading, u);
  assert.equal(u.delegator.lockedCount, 1);

  const none = out(await runSkill(validatorBoard, { user: USER }, deps(handler({ empty: true })).deps));
  assert.match(none.reading, /0x45d2…4029 has no HYPE in staking\.$/);
  assertNumbersTrace(none.reading, none);
});

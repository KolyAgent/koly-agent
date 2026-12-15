import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { getAddress, isAddress, verifyTypedData, type Address, type Hex } from "viem";
import { formatDecimal } from "@kolyagent/pay";
import { proposalState, type Proposal } from "../lib/proposals.ts";
import { GOVERNANCE, VOTE_TYPES } from "../lib/token.ts";

// $KOLY votes. A holder signs { proposal, choice, voter, issuedAt } with their wallet (EIP-712, no gas, nothing
// on-chain). One whole $KOLY is one vote. A vote can be changed while the proposal is open; the latest one counts.
//
// Weight: a vote counts the smaller of the balance when it was cast and the balance when it is counted. Moving
// tokens to a second wallet to vote again therefore takes the weight away from the first vote. While a proposal is
// open the tally uses live balances; the first count after it closes is written down and never changes.

export interface VoteLine {
  kind: "vote";
  proposal: string;
  voter: Address;
  choice: string;
  /** Base units held when the vote was cast. */
  weight: string;
  issuedAt: number;
  signature: Hex;
  at: number;
}

interface FinalLine {
  kind: "final";
  proposal: string;
  /** Base units per voter, after the closing balance check. */
  weights: Record<string, string>;
  at: number;
}

type Line = VoteLine | FinalLine;

export interface Tally {
  proposal: string;
  state: ReturnType<typeof proposalState>;
  final: boolean;
  voters: number;
  /** Whole $KOLY per option id. */
  options: Record<string, string>;
  /** Whole $KOLY in total. */
  total: string;
}

export interface VoteRequest {
  proposal: string;
  choice: string;
  voter: string;
  issuedAt: number;
  signature: string;
}

export type VoteError = "invalid_vote" | "not_open" | "bad_signature" | "stale_signature" | "no_balance";

export class GovernanceStore {
  private readonly file: string | null;
  private readonly votes = new Map<string, Map<string, VoteLine>>();
  private readonly finals = new Map<string, FinalLine>();
  private readonly finalizing = new Map<string, Promise<FinalLine>>();

  constructor(file: string | null) {
    this.file = file;
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) return;
    for (const l of readFileSync(file, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try {
        this.apply(JSON.parse(l) as Line);
      } catch {
        /* torn last line */
      }
    }
  }

  private apply(line: Line): void {
    if (line.kind === "final") {
      if (!this.finals.has(line.proposal)) this.finals.set(line.proposal, line);
      return;
    }
    let byVoter = this.votes.get(line.proposal);
    if (!byVoter) this.votes.set(line.proposal, (byVoter = new Map()));
    const prior = byVoter.get(line.voter.toLowerCase());
    if (!prior || prior.issuedAt <= line.issuedAt) byVoter.set(line.voter.toLowerCase(), line);
  }

  private write(line: Line): void {
    this.apply(line);
    if (this.file) appendFileSync(this.file, `${JSON.stringify(line)}\n`);
  }

  votesFor(proposal: string): VoteLine[] {
    return [...(this.votes.get(proposal)?.values() ?? [])];
  }

  voteOf(proposal: string, voter: string): VoteLine | null {
    return this.votes.get(proposal)?.get(voter.toLowerCase()) ?? null;
  }

  /** Checks and records a signed vote. `balanceOf` reads the voter's $KOLY now. */
  async cast(p: Proposal, v: VoteRequest, balanceOf: (a: Address) => Promise<bigint>, nowMs: number): Promise<{ ok: true; vote: VoteLine } | { ok: false; error: VoteError; message: string }> {
    if (!isAddress(v.voter, { strict: false }) || typeof v.signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(v.signature) || !Number.isInteger(v.issuedAt)) {
      return { ok: false, error: "invalid_vote", message: "A vote needs voter, choice, issuedAt and a 65-byte signature." };
    }
    if (!p.options.some((o) => o.id === v.choice)) return { ok: false, error: "invalid_vote", message: "That choice is not an option of this proposal." };
    if (proposalState(p, nowMs) !== "open") return { ok: false, error: "not_open", message: "This proposal is not open for votes." };
    const nowS = Math.floor(nowMs / 1000);
    if (v.issuedAt > nowS + 60 || v.issuedAt < nowS - GOVERNANCE.signatureTtlSeconds) return { ok: false, error: "stale_signature", message: "Sign the vote again: the signature is too old." };
    const voter = getAddress(v.voter);
    const prior = this.voteOf(p.id, voter);
    if (prior && prior.issuedAt >= v.issuedAt) return { ok: false, error: "stale_signature", message: "A newer vote from this address is already recorded." };
    let valid: boolean;
    try {
      valid = await verifyTypedData({
        address: voter,
        domain: GOVERNANCE.domain,
        types: VOTE_TYPES,
        primaryType: "Vote",
        message: { proposal: p.id, choice: v.choice, voter, issuedAt: BigInt(v.issuedAt) },
        signature: v.signature as Hex,
      });
    } catch {
      valid = false;
    }
    if (!valid) return { ok: false, error: "bad_signature", message: "The signature does not match this vote and address." };
    const weight = await balanceOf(voter);
    if (weight <= 0n) return { ok: false, error: "no_balance", message: "This address holds no $KOLY, so it has no vote." };
    const vote: VoteLine = { kind: "vote", proposal: p.id, voter, choice: v.choice, weight: weight.toString(), issuedAt: v.issuedAt, signature: v.signature as Hex, at: nowMs };
    this.write(vote);
    return { ok: true, vote };
  }

  /** The current count. After closing, the first count fixes each voter's weight for good. */
  async tally(p: Proposal, balanceOf: (a: Address) => Promise<bigint>, decimals: number, nowMs: number): Promise<Tally> {
    const state = proposalState(p, nowMs);
    const votes = this.votesFor(p.id);
    let weights: Record<string, bigint>;
    let final = false;
    const f = state === "closed" ? (this.finals.get(p.id) ?? (await this.finalize(p.id, votes, balanceOf, nowMs).catch(() => null))) : null;
    if (f) {
      final = true;
      weights = Object.fromEntries(Object.entries(f.weights).map(([k, w]) => [k, BigInt(w)]));
    } else {
      // Open, or closed while a balance could not be read: a provisional count, retried on the next read.
      weights = await counted(votes, balanceOf, false);
    }
    const options: Record<string, bigint> = Object.fromEntries(p.options.map((o) => [o.id, 0n]));
    let total = 0n;
    let voters = 0;
    for (const v of votes) {
      const w = weights[v.voter.toLowerCase()] ?? 0n;
      if (w <= 0n || !(v.choice in options)) continue;
      options[v.choice]! += w;
      total += w;
      voters++;
    }
    const whole = (x: bigint) => formatDecimal(x, decimals);
    return { proposal: p.id, state, final, voters, options: Object.fromEntries(Object.entries(options).map(([k, x]) => [k, whole(x)])), total: whole(total) };
  }

  private finalize(proposal: string, votes: VoteLine[], balanceOf: (a: Address) => Promise<bigint>, nowMs: number): Promise<FinalLine> {
    let job = this.finalizing.get(proposal);
    if (!job) {
      job = (async () => {
        const weights = await counted(votes, balanceOf, true);
        const line: FinalLine = { kind: "final", proposal, weights: Object.fromEntries(Object.entries(weights).map(([k, w]) => [k, w.toString()])), at: nowMs };
        if (!this.finals.has(proposal)) this.write(line);
        return this.finals.get(proposal)!;
      })().finally(() => this.finalizing.delete(proposal));
      this.finalizing.set(proposal, job);
    }
    return job;
  }
}

/**
 * Each voter's weight: the smaller of the balance at the vote and the balance now. An unreadable balance counts 0,
 * or, when `strict`, fails the whole count so that a final tally is never written from a failed read.
 */
async function counted(votes: VoteLine[], balanceOf: (a: Address) => Promise<bigint>, strict: boolean): Promise<Record<string, bigint>> {
  const out: Record<string, bigint> = {};
  await Promise.all(
    votes.map(async (v) => {
      const now = strict ? await balanceOf(v.voter) : await balanceOf(v.voter).catch(() => 0n);
      const cast = BigInt(v.weight);
      out[v.voter.toLowerCase()] = now < cast ? now : cast;
    }),
  );
  return out;
}

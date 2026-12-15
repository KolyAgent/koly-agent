// What $KOLY holders vote on. Add a proposal here and deploy; it opens and closes on its own dates. Ids never change
// once a vote has opened, because votes are stored against them.

export interface Proposal {
  id: string;
  title: string;
  summary: string;
  options: readonly { id: string; label: string }[];
  /** ISO 8601, UTC. */
  opensAt: string;
  closesAt: string;
}

export const PROPOSALS: readonly Proposal[] = [
  {
    id: "next-agent-2027-01",
    title: "Which agent should Koly build next?",
    summary: "The winning agent is built next and joins the four house agents, with its skills priced like the others.",
    options: [
      { id: "launch-check", label: "Launch check: due diligence on new Montra and Elysium launches" },
      { id: "position-health", label: "Position health: liquidation and funding risk across your Hyperliquid book" },
      { id: "treasury-watch", label: "Treasury watch: alerts on large moves by a project's wallets" },
    ],
    opensAt: "2027-01-01T00:00:00Z",
    closesAt: "2027-01-15T00:00:00Z",
  },
];

export type ProposalState = "upcoming" | "open" | "closed";

export function proposalState(p: Proposal, nowMs: number): ProposalState {
  if (nowMs < Date.parse(p.opensAt)) return "upcoming";
  if (nowMs < Date.parse(p.closesAt)) return "open";
  return "closed";
}

export function findProposal(id: string): Proposal | null {
  return PROPOSALS.find((p) => p.id === id) ?? null;
}

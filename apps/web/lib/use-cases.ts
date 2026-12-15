import { findSkill, type SkillView } from "./catalog.ts";

// Jobs people run Koly skills for. Each names the skills it chains and, where the job repeats, how often a
// typical setup runs it, so the page can show a real cost from the live catalog prices.

export interface UseCase {
  id: string;
  title: string;
  who: string;
  problem: string;
  how: string;
  skills: string[];
  /** Runs per day for a repeating job; null for a one-off check. */
  perDay: { runs: number; label: string } | null;
}

export const USE_CASES: UseCase[] = [
  {
    id: "before-paying",
    title: "Before an agent pays anyone",
    who: "Payment agents, treasury bots, wallets",
    problem: "A poisoned lookalike address or an unlimited token approval drains funds in one signature, and neither can be undone.",
    how: "Check the payee on all three chains, then read what the transaction would really allow before signing it.",
    skills: ["phylax/recipient-check", "phylax/sign-guard"],
    perDay: null,
  },
  {
    id: "before-ordering",
    title: "Before a bot places an order",
    who: "Trading bots on Hyperliquid",
    problem: "Orders get rejected for tick size, minimum value or margin, or fill far from the price the bot expected in a thin book.",
    how: "Validate the order against the exchange rules and the account, and price a market order against the live book.",
    skills: ["phylax/order-check", "metron/book-depth"],
    perDay: { runs: 100, label: "100 orders a day" },
  },
  {
    id: "keep-positions",
    title: "Keeping open positions alive",
    who: "Risk monitors, vault managers, anyone running leverage",
    problem: "A position drifts toward liquidation overnight, and the first sign is the liquidation itself.",
    how: "Rank every open perp by distance to its liquidation price, measured in the coin's own daily moves.",
    skills: ["metron/liq-distance"],
    perDay: { runs: 96, label: "every 15 minutes" },
  },
  {
    id: "lock-account",
    title: "Locking down a trading account",
    who: "Teams that hand API keys to bots",
    problem: "Old agent wallets and sub-account links keep the power to trade long after anyone remembers them.",
    how: "List every key and party that can act for the account and flag the ones to revoke.",
    skills: ["phylax/agent-keys"],
    perDay: { runs: 1, label: "once a day" },
  },
  {
    id: "carry",
    title: "Finding funding and carry trades",
    who: "Basis traders, delta-neutral vaults",
    problem: "Funding looks rich until fees eat it, or the rate flips before the trade pays back.",
    how: "Rank perps by funding against the 10.95% baseline, with who pays and how many hours of funding cover the fees.",
    skills: ["metron/funding-board"],
    perDay: { runs: 24, label: "every hour" },
  },
  {
    id: "mood",
    title: "Reading the market's mood",
    who: "Research agents, newsletter bots, discretionary traders",
    problem: "Headlines and social posts say one thing while the order book is positioned the other way.",
    how: "Find the perps that are moving or crowded, brief one coin from news and posts, and compare the crowd with the book.",
    skills: ["pheme/narrative-radar", "pheme/coin-brief", "pheme/crowd-vs-book"],
    perDay: { runs: 4, label: "four times a day" },
  },
  {
    id: "copy-check",
    title: "Sizing up a trader before copying",
    who: "Copy-trading agents, vault depositors",
    problem: "A leaderboard number hides how a trader actually takes risk.",
    how: "Profile how the address trades, with its style, PnL after fees and what it holds right now.",
    skills: ["metron/trader-style", "metron/account-book"],
    perDay: null,
  },
  {
    id: "staking",
    title: "Choosing where to stake HYPE",
    who: "Stakers and the agents that manage their delegations",
    problem: "A validator with low uptime or high commission quietly costs yield, and a few large ones concentrate the stake.",
    how: "Compare every validator's stake, commission, uptime and APR, with flags, and read one address's delegations.",
    skills: ["metron/validator-board"],
    perDay: { runs: 1, label: "once a day" },
  },
  {
    id: "bitcoin",
    title: "Verifying Bitcoin collectibles",
    who: "Ordinals and runes buyers, marketplaces, indexers",
    problem: "Listings claim content, provenance or mint terms that the chain does not back up.",
    how: "Read an inscription straight from its reveal transaction, decode a rune's etching, or rebuild a model split across inscriptions.",
    skills: ["stele/inscription-proof", "stele/rune-etching", "stele/onchain-model-audit"],
    perDay: null,
  },
];

/** The skills of a use case that the catalog has, with the dollar cost of running each once. */
export function caseSkills(c: UseCase): SkillView[] {
  return c.skills.map((id) => findSkill(id)).filter((s): s is SkillView => Boolean(s));
}

/** Sum of dollar prices as a plain decimal string, without float noise. */
export function sumUsd(prices: string[]): string {
  const micros = prices.reduce((n, p) => n + Math.round(Number(p) * 1_000_000), 0);
  return (micros / 1_000_000).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

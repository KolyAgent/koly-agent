// $KOLY, the token of Koly Agent, and what it does here. One place for the contract and the program numbers, read
// by the server (payments, discounts, votes) and by the pages that explain them. Nothing token-related is shown or
// offered while `address` is null.

/** An address from a build-time variable, or null when it is unset or not an address. */
function envAddress(value: string | undefined): `0x${string}` | null {
  const v = value?.trim() ?? "";
  return /^0x[0-9a-fA-F]{40}$/.test(v) ? (v as `0x${string}`) : null;
}

export interface HolderTier {
  name: string;
  /** Dollar value of $KOLY held, at the live price, that reaches this tier. */
  minUsd: string;
  /** Discount on every paid call, in basis points (1000 = 10%). */
  discountBps: number;
}

export const KOLY_TOKEN = {
  /**
   * The $KOLY contract on Elysium (chain 99901). NEXT_PUBLIC_KOLY_TOKEN, read at build time,
   * overrides it for a preview build.
   */
  address: envAddress(process.env.NEXT_PUBLIC_KOLY_TOKEN) ?? ("0x4508e5b6acd9bb7a05ef346270d983b66a8cfa7d" as const),
  symbol: "KOLY",
  decimals: 18,
  chainId: 99901,
  /** Where it trades: its Montra market. */
  marketUrl: (address: string) => `https://montramarkets.xyz/token/${address}`,
  explorerUrl: (address: string) => `https://elysium.kinetiq.xyz/explorer/address/${address}`,
  txUrl: (hash: string) => `https://elysium.kinetiq.xyz/explorer/tx/${hash}`,
} as const;

/** Holding $KOLY lowers the price of every paid call, on every rail. The highest tier reached applies. */
export const HOLDER_TIERS: readonly HolderTier[] = [
  { name: "Holder", minUsd: "50", discountBps: 1000 },
  { name: "Backer", minUsd: "500", discountBps: 2500 },
];

export const BUYBACK = {
  /** Share of the fees from paid calls that goes to buying $KOLY back, in basis points (2000 = 20%). */
  shareBps: 2000,
  /**
   * The wallet that buys $KOLY back and holds it. Use it for buybacks only: every $KOLY it receives is listed on the
   * site as a buyback. Null hides the ledger.
   */
  wallet: envAddress(process.env.NEXT_PUBLIC_KOLY_BUYBACK_WALLET),
  /** How often the team runs a buyback. */
  cadence: "every week",
} as const;

/** Votes: one $KOLY held is one vote. See server/governance.ts for how a vote is weighed. */
export const GOVERNANCE = {
  /** EIP-712 domain the vote signature is made under. */
  domain: { name: "Koly Agent", version: "1", chainId: 99901 },
  /** A signed vote is accepted for this long after it was signed. */
  signatureTtlSeconds: 600,
} as const;

export const VOTE_TYPES = {
  Vote: [
    { name: "proposal", type: "string" },
    { name: "choice", type: "string" },
    { name: "voter", type: "address" },
    { name: "issuedAt", type: "uint256" },
  ],
} as const;

export function tokenLive(): boolean {
  return KOLY_TOKEN.address !== null;
}

/** "10%" for 1000 basis points. */
export function percent(bps: number): string {
  return `${bps / 100}%`;
}

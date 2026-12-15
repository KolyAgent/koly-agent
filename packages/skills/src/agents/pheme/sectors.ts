import type { PerpMarket } from "./markets.ts";

// A static sector table for the coins Pheme talks about, so a reading can say "three of the five picks are AI tokens"
// or "other meme coins are flat, so the move looks specific to WIF". Built once, by hand-checked rules, from public
// sources; never guessed at run time: a coin that is not in the table is "unclassified".
//
// How it was built (see docs/research/pheme-rules.md):
//   1. The coin list is every live (not delisted) main-dex perp from Hyperliquid's metaAndAssetCtxs, plus the common
//      Hyperliquid spot tokens, read on SECTORS_AS_OF.
//   2. Each ticker was matched to a CoinGecko id (the largest market cap with that symbol, checked by hand where the
//      symbol is shared: XAI is Xai, AERO is Aerodrome, MET is Meteora, ALT is AltLayer, BABY is Babylon).
//   3. Category membership came from CoinGecko's public API (/coins/markets?category=...). The primary sector is the
//      first rule that matches, in this order: meme, AI, gaming, real-world assets, privacy, perps/derivatives DEX,
//      liquid staking/restaking, stablecoin, DeFi, Bitcoin layer 2, layer 2, infrastructure (oracle,
//      interoperability, data availability, storage, DePIN), layer 1, payments / proof of work.
//   4. Where a coin's primary use (CoinDesk DACS: one industry per asset, by primary use case) differs from the first
//      CoinGecko tag, a hand override wins and its row carries the reason (NEAR and ICP are layer 1 although also
//      tagged AI; LINK is an oracle although also tagged RWA; LTC and BCH are proof-of-work currencies...).
//   5. Ecosystem tags (Solana, Base, Hyperliquid, TON, BNB Chain, Sui) mark the chain a token is native to. Solana comes
//      from CoinGecko's Solana Meme list plus named Solana-native projects; the others are by hand, because CoinGecko's
//      broad "X Ecosystem" and "Base Native" lists also include bridged copies (CRV, AAVE, DOT on Base).
//   6. Tokens CoinGecko does not place in any of these categories stay "unclassified" (BLUR, ENS, WLFI...).

export const SECTORS_AS_OF = "2026-12-15";
export const SECTORS_SOURCE =
  "Hyperliquid metaAndAssetCtxs (perp list) and spotMetaAndAssetCtxs (spot tokens); CoinGecko public API categories (/coins/categories/list, /coins/markets?category=); hand overrides listed in sectors.ts.";

export type SectorId =
  | "ai"
  | "meme"
  | "gaming"
  | "rwa"
  | "privacy"
  | "perps"
  | "liquid-staking"
  | "stablecoin"
  | "defi"
  | "l2"
  | "bitcoin"
  | "infrastructure"
  | "l1"
  | "payments"
  | "unclassified";

export type EcosystemId = "solana" | "base" | "hyperliquid" | "ton" | "bnb" | "sui";

export const SECTOR_LABELS: Record<SectorId | EcosystemId, { label: string; plural: string }> = {
  ai: { label: "AI", plural: "AI tokens" },
  meme: { label: "Meme", plural: "meme coins" },
  gaming: { label: "Gaming", plural: "gaming tokens" },
  rwa: { label: "Real-world assets", plural: "real-world-asset tokens" },
  privacy: { label: "Privacy", plural: "privacy coins" },
  perps: { label: "Perps and derivatives DEX", plural: "perp DEX tokens" },
  "liquid-staking": { label: "Liquid staking and restaking", plural: "liquid staking tokens" },
  stablecoin: { label: "Stablecoin", plural: "stablecoins" },
  defi: { label: "DeFi", plural: "DeFi tokens" },
  l2: { label: "Layer 2", plural: "layer-2 tokens" },
  bitcoin: { label: "Bitcoin and its ecosystem", plural: "Bitcoin-ecosystem tokens" },
  infrastructure: { label: "Infrastructure (oracles, interoperability, data, storage, DePIN)", plural: "infrastructure tokens" },
  l1: { label: "Layer 1", plural: "layer-1 tokens" },
  payments: { label: "Payments and proof-of-work coins", plural: "payment coins" },
  unclassified: { label: "Unclassified", plural: "unclassified tokens" },
  solana: { label: "Solana ecosystem", plural: "Solana-ecosystem tokens" },
  base: { label: "Base ecosystem", plural: "Base-ecosystem tokens" },
  hyperliquid: { label: "Hyperliquid ecosystem", plural: "Hyperliquid-ecosystem tokens" },
  ton: { label: "TON ecosystem", plural: "TON-ecosystem tokens" },
  bnb: { label: "BNB Chain ecosystem", plural: "BNB Chain tokens" },
  sui: { label: "Sui ecosystem", plural: "Sui-ecosystem tokens" },
};

/** coin -> [primary sector, native ecosystem or null]. Keys are Hyperliquid names (kPEPE, not PEPE). */
export const COIN_SECTORS: Readonly<Record<string, readonly [SectorId, EcosystemId | null]>> = {
  // 179 live main-dex perps (metaAndAssetCtxs, 2026-12-15), then common spot tokens. Rows with a comment are hand
  // overrides of the CoinGecko rule, with the reason.
  BTC: ["bitcoin", null], // Bitcoin itself
  ETH: ["l1", null], // smart contract platform
  ATOM: ["l1", null],
  DYDX: ["perps", null],
  SOL: ["l1", "solana"], // smart contract platform; Solana itself
  AVAX: ["l1", null],
  BNB: ["l1", "bnb"], // BNB Chain's native token
  APE: ["gaming", null],
  OP: ["l2", null],
  LTC: ["payments", null], // proof-of-work currency
  ARB: ["l2", null],
  DOGE: ["meme", null],
  INJ: ["l1", null], // layer-1 chain; CoinGecko also tags it RWA and DeFi
  SUI: ["l1", "sui"], // Sui itself
  kPEPE: ["meme", null],
  CRV: ["defi", null],
  LDO: ["liquid-staking", null],
  LINK: ["infrastructure", null], // oracle network; CoinGecko also tags it RWA
  STX: ["bitcoin", null], // Bitcoin layer 2
  CFX: ["l1", null],
  GMX: ["perps", null],
  SNX: ["perps", null],
  XRP: ["payments", null], // payment network
  BCH: ["payments", null], // proof-of-work currency
  APT: ["l1", null],
  AAVE: ["defi", null],
  COMP: ["defi", null],
  WLD: ["l1", null],
  YGG: ["gaming", null],
  TRX: ["l1", null],
  kSHIB: ["meme", null],
  UNI: ["defi", null],
  SEI: ["l1", null], // layer-1 chain; CoinGecko also tags it DeFi
  RUNE: ["defi", null],
  ZRO: ["infrastructure", null], // LayerZero, interoperability
  DOT: ["l1", null],
  BANANA: ["unclassified", null],
  TRB: ["infrastructure", null], // oracle; CoinGecko also tags it DeFi
  BIGTIME: ["gaming", null],
  KAS: ["payments", null], // proof-of-work currency
  BLUR: ["unclassified", null],
  TIA: ["infrastructure", null],
  BSV: ["payments", null], // proof-of-work currency
  ADA: ["l1", null],
  MINA: ["l1", null],
  POLYX: ["rwa", null],
  GAS: ["l1", null],
  PENDLE: ["defi", null], // yield trading; CoinGecko also tags it derivatives
  FET: ["ai", null],
  NEAR: ["l1", null], // smart contract platform first; CoinGecko also tags it AI
  MEME: ["meme", null],
  ORDI: ["bitcoin", null], // first BRC-20 token on Bitcoin; CoinGecko also tags it meme
  NEO: ["l1", null],
  ZEN: ["l1", null],
  FIL: ["infrastructure", null],
  PYTH: ["infrastructure", "solana"], // oracle network, Solana-born; CoinGecko also tags it DeFi
  SUSHI: ["defi", null],
  IMX: ["gaming", null],
  kBONK: ["meme", "solana"],
  GMT: ["gaming", null],
  SUPER: ["gaming", null],
  JUP: ["perps", "solana"], // Jupiter, Solana-native
  kLUNC: ["l1", null], // Terra Classic chain token
  RSR: ["rwa", null],
  GALA: ["gaming", null],
  JTO: ["liquid-staking", "solana"], // Jito, Solana-native
  ACE: ["gaming", null],
  WIF: ["meme", "solana"],
  CAKE: ["defi", "bnb"], // PancakeSwap DEX on BNB Chain; CoinGecko also tags it derivatives
  PEOPLE: ["meme", null],
  ENS: ["unclassified", null],
  ETC: ["l1", null],
  XAI: ["gaming", null],
  MANTA: ["l2", null],
  UMA: ["infrastructure", null], // optimistic oracle; CoinGecko also tags it derivatives
  ONDO: ["rwa", null],
  ALT: ["liquid-staking", null],
  ZETA: ["l1", null], // layer-1 interoperability chain; CoinGecko also tags it AI
  DYM: ["unclassified", null],
  W: ["infrastructure", null],
  STRK: ["l2", null], // Starknet, Ethereum layer 2; CoinGecko also lists it under Bitcoin layer 2
  TAO: ["ai", null],
  AR: ["infrastructure", null], // permanent storage; CoinGecko also tags it AI
  kFLOKI: ["meme", null],
  BOME: ["meme", "solana"],
  ETHFI: ["liquid-staking", null],
  ENA: ["defi", null],
  MNT: ["l2", null],
  TNSR: ["unclassified", "solana"], // Tensor, Solana-native
  SAGA: ["infrastructure", null], // appchain infrastructure; CoinGecko also tags it AI
  MERL: ["bitcoin", null], // Bitcoin layer 2
  HBAR: ["l1", null],
  POPCAT: ["meme", "solana"],
  EIGEN: ["liquid-staking", null], // restaking protocol; CoinGecko also tags it AI
  REZ: ["liquid-staking", null],
  NOT: ["meme", "ton"], // Notcoin, TON-native
  TURBO: ["meme", null],
  BRETT: ["meme", "base"], // Base-native
  IO: ["ai", "solana"], // io.net, token on Solana
  ZK: ["l2", null],
  RENDER: ["ai", "solana"], // Render, migrated to Solana
  POL: ["l2", null],
  CELO: ["l2", null],
  HMSTR: ["gaming", "ton"], // Hamster Kombat, TON-native
  kNEIRO: ["meme", null],
  GOAT: ["meme", "solana"],
  MOODENG: ["meme", "solana"],
  GRASS: ["ai", "solana"], // Grass, Solana-native
  PURR: ["meme", "hyperliquid"], // Hyperliquid's first native meme token
  PNUT: ["meme", "solana"],
  XLM: ["payments", null], // payment network; CoinGecko also tags it RWA
  SAND: ["gaming", null],
  IOTA: ["l1", null], // layer-1 chain; CoinGecko also tags it DeFi
  ALGO: ["l1", null], // layer-1 chain; CoinGecko also tags it RWA
  HYPE: ["perps", "hyperliquid"], // Hyperliquid's own token
  ME: ["unclassified", "solana"], // Magic Eden, Solana-born
  MOVE: ["l1", null],
  VIRTUAL: ["ai", "base"], // Virtuals, Base-native
  PENGU: ["meme", "solana"],
  USUAL: ["rwa", null],
  FARTCOIN: ["meme", "solana"],
  AIXBT: ["ai", "base"], // AI agent on Base; CoinGecko also tags it meme
  BIO: ["unclassified", null],
  GRIFFAIN: ["ai", "solana"], // AI agent network on Solana; CoinGecko also tags it meme
  SPX: ["meme", null],
  S: ["l1", null],
  MORPHO: ["defi", null],
  TRUMP: ["meme", "solana"],
  MELANIA: ["meme", "solana"],
  ANIME: ["meme", null],
  VVV: ["ai", "base"], // Venice, launched on Base
  BERA: ["l1", null], // layer-1 chain; CoinGecko also tags it DeFi
  LAYER: ["liquid-staking", "solana"], // Solayer, Solana-native
  KAITO: ["ai", "base"], // Kaito, launched on Base
  NIL: ["ai", null],
  PAXG: ["rwa", null],
  BABY: ["bitcoin", null], // Babylon, Bitcoin staking
  WCT: ["unclassified", null],
  HYPER: ["infrastructure", null],
  ZORA: ["l2", "base"], // Zora, on Base
  INIT: ["l1", null],
  NXPC: ["gaming", null],
  SOPH: ["l2", null],
  RESOLV: ["defi", null],
  SYRUP: ["rwa", null],
  PUMP: ["defi", "solana"], // Pump.fun, Solana-native
  PROVE: ["infrastructure", null], // Succinct, prover network
  XPL: ["l1", null],
  WLFI: ["unclassified", null],
  LINEA: ["l2", null],
  SKY: ["defi", null],
  ASTER: ["perps", "bnb"], // perp DEX on BNB Chain
  AVNT: ["perps", "base"], // Avantis, Base-native
  STBL: ["rwa", null],
  "0G": ["ai", null],
  HEMI: ["bitcoin", null], // Bitcoin-anchored layer 2
  APEX: ["perps", null],
  "2Z": ["unclassified", null],
  ZEC: ["privacy", null],
  MON: ["l1", null],
  MET: ["defi", "solana"], // Meteora, Solana-native
  MEGA: ["l2", null],
  CC: ["l1", null],
  ICP: ["l1", null], // smart contract platform first; CoinGecko also tags it AI
  AERO: ["defi", "base"], // Aerodrome, Base-native
  STABLE: ["l1", null],
  FOGO: ["l1", null], // layer-1 chain; CoinGecko also tags it DeFi
  LIT: ["perps", null],
  XMR: ["privacy", null],
  AXS: ["gaming", null],
  DASH: ["payments", null], // proof-of-work payments coin
  SKR: ["unclassified", "solana"], // Seeker, Solana Mobile
  AZTEC: ["l2", null],
  CHIP: ["defi", null],
  GRAM: ["l1", "ton"], // TON's native token (CoinGecko lists it as GRAM)
  CASHCAT: ["meme", null],
  PONS: ["unclassified", null],
  USELESS: ["meme", "solana"],
  XTEN: ["perps", null],
  KNTQ: ["liquid-staking", "hyperliquid"], // Kinetiq, HYPE liquid staking
  KHYPE: ["liquid-staking", "hyperliquid"], // Kinetiq staked HYPE (no CoinGecko id)
  HFUN: ["unclassified", "hyperliquid"], // Hypurr Fun on Hyperliquid; no CoinGecko sector
  FEUSD: ["stablecoin", "hyperliquid"], // Felix USD stablecoin on HyperEVM
  USDH: ["stablecoin", "hyperliquid"], // Hyperliquid-native stablecoin
  USDE: ["stablecoin", null], // Ethena USDe
  USDT0: ["stablecoin", null], // USDT0, omnichain Tether (no CoinGecko id)
  XAUT0: ["rwa", null], // XAUT0, omnichain Tether Gold (no CoinGecko id)
};

export interface SectorTag {
  sector: SectorId;
  ecosystem: EcosystemId | null;
}

/** The table row for a coin; unknown coins are unclassified, never guessed. "$" and case are ignored. */
export function sectorOf(coin: string): SectorTag {
  const bare = coin.trim().replace(/^\$/, "");
  const row = COIN_SECTORS[bare] ?? COIN_SECTORS[bare.toUpperCase()] ?? COIN_SECTORS[`k${bare.toUpperCase()}`];
  return row ? { sector: row[0], ecosystem: row[1] } : { sector: "unclassified", ecosystem: null };
}

/** Liquidity floor for the perps counted as sector peers in a single-coin answer (the radar uses its own floor). */
export const PEER_FLOOR = { minVolumeUsd: 2_000_000, minOpenInterestUsd: 1_000_000 } as const;

export interface SectorPeers {
  perps: number;
  medianChange24hPct: number;
}

export interface SectorContext extends SectorTag {
  label: string;
  /** The group the text talks about: the sector, or the ecosystem when more picks share it. Null when unclassified
   *  with no ecosystem. picksSharing counts the picks (this coin included) in the group. */
  focus: { id: SectorId | EcosystemId; plural: string; picksSharing: number; peers: SectorPeers | null } | null;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

const inGroup = (coin: string, id: SectorId | EcosystemId) => {
  const t = sectorOf(coin);
  return t.sector === id || t.ecosystem === id;
};

/** The other perps of `universe` in the group, with their median 24 h change; null when there are none. */
export function groupPeers(coin: string, id: SectorId | EcosystemId, universe: readonly Pick<PerpMarket, "coin" | "change24hPct">[]): SectorPeers | null {
  const others = universe.filter((p) => p.coin !== coin && inGroup(p.coin, id)).map((p) => p.change24hPct);
  return others.length === 0 ? null : { perps: others.length, medianChange24hPct: Math.round(median(others) * 100) / 100 };
}

/** Sector context for each coin of an answer, against the other picks and the liquid perps in `universe`. */
export function sectorContext(coins: readonly string[], universe: readonly Pick<PerpMarket, "coin" | "change24hPct">[]): SectorContext[] {
  const tags = coins.map(sectorOf);
  return coins.map((coin, i) => {
    const t = tags[i]!;
    const share = (id: SectorId | EcosystemId) => tags.filter((x) => x.sector === id || x.ecosystem === id).length;
    const sectorShare = t.sector === "unclassified" ? 0 : share(t.sector);
    const ecoShare = t.ecosystem ? share(t.ecosystem) : 0;
    let id: SectorId | EcosystemId | null = null;
    if (t.ecosystem && ecoShare > sectorShare && ecoShare >= 2) id = t.ecosystem;
    else if (t.sector !== "unclassified") id = t.sector;
    else if (t.ecosystem) id = t.ecosystem;
    const focus = id ? { id, plural: SECTOR_LABELS[id].plural, picksSharing: id === t.sector ? sectorShare : ecoShare, peers: groupPeers(coin, id, universe) } : null;
    return { ...t, label: SECTOR_LABELS[t.sector].label, focus };
  });
}

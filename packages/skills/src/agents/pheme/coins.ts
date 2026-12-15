import { z } from "zod";
import { STOPWORDS } from "./text.ts";

// Which words in a headline or post refer to a Hyperliquid coin. A coin is found by its cashtag ($HYPE, any case),
// by its ticker written in capitals as a whole word (HYPE, not "hype" or "HYPEs"), or by its project name. Tickers
// that are also ordinary words (MON, TRUMP, MOVE, ME, S...) only count as a cashtag or by name, so "Mon 14 Dec" or
// "Trump said" do not count as talk about the MON or TRUMP perps.

/** Project names for Hyperliquid perps, checked against the perp list on 2026-12-14. Only names that are not
 *  ordinary words are listed ("Sonic", "Plasma", "Movement" are left out on purpose). */
export const COIN_NAMES: Record<string, string[]> = {
  BTC: ["Bitcoin"],
  ETH: ["Ethereum", "Ether"],
  HYPE: ["Hyperliquid", "HyperEVM", "HyperCore"],
  SOL: ["Solana"],
  XRP: ["Ripple"],
  DOGE: ["Dogecoin"],
  ADA: ["Cardano"],
  AVAX: ["Avalanche"],
  LINK: ["Chainlink"],
  DOT: ["Polkadot"],
  LTC: ["Litecoin"],
  BCH: ["Bitcoin Cash"],
  TRX: ["Tron"],
  TON: ["Toncoin"],
  SUI: ["Sui Network"],
  APT: ["Aptos"],
  ARB: ["Arbitrum"],
  OP: ["Optimism"],
  NEAR: ["NEAR Protocol"],
  ATOM: ["Cosmos Hub"],
  ZEC: ["Zcash"],
  XMR: ["Monero"],
  ETC: ["Ethereum Classic"],
  FIL: ["Filecoin"],
  ICP: ["Internet Computer"],
  HBAR: ["Hedera"],
  XLM: ["Stellar Lumens"],
  ALGO: ["Algorand"],
  AAVE: ["Aave"],
  UNI: ["Uniswap"],
  LDO: ["Lido"],
  CRV: ["Curve Finance"],
  ENA: ["Ethena"],
  PENDLE: ["Pendle"],
  TAO: ["Bittensor"],
  WLD: ["Worldcoin"],
  TIA: ["Celestia"],
  INJ: ["Injective"],
  JUP: ["Jupiter Exchange"],
  PYTH: ["Pyth Network"],
  ONDO: ["Ondo Finance"],
  EIGEN: ["EigenLayer", "EigenCloud"],
  ETHFI: ["ether.fi"],
  MON: ["Monad"],
  BERA: ["Berachain"],
  PUMP: ["Pump.fun"],
  WLFI: ["World Liberty Financial"],
  KAITO: ["Kaito"],
  MORPHO: ["Morpho"],
  VIRTUAL: ["Virtuals Protocol"],
  FARTCOIN: ["Fartcoin"],
  PENGU: ["Pudgy Penguins"],
  POPCAT: ["Popcat"],
  WIF: ["dogwifhat"],
  kPEPE: ["Pepe coin"],
  kBONK: ["Bonk"],
  kSHIB: ["Shiba Inu"],
  PAXG: ["PAX Gold"],
  MEGA: ["MegaETH"],
  STRK: ["Starknet"],
  ZK: ["ZKsync"],
  IMX: ["Immutable X"],
  DYDX: ["dYdX"],
  SNX: ["Synthetix"],
  COMP: ["Compound Finance"],
  POL: ["Polygon"],
  LINEA: ["Linea"],
  ZORA: ["Zora"],
  BNB: ["BNB Chain"],
  JTO: ["Jito"],
  RENDER: ["Render Network"],
  GMX: [],
  PURR: [],
};

/** Tickers that are also English words or common abbreviations: only $TICKER or the name counts for them. */
const WORD_TICKERS = new Set(
  (
    "MON TRUMP MELANIA MOVE ME S W IO OP ZK NOT GAS ACE ALT BIO SAGA SUPER PEOPLE MEME BLUR TURBO USUAL LAYER ANIME BABY PROVE STABLE " +
    "SAND GOAT CHIP GRAM MET NIL CC SKY LIT AERO HYPER INIT SPX AI GALA RSR REZ ZEN NEO GMT BANANA DOT UNI LINK COMP ICP " +
    "MAX APE CAKE SUSHI GRASS PUMP ASTER APEX MEGA USELESS PONS AZTEC ANT BB BE BOT CL IP"
  ).split(" "),
);

/** Names that are also ordinary words or terms in other fields ("which monad", "a ripple effect"): matched only
 *  when written with the capital, as the project name is. */
const CASE_SENSITIVE_NAMES = new Set(["Monad", "Ripple", "Optimism", "Avalanche", "Ether", "Tron", "Polygon", "Bonk", "Jupiter Exchange", "Compound Finance", "Curve Finance", "Stellar Lumens", "Render Network", "Cosmos Hub"]);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const bounded = (body: string, flags: string) => new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, flags);

/** The ticker as people write it: Hyperliquid lists 1000x contracts as kPEPE, kBONK..., the talk says PEPE, BONK. */
export function textTicker(coin: string): string {
  return /^k[A-Z0-9]{2,}$/.test(coin) ? coin.slice(1) : coin;
}

/** True when the bare upper-case ticker is safe to treat as the coin. */
export function bareTickerCounts(ticker: string): boolean {
  return ticker.length >= 3 && !WORD_TICKERS.has(ticker) && !STOPWORDS.has(ticker.toLowerCase());
}

export interface CoinMatcher {
  coin: string;
  ticker: string;
  names: string[];
  /** The accepted spellings, for display. */
  spellings: string[];
  test(text: string): boolean;
  /** Queries for search APIs that match loosely and are filtered with test() afterwards. */
  searchQueries: string[];
}

/** Matcher for a Hyperliquid coin. `extraNames` adds names learned at run time (the spot token's full name). */
export function coinMatcher(coin: string, extraNames: (string | null | undefined)[] = []): CoinMatcher {
  const ticker = textTicker(coin);
  const names = [...new Set([...(COIN_NAMES[coin] ?? COIN_NAMES[ticker] ?? []), ...extraNames.filter((n): n is string => typeof n === "string" && n.trim().length >= 4)].map((n) => n.trim()))].filter(
    (n) => n.toUpperCase() !== ticker || bareTickerCounts(ticker),
  );
  const regexes: RegExp[] = [new RegExp(`\\$${escapeRe(ticker)}(?![\\p{L}\\p{N}_])`, "iu")];
  const spellings = [`$${ticker}`];
  if (bareTickerCounts(ticker)) {
    regexes.push(bounded(escapeRe(ticker), "u"));
    spellings.push(ticker);
  }
  for (const n of names) {
    regexes.push(bounded(n.split(/\s+/).map(escapeRe).join("\\s+"), CASE_SENSITIVE_NAMES.has(n) ? "u" : "iu"));
    spellings.push(n);
  }
  const searchQueries = names.length > 0 ? [names[0]!] : [];
  if (bareTickerCounts(ticker) || names.length === 0) searchQueries.push(ticker);
  return { coin, ticker, names, spellings, searchQueries, test: (text) => regexes.some((re) => re.test(text)) };
}

/** The coin a caller names: a Hyperliquid ticker, with or without "$", any case. */
export const coinInput = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .regex(/^\$?[A-Za-z0-9]{1,15}$/, "a ticker such as HYPE, BTC or kPEPE")
  .describe('The Hyperliquid ticker, e.g. "HYPE", "BTC", "kPEPE" ("$" and any case accepted; "PEPE" finds kPEPE).');

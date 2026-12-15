import type { AgentDef, SkillDef } from "../../types.ts";
import { coinBrief } from "./coin-brief.ts";
import { crowdVsBook } from "./crowd-vs-book.ts";
import { narrativeRadar } from "./narrative-radar.ts";

export const pheme: AgentDef = {
  id: "pheme",
  name: "Pheme",
  tagline: "What the news and social posts say about Hyperliquid coins, next to how their markets are positioned.",
  description:
    "Pheme starts from Hyperliquid's own market data (prices, volume, open interest, funding, premium) and adds what is being said about each coin: headlines from the public feeds of CoinDesk, Cointelegraph, Decrypt, The Block, The Defiant and DL News, and public posts from Bluesky (and X when an xAI key is configured). A coin is matched by its cashtag, its ticker in capitals or its project name, whole words only. Mood is scored by fixed rules with each author counted once. All text is written from fixed rules and templates, not by a language model: a reading of the price, volume, funding and premium regime, the coin's sector from a static table, and quotes of the most relevant headlines and posts, each sentence citing what it uses. Each answer lists which sources answered.",
  skills: [narrativeRadar, coinBrief, crowdVsBook] as SkillDef[],
};

export { narrativeRadar, coinBrief, crowdVsBook };

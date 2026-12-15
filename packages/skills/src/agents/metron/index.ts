import type { AgentDef } from "../../types.ts";
import { bookDepth } from "./book-depth.ts";
import { fundingBoard } from "./funding-board.ts";
import { accountBook } from "./account-book.ts";
import { liqDistance } from "./liq-distance.ts";
import { traderStyle } from "./trader-style.ts";
import { validatorBoard } from "./validator-board.ts";

export const metron: AgentDef = {
  id: "metron",
  name: "Metron",
  tagline: "The numbers to size, place and keep a HyperCore position.",
  description:
    "Metron reads Hyperliquid's public info API and returns measurements a trading agent acts on. Before an order: how deep the book is within 0.1% to 2% of mid and what a market buy or sell of a given size would pay, and which perps charge or pay the most funding. While a position is open: what an address holds on every dex and how far each position is from its liquidation price. Around it: how an address has traded, and which validators are safe to stake HYPE with. Every figure, label and sentence is computed by fixed rules from live data, with no language model, and where the API stops (20 book levels per side, 10,000 fills per address) the answer says so.",
  skills: [bookDepth, fundingBoard, accountBook, liqDistance, traderStyle, validatorBoard],
};

export { bookDepth, fundingBoard, accountBook, liqDistance, traderStyle, validatorBoard };

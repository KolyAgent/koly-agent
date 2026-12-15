// Selling copy for each house agent: the question it answers, in a user's words, and what its Greek name means.

export const AGENT_COPY: Record<string, { ask: string; meaning: string }> = {
  phylax: { ask: "Is it safe to sign, send or trade?", meaning: "Greek for guard" },
  pheme: { ask: "What are people saying about a coin, and does the market agree?", meaning: "Greek for rumour" },
  metron: { ask: "What do the numbers say about a market or a position?", meaning: "Greek for measure" },
  stele: { ask: "Is this Bitcoin inscription or rune what it claims to be?", meaning: "Greek for inscribed stone" },
};

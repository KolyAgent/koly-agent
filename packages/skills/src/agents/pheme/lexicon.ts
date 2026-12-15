// Crypto-aware sentiment lexicon. Valence runs from -4 (very bearish) to +4 (very bullish). Words are general
// English sentiment words plus market slang as crypto traders use it ("moon", "rekt", "rug", "ngmi").

export const WORDS: Record<string, number> = {
  // Bullish slang and market terms
  moon: 3, mooning: 3.2, moons: 3, mooned: 2.8, pump: 2, pumping: 2.4, pumped: 2, pumps: 2, wagmi: 2.8, lfg: 2.8, bullish: 3, bull: 1.6,
  bulls: 1.4, ath: 2.6, breakout: 2.2, breakouts: 2, rally: 2.4, rallies: 2.2, rallying: 2.4, surge: 2.4, surges: 2.4, surging: 2.6, surged: 2.4,
  soar: 2.6, soars: 2.6, soaring: 2.8, soared: 2.6, skyrocket: 3, skyrockets: 3, skyrocketing: 3, rocket: 2.2, gains: 1.8, gain: 1.2,
  gained: 1.2, profit: 1.6, profits: 1.6, profitable: 1.8, green: 1, uptrend: 2, upside: 1.6, accumulate: 1.4, accumulating: 1.6,
  accumulation: 1.4, hodl: 1.4, hodling: 1.4, gem: 2, gems: 2, alpha: 1.2, undervalued: 1.8, adoption: 1.6, approval: 1.8, approved: 1.8,
  approves: 1.8, inflows: 1.8, inflow: 1.6, recover: 1.4, recovers: 1.6, recovery: 1.6, recovered: 1.4, rebound: 1.8, rebounds: 1.8,
  rebounded: 1.6, outperform: 1.8, outperforms: 1.8, outperforming: 1.8, record: 1.2, milestone: 1.6, launch: 0.8, launches: 0.8,
  partnership: 1.4, upgrade: 1.2, upgraded: 1.2, wins: 1.8, win: 1.6, winning: 1.8, strong: 1.6, strength: 1.4, solid: 1.4, buy: 0.8,
  buying: 0.8, long: 0.4, longs: 0.4, airdrop: 0.8, legit: 1.6, based: 1.4, chad: 1.4, giga: 1, sending: 1, ripping: 2.4, rips: 2.2,
  printing: 1.6, parabolic: 2.6, flippening: 1.6, greenlight: 1.8, upbeat: 2, optimistic: 2.2, optimism: 2, confident: 1.8, confidence: 1.4,
  // General positive
  good: 1.8, great: 2.8, awesome: 3, amazing: 3, excellent: 3, love: 3, loving: 2.8, loved: 2.8, nice: 1.8, best: 2.8,
  better: 1.6, happy: 2.6, excited: 2.6, exciting: 2.6, impressive: 2.6, incredible: 2.6, fantastic: 3, huge: 1.2, massive: 1,
  bright: 1.6, promising: 2, positive: 2, safe: 1.4, secure: 1.4, success: 2.4, successful: 2.4, successfully: 1.8, thrilled: 3,
  bullrun: 3, healthy: 1.6, boost: 1.8, boosts: 1.8, boosted: 1.8, beat: 1.2, beats: 1.4, thanks: 1.2, congrats: 2.2, congratulations: 2.2,
  // Bearish slang and market terms
  dump: -2.4, dumping: -2.6, dumped: -2.4, dumps: -2.4, rekt: -3, rug: -3.4, rugged: -3.4, rugpull: -3.6, rugs: -3.2, ngmi: -2.8,
  capitulation: -2.8, capitulate: -2.6, capitulating: -2.8, scam: -3.4, scams: -3.2, scammer: -3.2, scammers: -3.2, scammed: -3.4,
  exploit: -3, exploited: -3.2, exploits: -2.8, hack: -3, hacked: -3.4, hacks: -2.8, hacker: -2.6, hackers: -2.6, drained: -3.2,
  drain: -2.6, drainer: -3, theft: -3, stolen: -3.2, stole: -3, ponzi: -3.4, fraud: -3.4, fraudulent: -3.4, bearish: -3, bear: -1.6,
  bears: -1.4, crash: -3, crashes: -3, crashing: -3.2, crashed: -3, plunge: -2.8, plunges: -2.8, plunging: -3, plunged: -2.8,
  tank: -2.4, tanks: -2.4, tanking: -2.6, tanked: -2.4, slump: -2.4, slumps: -2.4, slumped: -2.4, sink: -1.8, sinks: -1.8, sank: -1.8,
  drop: -1.4, drops: -1.4, dropped: -1.4, dropping: -1.6, decline: -1.6, declines: -1.6, declined: -1.6, declining: -1.6, fall: -1.4,
  falls: -1.6, fell: -1.6, falling: -1.6, slide: -1.6, slides: -1.6, slid: -1.6, selloff: -2.6, liquidated: -2.6, liquidation: -2,
  liquidations: -2, fud: -1.8, fomo: 0.4, bagholder: -2.4, bagholders: -2.4, bleeding: -2.4, bleed: -2.2, red: -1, downtrend: -2,
  downside: -1.6, overvalued: -1.8, outflows: -1.8, outflow: -1.6, delist: -2.4, delisted: -2.6, delisting: -2.4, insolvent: -3.4,
  insolvency: -3.2, bankrupt: -3.4, bankruptcy: -3.2, collapse: -3.2, collapses: -3.2, collapsed: -3.2, depeg: -3, depegged: -3,
  depegs: -3, lawsuit: -2, sued: -2, sues: -2, charged: -1.8, arrested: -2.4, ban: -2, bans: -2, banned: -2.2, crackdown: -2.4,
  probe: -1.4, investigation: -1.4, fined: -2, penalty: -1.8, halted: -2, halt: -1.8, outage: -2.4, downtime: -2, vulnerability: -2.4,
  vulnerable: -2.2, phishing: -3, losses: -2, loss: -1.8, lose: -1.8, losing: -2, lost: -1.8, sell: -0.8, selling: -1, short: -0.4,
  shorts: -0.4, weak: -1.8, weakness: -1.8, risky: -1.6, risk: -0.8, warning: -1.6, warns: -1.6, fear: -2.2, fears: -2.2, panic: -2.8,
  worried: -2, worry: -1.8, concern: -1.2, concerns: -1.4, uncertainty: -1.4, dead: -2.6, dying: -2.6, rip: -1.2, wrecked: -2.8,
  cooked: -2.4, jeet: -2, jeets: -2, exitscam: -3.6, honeypot: -3.2, larp: -2, cope: -1.6, copium: -1.8, scary: -2.2,
  bloodbath: -3.2, carnage: -3, rout: -2.8, meltdown: -3, contagion: -2.8, manipulation: -2.2, manipulated: -2.4, dilution: -1.6,
  unlock: -0.6, unlocks: -0.6, // token unlocks are read as supply pressure
  // General negative
  bad: -2.4, terrible: -3, awful: -3, horrible: -3, worst: -3, worse: -2.2, hate: -3, hated: -2.8, sad: -2, angry: -2.6, ugly: -2.4,
  disappointing: -2.4, disappointed: -2.4, disaster: -3, disastrous: -3, fail: -2.4, fails: -2.4, failed: -2.4, failure: -2.6,
  broken: -2.2, problem: -1.4, problems: -1.6, trouble: -1.8, negative: -2, pain: -2, painful: -2.2, suffer: -2.2, struggle: -1.6,
  struggles: -1.6, struggling: -1.8, useless: -2.6, garbage: -2.8, trash: -2.6, joke: -1.6, lie: -2.4, lies: -2.4, lying: -2.6,
  fake: -2.4, shady: -2.4, sketchy: -2.2, suspicious: -2, sucks: -2.6, stupid: -2.4, idiot: -2.4, worthless: -3,
};

/** Multi-word expressions, matched before single words. Their words are not scored again. */
export const PHRASES: [string, number][] = [
  ["to the moon", 3.4], ["all time high", 2.6], ["all-time high", 2.6], ["new high", 2.2], ["new highs", 2.2], ["record high", 2.4], ["record low", -2.4],
  ["buy the dip", 1.8], ["short squeeze", 1.6], ["bull run", 3], ["bull market", 2.4], ["diamond hands", 2], ["send it", 1.8],
  ["looks good", 2], ["higher highs", 2.2], ["breaking out", 2.2], ["up only", 2.6], ["number go up", 2], ["few understand", 1.2],
  ["rug pull", -3.6], ["rug pulled", -3.6], ["exit scam", -3.6], ["going to zero", -3.2], ["to zero", -2.4], ["bear market", -2.4],
  ["paper hands", -1.4], ["all time low", -2.6], ["all-time low", -2.6], ["new low", -2.2], ["new lows", -2.2], ["lower lows", -2.2],
  ["sell off", -2.6], ["sell-off", -2.6], ["dead cat bounce", -2], ["bull trap", -2.2], ["not looking good", -2.2], ["stay away", -2.6],
  ["got liquidated", -2.8], ["funds are safu", 1.2], ["funds are safe", 1.2], ["lost everything", -3.4], ["down bad", -2.4],
  ["red candle", -1.6], ["green candle", 1.6], ["god candle", 3], ["printing money", 2],
];

export const EMOJI: Record<string, number> = {
  "🚀": 2.6, "🌙": 1.6, "🌕": 1.8, "📈": 2.2, "💎": 1.6, "🙌": 1.4, "🔥": 1.6, "🐂": 2, "🟢": 1.6, "✅": 1.2, "💰": 1.6, "🤑": 1.8,
  "😍": 2.4, "🥳": 2.4, "🎉": 2.2, "👍": 1.6, "💪": 1.8, "❤️": 1.8, "❤": 1.8, "😎": 1.6, "🤝": 1.2, "💯": 1.6, "⬆️": 1.2, "🫡": 0.8,
  "📉": -2.2, "🐻": -2, "🔴": -1.6, "💀": -1.6, "😭": -1.8, "😱": -2.2, "😰": -2, "😨": -2, "🤡": -1.8, "⚠️": -1.6, "⚠": -1.6,
  "🚨": -1.6, "💩": -2.4, "😡": -2.6, "🤬": -2.8, "😢": -1.8, "😞": -2, "👎": -2.2, "🩸": -2.2, "⬇️": -1.2, "🪦": -2.4, "🔻": -1.6,
};

export const NEGATORS = new Set([
  "not", "no", "never", "none", "nobody", "nothing", "neither", "nor", "without", "hardly", "barely", "aint", "ain't", "cannot", "cant",
  "can't", "dont", "don't", "doesnt", "doesn't", "didnt", "didn't", "isnt", "isn't", "wasnt", "wasn't", "arent", "aren't", "werent",
  "weren't", "wont", "won't", "wouldnt", "wouldn't", "shouldnt", "shouldn't", "couldnt", "couldn't", "havent", "haven't", "hasnt",
  "hasn't", "hadnt", "hadn't", "nope", "zero",
]);

export const INTENSIFIERS: Record<string, number> = {
  very: 1.3, extremely: 1.5, super: 1.35, so: 1.2, really: 1.25, absolutely: 1.4, massively: 1.4, insanely: 1.45, incredibly: 1.4,
  totally: 1.3, completely: 1.35, utterly: 1.45, hugely: 1.35, mega: 1.35, ultra: 1.35, fully: 1.2, most: 1.2, highly: 1.3, seriously: 1.3,
  slightly: 0.6, somewhat: 0.7, kinda: 0.7, bit: 0.75, little: 0.75, mildly: 0.65, partly: 0.75, maybe: 0.75, possibly: 0.75,
};

/** Upper-case tokens that are tickers or acronyms, not shouting. */
export const NOT_SHOUTING = new Set(["BTC", "ETH", "SOL", "HYPE", "USD", "USDC", "USDT", "ETF", "ETFS", "SEC", "CEO", "NFT", "NFTS", "DEX", "CEX", "TVL", "APY", "APR", "ATH", "ATL", "DAO", "DEFI", "AMA", "API", "XRP", "BNB", "OTC", "KYC", "AML", "CFTC", "DOJ", "FBI", "IPO", "GDP", "CPI", "FED", "FOMC", "LFG", "GM", "NGMI", "WAGMI", "FUD", "FOMO", "HODL", "DCA", "PNL", "TBH", "IMO", "LOL", "OK"]);

/** Phrases that often mark sarcasm or irony; their presence lowers trust in a word count. */
export const SARCASM_PATTERNS: RegExp[] = [
  /(^|\s)\/s(\s|$)/i,
  /\byeah,? right\b/i,
  /\bsure,? (?:buddy|bro|jan|thing|it is|it will)\b/i,
  /\bwhat could (?:possibly )?go wrong\b/i,
  /\b(?:oh|wow),? great\b/i,
  /\bgreat,? (?:another|just|now)\b/i,
  /\bjust (?:what|great)\b.*\b(?:needed|wanted)\b/i,
  /\bthanks a lot\b/i,
  /\bnothing (?:could|can) go wrong\b/i,
  /\btotally (?:not|safe|legit)\b/i,
  /\b(?:love|loving) how\b/i,
  /\bsaid no one\b/i,
  /\bnot a scam\b/i,
  /\b(?:"|“)(?:safe|legit|decentralized|audited|stable|fair)(?:"|”)/i,
  /\bclassic\b.*\b(?:rug|dump|scam)\b/i,
  /🙃|🤡.*(?:moon|bullish|safe|legit)|(?:moon|bullish|safe|legit).*🤡/i,
  /\bwhat a (?:surprise|shock)\b/i,
];

/** Common function words of English. */
export const ENGLISH_MARKERS = new Set(["the", "an", "is", "are", "was", "to", "of", "and", "in", "on", "for", "it", "this", "that", "with", "i", "you", "we", "be", "not", "my", "just", "will", "so", "at", "but", "they", "what", "have", "has", "can"]);

/** Common function words of Spanish, Portuguese, French, German, Italian, Dutch, Turkish and Indonesian that are not English words. */
export const FOREIGN_MARKERS = new Set([
  "el", "la", "los", "las", "del", "que", "y", "es", "un", "una", "por", "con", "para", "pero", "muy", "más", "esta", "este", "como", "está",
  "o", "os", "não", "nao", "da", "do", "em", "um", "uma", "com", "é", "mas", "isso", "muito", "você",
  "le", "les", "des", "est", "et", "une", "du", "pour", "avec", "pas", "sur", "dans", "ce", "qui", "très", "mais",
  "der", "die", "das", "und", "ist", "nicht", "ein", "eine", "mit", "für", "auf", "ich", "sie", "es", "auch", "sehr", "zu", "den",
  "il", "di", "che", "è", "per", "non", "sono", "questo", "molto", "anche",
  "het", "een", "niet", "van", "zijn", "ook", "maar",
  "ve", "bir", "bu", "için", "çok", "ile", "değil",
  "yang", "dan", "ini", "itu", "tidak", "dengan", "untuk", "akan",
]);

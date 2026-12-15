# Pheme text rules: research note

Pheme writes its `why` lines (narrative-radar) and briefs (coin-brief) from fixed rules in
`packages/skills/src/agents/pheme/narrate.ts`, with sectors from `sectors.ts`. No language model is used.
This note records what the rules rest on. Each fact is followed by the rule it drives (→). Researched 2026-12-15.

## 1. Reading perp data

**Funding and the baseline**
- Hyperliquid computes funding as an 8-hour rate: average premium + clamp(interest − premium, ±0.05%). It pays 1/8 of that every hour. The interest part is fixed at 0.01% per 8 h (0.00125%/h). Positive funding means the perp trades above the oracle and longs pay shorts; negative means shorts pay. The premium is impact bid/ask against the oracle, sampled every 5 s and averaged over the hour. [1]
  → Baseline 0.0000125/h × 8760 = **10.95% a year**. Funding is always shown as a yearly rate against that baseline, and "who pays" is the plain-language reading.
- BitMEX's BTC perp printed exactly the 0.01% baseline in 78% of Q3 2025 (ETH: 88%). The baseline carries no information; departures from it do. [4]
  → A **balanced band** from 0% to 20% a year counts as "near normal". This band is the `readBook` rule shared with crowd-vs-book.
- Glassnode treats a weekly average above the 0.01%/8 h neutral level as strong demand for new longs. Funding below neutral means no rush into longs. [6]
  → **Long lean at ≥ 20% a year** (about 2× baseline); **short lean at ≤ 0%**.
- High funding fades after a correction. Elevated funding with rising OI is not automatically bullish. [11] Kaiko: funding near 0.08%/8 h (about 88% a year) preceded a deleveraging in March 2024. Funding and OI changes often lead spot moves. [10]
  → **Strong (crowded) at ≥ 50% a year or ≤ −20%**. Crowded books are described as *exposed*, never as a forecast.
- Perp premium/basis is the same pressure seen in price. On perps, basis is expressed through funding. [12]
  → When funding sits in the band, a premium of **±0.25%** to the oracle sets the lean ("the perp trades at a premium to the oracle"). A premium of ±0.10% or more is mentioned in the brief.

**Price × open interest × funding**
- Glassnode LPOC: price up + OI up = long openings; price down + OI up = short openings; price down + OI down = long closures; price up + OI down = short closures. Funding is sluggish and understates large unwinds. Liquidation data sees only forced exits. [5]
- MetaMask: up/up/up = trend participation; up + OI down = unwinds; down + OI down = capitulation; flat + OI up = positioning build-up. Crowded long = high OI, rising positive funding, flat price. Crowded short = deepening negative funding, and a spike forces covering. [7]
- Axel Adler Jr. (BTC, 2019 to 2026, 30-day forward): rising OI + high funding was followed by a higher price only 28% of the time (median −6%). Rising OI + negative funding was followed by a higher price 68% of the time (+10%), mostly short squeezes. Ranges are wide: "not a trading rule". [8]
- Extremely negative funding while the price holds or rises is the usual short-squeeze setup. Shorts forced to cover must buy. [13]
- Glassnode counts weekly OI drops above 5% as flush-outs (margin-call liquidations). [6] CryptoQuant: rising OI with rising funding means longs dominate. [9]
  → **Nine regimes** (price up/down/flat at ±2.5% × lean long/short/balanced), each with its own hedged reading. Examples: up + long = "consistent with leveraged buyers joining the move"; up + short = "consistent with short covering", or a squeeze when strong; down + long = "leaves room for long liquidations"; down + balanced = "more consistent with longs stepping back"; flat + strong short = "the setup most exposed to a squeeze".
  → Hyperliquid's public snapshot has **no OI history**, so OI *change* cannot be read. The rules use funding and premium (who pays to hold) where desks would also use ΔOI, and every answer says so in `notes`. OI against volume is still used: OI ≥ 3× volume means positions are *held*; volume ≥ 3× OI means *heavy turnover*.

**Volume**
- Unusually high trading volume raises a stock's visibility, and returns differ for the next month (high-volume return premium). [14]
  → Volume is compared with the coin's own 7-day daily average: **≥ 2× spike** ("heavy participation"), ≥ 1.5× high, **≤ 0.7× light** ("thin participation"). A move on light volume is called out.

## 2. Sentiment against positioning
- Santiment reads extreme crowd optimism as a contrarian warning and extreme fear as a possible bottom. Its evidence is the vendor's own and mostly anecdotal. No thresholds are published. [15]
- Academic results point the other way at short horizons. Abnormal Twitter attention goes with higher same-day and next-day returns, with no reversal (Maître, Pugachyov & Weigert 2025). [16] Retail attention gives about two weeks of price pressure, then a reversal within the year (Da, Engelberg & Gao 2011). [17] Attention predicts volume, not returns, and dispersed sentiment goes with volatility (Suardi, Rasel & Liu 2022). [18] Short-horizon altcoin returns can be predicted from Twitter activity (Steinert & Herff 2018). [19]
  → Mood is **reported, not used as a direction call**. The rules make no contrarian or momentum prediction from mood alone. What the text does flag is the **divergence**: crowd bullish with the book short ("traders with money on the line do not share the optimism"), or crowd bearish with the book long. Crowd and book both one-sided on the same side gets the crowded label. This reuses crowd-vs-book's labels.
  → Fewer than **5 distinct authors** is "too few to read the crowd". Each author is weighted once, so one account cannot set the mood.

## 3. Sectors
- CoinDesk DACS assigns each asset **one** industry by its primary (or intended primary) use case. Assets with similar use cases get the same class. Classes change at periodic reviews. [20]
  → One primary sector per coin, plus an optional *native* ecosystem tag (Solana, Base, Hyperliquid, TON, BNB Chain, Sui).
- CoinGecko's public API lists categories and their members without a key: `/coins/categories/list` and `/coins/markets?category=`. [21] Its broad "X Ecosystem" tags include bridged copies (APE and INJ carry "Solana Ecosystem"; "Base Native" lists CRV, AAVE and DOT). So the Solana tag comes from the narrower Solana Meme list plus named Solana-native projects, and the Base, Hyperliquid, TON, BNB Chain and Sui tags are by hand from each project's own chain. 34 category lists were read (about 70 requests at one per 4 to 6.5 s, with backoff on 429); seven minor ones (Pump.fun, Virtuals, Infrastructure, Exchange-based, AI Meme, Bitcoin Ecosystem, Sui Ecosystem) hit the rate limit and were not needed for any primary sector.
- Hyperliquid's HIP-3 markets are builder-deployed perp dexes with their own margining and oracles, set up by staking 500k HYPE. [2] Pheme reads the main dex only. HYPE, PURR and the main HyperEVM tokens are tagged with the Hyperliquid ecosystem.
- The coin list is every live main-dex perp from `metaAndAssetCtxs`: 179 on 2026-12-15. [3] The common spot tokens were added.
  → `sectors.ts` is a static table dated `SECTORS_AS_OF`: 187 rows (179 perps and 8 spot tokens), 13 of them unclassified. CoinGecko's first matching tag sets the sector; hand overrides (each row commented with its reason) apply the DACS primary-use rule where CoinGecko's first tag differs. Unknown coins are `unclassified`, never guessed.
  → In the radar, two or more picks in the same sector or ecosystem form a cluster ("three of the five picks are AI tokens"). A coin's move is set against the median 24 h change of the *other* liquid perps in its group (at least 3). The median at ±2.5% or beyond, in the same direction, means sector-wide. Within ±1% it is coin-specific. In the opposite direction the coin is moving against its group.

## 4. Writing style
- Reuters: figures to two decimals; "surge" for a modest rise is hype; keep percent and percentage points apart; separate fact from rumour; narrative market reports describe the factors moving the market. [22]
  → Moves and funding are shown with 2 decimals, ratios as 3.4x and dollars as $1.2M. There are no hype verbs ("is up", "rose", "fell"), and headlines are quoted and attributed to their newsroom.
- Cautious language: "suggests", "is consistent with", "may". Do not over-hedge, or the text reads as speculative. [23][24]
  → Facts are stated plainly. Only the inference (the regime reading) is hedged, once per reading.
- FINRA Rule 2210: communications must be fair and balanced, with no promissory or exaggerated claims and no performance projections. [25]
  → No advice verbs (buy, sell, should, target, entry). The "watch" line names conditions that would change the reading (funding back to baseline, a price drop with funding still high), not trades.

## Sources
1. Hyperliquid Docs, Funding: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/funding
2. Hyperliquid Docs, HIP-3 builder-deployed perpetuals: https://hyperliquid.gitbook.io/hyperliquid-docs/hyperliquid-improvement-proposals-hips/hip-3-builder-deployed-perpetuals
3. Hyperliquid info API, `metaAndAssetCtxs` / `spotMetaAndAssetCtxs`: https://api.hyperliquid.xyz/info (read live 2026-12-15)
4. BitMEX Q3 2025 derivatives report: https://www.bitmex.com/en-gb/blog/2025q3-derivatives-report, as summarised by Coincub: https://coincub.com/?p=14476
5. Glassnode, Inferring Leveraged Positioning from Price and Open Interest (LPOC): https://research.glassnode.com/leverage-position-openings-and-closures/
6. Glassnode, The Week On-chain, week 30 2024: https://research.glassnode.com/the-week-onchain-week-30-2024/
7. MetaMask, Open interest in perps explained: https://metamask.com/news/open-interest-perps-explained
8. Axel Adler Jr., Bitcoin open interest and funding rate regimes: https://axeladlerjr.com/bitcoin-open-interest-funding-rate.md
9. CryptoQuant, Interpreting market dynamics through Deribit open interest and funding: https://cryptoquant.com/insights/quicktake/65ccaab603a6647b1182d0a1-Interpreting-Market-Dynamics-through-Deribit-Open-Interest-and-Funding-Rates (search summary; the page refused automated reads)
10. Kaiko Research, Crypto derivatives positioning and outlook: https://research.kaiko.com/insights/crypto-derivatives-positioning-and-outlook (search summary)
11. Cointelegraph, 3 reasons Bitcoin traders watch the futures funding rate: https://cointelegraph.com/news/3-reasons-why-bitcoin-traders-keep-a-close-eye-on-the-futures-funding-rate (search summary)
12. Glassnode futures annualized yield / basis: https://studio.glassnode.com/charts/futures-annualized-yield, and Coin Metrics basis metrics: https://gitbook-docs.coinmetrics.io/market-data/market-data-overview/basis-metrics (search summary)
13. Bybit Learn, What is a short squeeze in crypto: https://www.bybit.com/en/wiki/article/what-is-a-short-squeeze-crypto-guide/ (search summary)
14. Gervais, Kaniel & Mingelgrin (2001), The High-Volume Return Premium, Journal of Finance 56(3): https://econpapers.repec.org/RePEc:bla:jfinan:v:56:y:2001:i:3:p:877-919
15. Santiment, Being a successful contrarian trader: https://app.santiment.net/insights/read/being-a-successful-contrarian-trader-using-santiment-8500
16. Maître, Pugachyov & Weigert (2025), Twitter-based attention and the cross-section of cryptocurrency returns (CFR WP 25-02): https://ideas.repec.org/p/zbw/cfrwps/311833.html
17. Da, Engelberg & Gao (2011), In Search of Attention, Journal of Finance 66(5): https://econpapers.repec.org/RePEc:bla:jfinan:v:66:y:2011:i:5:p:1461-1499
18. Suardi, Rasel & Liu (2022), On the predictive power of tweet sentiments and attention on bitcoin: https://opus.lib.uts.edu.au/handle/10453/161851 (abstract)
19. Steinert & Herff (2018), Predicting altcoin returns using social media, PLOS ONE: https://pmc.ncbi.nlm.nih.gov/articles/PMC6279012/ (abstract)
20. CoinDesk Indices, Digital Asset Classification Standard methodology: https://downloads.coindesk.com/cd3/CDI/Digital-Asset-Classification-Standard-Methodology.pdf
21. CoinGecko API, coin categories list: https://docs.coingecko.com/reference/coins-categories-list (public endpoints used: https://api.coingecko.com/api/v3/coins/categories/list, /coins/markets?category=)
22. Reuters Handbook of Journalism (market reports, decimals, percent, rumours): https://www.mediareform.org.uk/wp-content/uploads/2015/12/Reuters_Handbook_of_Journalism.pdf
23. University of Manchester Academic Phrasebank, Being cautious: https://www.phrasebank.manchester.ac.uk/using-cautious-language/
24. University of Oxford, Hedging: https://lifelong-learning.ox.ac.uk/about/hedging (search summary)
25. FINRA Regulatory Notice 26-14 and Rule 2210 (fair and balanced, no promissory or exaggerated claims): https://www.finra.org/rules-guidance/notices/26-14

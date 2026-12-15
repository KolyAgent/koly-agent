# metron/trader-style: research behind the rules

`metron/trader-style` profiles a Hyperliquid address from its fills with fixed rules and no language model. This note
lists what each rule rests on and where the numbers come from. Thresholds live in `RULES` in
`packages/skills/src/agents/metron/trader-style-rules.ts`. Change them there and here together.

Researched 2026-12-15. Hyperliquid response shapes were checked against the live info API the same day.

## 1. What the data allows (Hyperliquid)

| Fact | Rule it drives | Source |
|---|---|---|
| A fill has `coin, px, sz, side, time, startPosition, dir, closedPnl, hash, oid, crossed, fee, feeToken, tid`, plus `cloid` (when set) and `twapId` (null unless a TWAP slice). `builderFee` appears only when non-zero. `userFillsByTime` returns at most 2,000 fills per call, and only the 10,000 most recent are kept. | Round trips are rebuilt from `startPosition`. Maker share comes from `crossed`, TWAP share from `twapId`, API share from `cloid`. The narrative states when the fill cap shortened the window. | [Info endpoint](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint) |
| `crossed: false` means the fill rested on the book (maker). `aggregateByTime` merges one crossing order's partial fills. | Maker share is measured on **notional**, not fill count. Aggregation makes taker fills few and large, so a count would overstate maker share. Live, 0xc2db… shows 89.5% maker fills but 1% maker volume. | Info endpoint; live check |
| Liquidation fills carry `liquidation: { liquidatedUser, markPx, method: "market" or "backstop" }`. **Both** sides of a liquidated trade carry it. | A fill counts as this account's liquidation only when `liquidatedUser` is the address. Other liquidation fills are reported as `counterpartyFills`. Live: 0x6646… had 794 liquidation fills, 785 of them its own. Its own fills group into 13 to 17 events (one coin, under 10 minutes apart). | [Alchemy liquidationFills stream](https://www.alchemy.com/docs/chains/websockets/hypercore/streams/liquidation-fills.md), [Allium fills schema](https://docs.allium.so/api/developer/hyperliquid/fills), live check |
| TWAP slices are sent at least every 30 s in roughly equal suborders (±20% when randomized). Each slice carries a `twapId`, and its hash is all zeros. | `execution-algo` style when 50% or more of fills have a `twapId`. A zero hash is not used, because counterparties of TWAP fills share it. | [Hyperliquid order types](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/order-types), [Chainstack userTwapSliceFills](https://docs.chainstack.com/reference/hyperliquid-info-user-twap-slice-fills) |
| Base perp fees are 0.045% taker and 0.015% maker. The top tier is 0.024% taker and 0% maker. Rebates of up to -0.003% go to makers with more than 3% of maker volume. | Negative fee totals are written as "maker rebates". `netEdgeBps` (net PnL over volume, in bps) is compared to a fee scale of a few bps. | [Hyperliquid fees](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/fees) |
| `userFunding` returns hourly payments (`delta.usdc` positive means received), at most 500 rows per call. `portfolio` returns account value history per period (day, week, month, allTime), with points hours apart. `candleSnapshot` returns up to 5,000 candles. | Funding is read for at most 3 pages and marked incomplete when capped. Leverage uses the portfolio history. Momentum uses 1 h candles for at most 3 coins. Total extra calls per run are 1 + 3 + 3. | Info endpoint; live check |

## 2. Holding-horizon archetypes

| Fact | Rule |
|---|---|
| Scalping holds for "a few seconds to a few minutes at most". Day trading closes within the session. Swing trading holds for days to weeks (a typical swing is 3 to 7 days). Position trading holds for weeks to months or years. | The median hold of closed round trips sets the band: **scalper < 15 min ≤ day trader < 24 h ≤ swing < 21 days ≤ position**. Crypto has no session close, so 24 h stands in for "the day". |
| Sources disagree at the edges, especially for swing and position trading. | The band label is "clear" only when **at least 60% of round trips** fall inside the band; otherwise confidence drops one level. The share is returned as `holding.shareInBandPct`. |

Sources: [IG, complete guide to trading styles](https://www.ig.com/en/trading-strategies/the-complete-guide-to-trading-styles-211012), [CMC Markets, types of trading](https://www.cmcmarkets.com/en-gb/trading-strategies/types-of-trading).

When no position goes flat to flat inside the window, the address is labelled **position** (low confidence): its fills
scaled positions held through the window. The old rule called any address with 50 or more fills a day a scalper.
Live, 0x45d2… made 2,822 fills in 30 days while trimming one long position, so that rule was dropped.

## 3. Algorithmic and liquidity-providing archetypes

| Fact | Rule |
|---|---|
| Kirilenko, Kyle, Samadi and Tuzun classify accounts from audit-trail data by how they trade. Intermediaries and HFTs show very high volume and small, mean-reverting inventory. Baron, Brogaard and Kirilenko identify HFTs by high volume, low intraday inventory and low overnight inventory. | **market maker**: at least 70% of notional as maker, at least 100 fills per active day, both sides filled as maker in at least 40% of active coin-hours, and a median hold of at most 6 h when holds can be measured. The clear margin is 1.2x every threshold. Live, two HLP market-making sub-vaults (0x0104…, 0x31ca…) show 74 to 78% maker volume and about 49% two-sided hours. Both are labelled market maker at medium confidence, because maker share is only 1.06 to 1.12x its threshold. |
| A grid bot splits a range into evenly spaced levels with limit orders of one fixed size, then refills a sell one level up after each buy. It runs continuously and does best in ranges. | **grid bot**: at least 10 round trips, at least 60% maker notional, at least 60% of orders repeating the coin's most common size, and hour-of-day entropy of at least 0.85. |
| A recurring buy purchases a fixed amount at fixed intervals and never sells. DCA bots add safety orders as price drops and close at a take-profit. | **accumulator**: at least 8 orders, at least 90% of opened notional on one side, at most 10% closing fills, and regular sizes (repeat share of at least 50%) or a regular schedule (coefficient of variation of order gaps of at most 0.6). |
| Funding arbitrage holds a delta-neutral position, so funding is the main PnL. It only pays when funding stays above costs. | **funding harvester**: complete funding data, at least 24 payments, net funding received greater than or equal to realized trading PnL after fees, a median hold of at least 24 h (or no closed trips), and at most 50 fills per active day. |

Sources: [Kirilenko et al., The Flash Crash (CFTC)](https://www.cftc.gov/idc/groups/public/@economicanalysis/documents/file/oce_flashcrash0314.pdf), [Baron, Brogaard and Kirilenko (Bank of Canada)](https://www.bankofcanada.ca/wp-content/uploads/2012/11/Brogaard-Jonathan.pdf), [Bitsgap, how a grid bot works](https://bitsgap.com/academy/bots/how-a-grid-bot-works), [Binance spot grid FAQ](https://www.binance.com/en/support/faq/d5f441e8ab544a5b98241e00efb3a4ab), [Bitsgap, DCA bot vs recurring buy](https://bitsgap.com/academy/bots/dca-bot-vs-recurring-buy.md), [Kraken, funding rate arbitrage](https://www.kraken.com/learn/futures-trading-funding-rate-arbitrage), [OKX TWAP](https://www.okx.com/help/xiii-time-weighted-average-price-twap).

## 4. Martingale and averaging down

| Fact | Rule |
|---|---|
| Martingale and averaging down lower the break-even price without improving the odds. In a strong trend they run out of capital, and leverage makes it worse. Escalating-size grids are martingale in disguise. | An add counts as "under water" when it fills at least **0.5%** beyond the running average entry (below for longs, above for shorts). An add is a different order from the entry order, so partial fills of one order are not adds. |
| (same) | **martingale** style: at least 10 round trips, at least 30% of them with an under-water add, and a median largest add of at least **1.5x** the first entry (escalating size). With 25% or more under-water trips and no escalation, it becomes the trait "added to losing positions in X% of round trips". |

Sources: [Capital.com, martingale and averaging down](https://capital.com/en-int/analysis/the-martingale-approach-and-averaging-down), [Forex.com, martingale system](https://www.forex.com/en-us/trading-guides/martingale-system-in-investing/), [Wikipedia, risk of ruin](https://en.wikipedia.org/wiki/Risk_of_ruin).

## 5. Momentum vs mean reversion

| Fact | Rule |
|---|---|
| Momentum investors buy past winners and sell past losers; contrarians do the opposite (Grinblatt, Titman and Wermers 1995). Most Finnish household classes trade as contrarians (Grinblatt and Keloharju 2000). | For each position opened in the 3 most-entered coins, the coin's 24 h move before entry is read from 1 h candles. Moves under 0.5% are ignored. With at least 10 entries, 65% or more with the move gives the trait **trend-following** and 35% or less gives **contrarian**. This is a trait, not a style, because three coins are a sample. |

Sources: [Grinblatt, Titman and Wermers (AER 1995)](https://aeaweb.org/journals/aer/misc/grinblatt_dec_1995_aer), [Grinblatt and Keloharju, investor behavior by type](https://beta.aalto.fi/sites/g/files/flghsv161/files/2018-12/investor_behavior_by_types.pdf).

## 6. Performance and risk metrics

| Metric | Definition used | Source |
|---|---|---|
| Profit factor | Gross winning round trips over gross losing round trips, each net of its fees. Above 1 is profitable. | [TradingView, profit factor](https://www.tradingview.com/support/solutions/43000681698-profit-factor/) |
| Payoff ratio | Average win over average loss. Read together with win rate: a high ratio offsets a low win rate. | [TradingView, average profit / average loss](https://il.tradingview.com/support/solutions/43000681719/), [BabyPips, performance metrics](https://www.babypips.com/trading/trading-performance-metrics) |
| Expectancy | Mean net result per round trip, which equals win% × average win - loss% × average loss. | BabyPips |
| Win rate | Share of round trips with net > 0. Closing-fill win rate (`pnl.winRatePct`) is kept for continuity. The narrative uses round trips when there are at least 3. | BabyPips |
| Max drawdown | Largest fall of cumulative realized PnL (closedPnl minus stablecoin fees) from its running peak, which starts at 0. The narrative mentions it only when it is at least 25% of gross realized PnL. | [Wikipedia, drawdown](https://en.wikipedia.org/wiki/Drawdown_(economics)) |
| Losing streak | Longest run of losing round trips by close time. 6 or more gives a trait. | Wikipedia, drawdown (order matters) |
| Fee drag | Fees as a share of gross realized PnL. 50% or more gives a trait. A trait also appears when fees turn a gross gain into a net loss. | Barber and Odean: frequent traders' gross returns match others' but net returns are lower, so the gap is costs. [Trading is hazardous to your wealth](https://faculty.haas.berkeley.edu/odean/papers/returns/returns.html) |
| Concentration | Top coin's share of volume (trait at 60% or more) and the volume Herfindahl index (sum of squared % shares, 0 to 10,000). HHI is reported without a trait. The DOJ's 1,800 "highly concentrated" line is the reading guide. | [DOJ, HHI](https://www.justice.gov/atr/herfindahl-hirschman-index) |
| Leverage | Gross perp notional of the coins traded in the window, divided by total account value from the portfolio history (the larger of the two points around the fill). It is a lower bound. 10x or more gives a trait. | Hyperliquid portfolio endpoint; live check showed points about 16 h apart |
| Liquidations | Own liquidation events, fills and realized PnL on them. This is always the first trait when present. | Section 1 |

## 7. Behavioural red flags

| Fact | Rule |
|---|---|
| The disposition effect: investors realize gains more readily than losses (Odean 1998, on 10,000 brokerage accounts). Professional futures traders also hold losers longer than winners (Locke and Mann). | With at least 5 winning and 5 losing round trips, a loser-to-winner median hold ratio of **1.5 or more** gives "held losing trades X longer". A ratio of 1/1.5 or less gives "closed losing trades faster than winners", the opposite of the bias. |
| Coval and Shumway: CBOT traders with morning losses took more afternoon risk (31.2% vs 27%). Professional stock traders take more risk after losses. | Revenge sizing: for each round trip opened within 24 h of the previous close, compare entry notional after a losing round trip with entry notional after a winning one (medians). A ratio of **1.5 or more**, with at least 5 cases on each side and at least 8 round trips, gives "opened positions Xx larger right after a loss". Time to the next entry after losses and after wins is returned too. |
| Overtrading lowers net returns through costs (Barber and Odean). | Covered by fee drag and the fees-exceed-gains trait, not by a trade-count threshold. |
| Tilt after drawdowns | Not separated from revenge sizing and losing streaks: the fills cannot tell tilt from a planned scale-up. |

Sources: [Odean, Are investors reluctant to realize their losses?](https://faculty.haas.berkeley.edu/odean/papers/disposition/disposition.html), [Locke and Mann, are professional traders too slow to realize their losses? (CFA Institute)](https://rpc.cfainstitute.org/research/financial-analysts-journal/2004/are-professional-traders-too-slow-to-realize-their-losses), [Coval and Shumway, Do behavioral biases affect prices? (RePEc)](https://ideas.repec.org/a/bla/jfinan/v60y2005i1p1-34.html), [CFA digest of Coval and Shumway](https://rpc.cfainstitute.org/research/cfa-digest/2005/11/do-behavioral-biases-affect-prices-digest-summary), [Do losses linger? (Nuffield)](https://www.nuff.ox.ac.uk/Users/MurphyA/Do%20Losses%20Linger.pdf).

## 8. Automation fingerprints

| Fact | Rule |
|---|---|
| Niedermayer et al. (arXiv 2403.19530) found that the most important features for telling Ethereum bots from humans were the hour-of-day entropy of outgoing transactions and "GapBasedSleepiness" (the largest gap in each two-day interval). Higher entropy and less sleep point to a bot. Value features such as round numbers ranked lower. | Hour entropy is computed over orders and normalized by log2(24). The sleep gap is the median, over full two-day stretches with at least 20 orders, of the longest pause including the stretch edges. Entropy ≥ 0.9 with a sleep gap ≤ 3 h gives the trait "traded around the clock, consistent with automation". Entropy ≤ 0.75 or a sleep gap ≥ 6 h gives "consistent with a human schedule". Both need at least 50 orders, 3 active days and 2 days of coverage. |
| Time-of-day signals are weak alone: 24/7 services and humans in odd time zones break them. | These are traits, never a style. Grid bots use entropy only together with maker share and repeated sizes. |
| Client order ids are set by API senders. | 80% or more of orders with a `cloid` gives "consistent with API trading". |
| Round-number **prices** were considered and dropped. Hyperliquid caps prices at 5 significant figures, with fewer for low-priced coins, so the base rate of "round" prices depends on the coin. Round-number **sizes** were dropped for the same reason: partial fills change order sizes. Repeated sizes are kept, and they are robust for grid and DCA bots. | No rule. |

Sources: [Niedermayer et al., Detecting financial bots on the Ethereum blockchain](https://arxiv.org/html/2403.19530v2), [CHEQ, detecting bots with entropy](https://cheq.ai/blog/when-traffic-never-sleeps-detecting-bots-with-entropy/), [Akamai, circadian rhythms and bots](https://www.akamai.com/blog/security/ai-pulse-circadian-rhythms-reveal-ai-bot-behavior).

## 9. Copy traders: not classified

Copy trading mirrors a lead trader through the exchange API or a bot. Followers fill after the leader, with scaled
sizes. Detecting it needs the leader's fills to compare timing and coins, which one address's fills cannot give with a
bounded number of calls. No rule is attempted. ([Cointelegraph, copy trading](https://cointelegraph.com/news/what-is-crypto-copy-trading-and-how-does-it-work), [Bybit, copy trading risks](https://www.bybit.com/en/wiki/article/how-does-copy-trading-work-risks-explained/))

## 10. Sample size and confidence

| Fact | Rule |
|---|---|
| The 95% margin on a win rate is 1.96 × √(p(1-p)/n). At n = 30 and p = 0.5 that is about ±18 points. At n = 100 it is about ±10, and at n = 154 about ±7.7. "30 trades" is a forum convention, not a standard, and detecting a small edge needs hundreds of trades. | Confidence for round-trip styles is **high at 100 or more closed round trips, medium at 30 to 99, low under 30**. Order-based styles (market maker, grid, TWAP, accumulator) use 300 / 50 orders. The funding harvester uses 336 / 72 hourly payments. If thresholds are met by less than 1.2x (or the horizon band holds less than 60% of trips), confidence drops one level. "Undetermined" and "no closed round trip" are always low. |

Sources: [MQL5, error band on your win rate](https://www.mql5.com/en/blogs/post/784056), [MQL5, backtest trade counts and win-rate margin](https://www.mql5.com/en/blogs/post/778319), [NexusFi thread on 30 trades and standard error](https://nexusfi.com/showthread.php?p=480714).

## 11. How the narrative is written

| Fact | Rule |
|---|---|
| ICD 203 asks analysts to state the basis of uncertainty for each judgment, separating likelihood from confidence. Most agencies use three confidence levels (high, moderate, low). | Confidence is one of three levels, named in the narrative together with the sample it rests on ("Medium confidence, from 9,792 orders"). |
| Inference is hedged and does not claim motive. | Style sentences say "is consistent with ...". Traits that infer, such as automation or a human schedule, say "consistent with". Measured facts are stated plainly with their numbers. |
| Analyst profiles are short and factual, with units. | At most 120 words, built from: (1) scope (window, fills, markets, round trips, coverage when capped), (2) style sentence with its evidence, (3) result sentence (realized, net, fees or rebates, win rate, payoff, profit factor), (4) drawdown when material, (5) up to two traits, (6) the confidence sentence and "This describes past fills only and is not advice." When over the limit, traits are dropped first, then the drawdown. |
| (determinism) | Every number is read from a field of the output. A test parses every number in each narrative and finds it among the output's numbers at the same precision. Ties are broken by fixed orders (coin name, hour), and fills are sorted stably by time, so input order does not matter. |

Source: [ODNI, ICD 203 Analytic Standards](https://www.dni.gov/files/documents/ICD/ICD-203.pdf).

## Classification order

The first rule that matches sets the primary style:

1. execution algorithm (TWAP)
2. market maker
3. grid bot
4. accumulator
5. funding harvester
6. martingale
7. holding band (scalper, day, swing or position)
8. no closed round trip → position (low)
9. undetermined

Traits are checked in this fixed order of importance, and the first three that apply are kept:

1. liquidated
2. sizes up after losses
3. adds to losers
4. holds losers longer, or cuts losers fast
5. fees exceed gains, or heavy fee drag
6. high leverage
7. small wins and large losses, or few large wins
8. losing streak
9. mostly maker, or mostly taker
10. concentrated
11. trend-following, or contrarian
12. automated, or daily schedule
13. earns or pays funding

A trait that repeats the primary style is skipped, for example "adds to losers" under martingale or "mostly maker" under market maker.

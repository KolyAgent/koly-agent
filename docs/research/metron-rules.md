# Metron market and account skills: research behind the rules

This note covers `metron/book-depth`, `metron/funding-board`, `metron/account-book`, `metron/liq-distance` and
`metron/validator-board`, plus Pheme's `crowd-vs-book` reading and the spot market-cap fix in `pheme/markets.ts`. All of
them are fixed rules with no language model. Thresholds live in code as `BOOK_RULES` (book-depth.ts),
`FUNDING_RULES` (funding-board.ts), `ACCOUNT_RULES` (account-book.ts), `LIQ_RULES` (liq-distance.ts),
`STAKING_RULES` (validator-board.ts) and `THRESHOLDS` (pheme/crowd-vs-book.ts), and every answer returns its
thresholds. Change a value there and here together.

Researched 2026-12-15. Hyperliquid response shapes and the calibration numbers were read live from
`https://api.hyperliquid.xyz/info` the same day.

**[R]** means the fact or number comes from a cited source. **[J]** means it is our judgment, usually a class edge
picked against live data. Numbers in brackets such as [3] refer to the source list at the end.

## Readings (all five skills and crowd-vs-book)

Every answer has an always-present `reading` of one to three sentences. The templates follow the same rules as
trader-style's narrative and Pheme's brief (see `trader-style-rules.md` and `pheme-rules.md`):

- **[R]** Facts are stated plainly and inferences are hedged once ("consistent with", "suggests", "has more often
  come before"). There are no advice verbs and no projections (FINRA 2210 fair-and-balanced; Manchester Academic
  Phrasebank; both cited in `pheme-rules.md`).
- **[J]** Every number in a reading is a field of the same answer, at the reading's displayed precision. Thresholds
  that a reading quotes ("liquidation starts at 100%") are returned in `thresholds`. Tests parse every number out of
  each reading and match it against the answer's numeric fields (`assertNumbersTrace` in
  `packages/skills/test/metron-fakes.ts`); the live e2e scripts run the same check.
- **[J]** The same input always gives the same text: no randomness, no clock in the wording, no model.

## 1. Order book liquidity (`book-depth`)

| Fact | Rule or threshold it drives | |
|---|---|---|
| Kyle's dimensions of liquidity are tightness (spread), depth (size at or near the touch) and resiliency. Breadth (small impact of large orders) and immediacy are often added [12][13]. | The answer is organized by these: `spreadClass`, `depthClass`, and the cost of an order (`costClass`). Resiliency needs a time series, so it is not measured. | [R] |
| Effective spread is twice the distance from the trade price to the mid, and relative spread is scaled by the mid. Both are quoted in basis points [13]. | Slippage is measured against the mid in bps, as before. | [R] |
| Kaiko measures depth as the resting size within a percentage of mid. 0.1% and 1% are its most-used bands, and 1% depth is the standard cross-venue liquidity figure [14][15]. Altcoins show much higher slippage than BTC on nearly every venue, and slippage can triple within hours in a sell-off [14]. | Depth is classed on the **thinner side within 1% of mid**, in USD. The thinner side is used because a market order only meets one side, and a lopsided book is only as deep as its thin side. | [R] |
| Live Hyperliquid books on 2026-12-15 (thinner side within 1%, spread): BTC $116M and 0.21 bps; HYPE $7.4M and 0.16 bps; DOGE $3.9M and 0.64 bps; WIF $218k and 4.6 bps; MOVE $17k and 13.9 bps. A $100k market order cost 0.1 bps on BTC, about 2 to 5 bps on HYPE and DOGE, 28 to 35 bps on WIF and over 450 bps on MOVE. | Depth classes: **deep ≥ $5M, moderate ≥ $500k, thin ≥ $50k, very thin below**. Spread classes: **tight ≤ 2 bps, normal ≤ 10, wide ≤ 50, very wide above**. Cost classes for the walked order: **low ≤ 5 bps, moderate ≤ 25, high ≤ 100, severe above or unfillable**. These edges put the five live books in different, sensible classes. | [J], calibrated on live data |
| The square-root law: the average impact of a metaorder of size Q is about Y·σ·√(Q/V), with Y of order one. It is concave because liquidity near the price is thin (a V-shaped latent book) [10][11]. | The cost of an order is **walked on the real visible book**, not extrapolated linearly from depth. The square-root law describes orders split over time, while book-depth prices an immediate market order, so the two are not mixed. The reading always says "before fees". | [R] |
| Order-flow imbalance at the best quotes explains short-interval price changes linearly, with a slope inversely proportional to depth [32]. Queue imbalance at the touch predicts the direction of the **next** mid-price move, strongly for large-tick stocks and moderately for small-tick ones [8]. Multi-level imbalance adds explanatory power, and its forecasting power is short-term and decays fast [9]. | Two imbalances are returned: `touchImbalance` (best bid vs best ask queue, in coins) and `imbalance1Pct`. The lean uses the 1% band (**lean at abs(imbalance) ≥ 0.25, strong at ≥ 0.5**, flag `one_sided_depth`). The reading always adds that imbalance "has been linked to the next few price ticks, not to direction over hours". | [R] for the hedge; [J] for 0.25 and 0.5 |
| The CFTC lists "submitting or cancelling multiple bids or offers to create an appearance of false market depth" as spoofing. Intent decides it, and good-faith cancellations are not spoofing [16]. Layering is a series of non-bona-fide orders on one side at increasing distances from the touch. It shows up as large orders away from the touch that are pulled once the other side trades [17]. | A **wall** is one full-precision level holding **at least 5× the side's median level and at least 25% of the side's visible notional**, reported with its distance in bps and its order count (`n` from l2Book: a wall from 1 or 2 orders is one actor). A **stack** is at least **3 levels of 3× the median on one side and none on the other**. The reading says a snapshot "cannot tell resting interest from an order that may be pulled" and calls a stack "consistent with layering", never proof. | [R] for the signs and the hedge; [J] for 5×, 25%, 3×3 |
| Hyperliquid's l2Book shows at most 20 levels per side, and aggregated books show each bucket at its worst price (live check). | Walls are read from the full-precision book only. Band depth from aggregated books stays a floor, as before. | [R] (live) |

## 2. Funding (`funding-board`)

| Fact | Rule or threshold it drives | |
|---|---|---|
| Hyperliquid computes an 8-hour rate F = average premium + clamp(interest − premium, −0.05%, +0.05%) and pays 1/8 of it every hour. The interest rate is 0.01% per 8 hours (0.00125% an hour, "11.6% APR paid to short", which is the compounded figure). The premium uses impact prices sampled every 5 s and averaged over the hour. Funding is **capped at 0.5% an hour** [1]. The impact notional is $20,000 for BTC and ETH and $6,000 for other assets [5]. | `baselineHourly` 0.0000125, `baselineAprPct` 10.95 (simple, hourly × 8,760), `capHourly` 0.005. A row exactly at the interest rate is regime `baseline`. `vsBaselineAprPct` is the departure from it. The `at_cap` flag fires at the cap. The live docs say 0.5%/hour. Several third-party guides still repeat an older 4%/hour, so the docs page was read raw to confirm. | [R] |
| Because the hourly rate averages the premium over the hour, a current premium on the other side of the interest rate pulls the next prints toward it [1]. | Flag `premium_against_rate` when the current premium is **at least 0.05%** of oracle and its sign is opposite to the rate's departure from the baseline. 0.05% is the clamp width. | [R] for the mechanism; [J] for using the clamp width |
| Venues pay funding every 1 h, 4 h or 8 h. Rates must be put on one basis before comparing: hourly × 8,760 or 8-hour × 1,095. A 0.01% hourly rate is 87.6% a year, while a 0.01% 8-hour rate is 10.95% [21][22]. | A note gives the conversion. Annualized figures stay simple (not compounded), as in Pheme. | [R] |
| Cash-and-carry and funding arbitrage pair the perp with an opposite spot (or other-venue) leg. Funding is the P&L, and fees on both legs, basis moves and margin calls are the costs. Judge the trade on daily dollars against costs, not on the annualized figure [21]. Modelled round-trip costs of $60 to $220 per $10k side take days of a 20 bps spread to recover, and only 40% of top cross-venue opportunities were profitable after costs [20]. Hyperliquid base fees: perp taker 0.045%, spot taker 0.070% [6]. | `longPaysPer10kUsdPerDay` (the daily dollar figure) and `carryBreakEvenHours` = **0.23% / abs(hourly rate)**, where 0.23% is the base-tier taker fee for opening and closing a perp leg (2 × 0.045%) and a spot hedge (2 × 0.07%). The note says it ignores basis moves and borrowing. | [R] for fees; [J] for using base-tier taker fees |
| Perpetual-to-spot deviations are large, co-move across coins and shrink over time, and arbitrage earns high Sharpe ratios [19]. High crypto carry (up to 60% a year) predicts future crashes, because carry reflects leveraged retail demand and scarce arbitrage capital [18]. Funding spreads are highly persistent over hours (AR(1) 0.966 to 0.998), and only actively arbitraged ETH mean-reverts within about 20 minutes [20]. | Regimes (annualized): **extreme ≥ 100%, high ≥ 50%, elevated ≥ 20%, near baseline 0 to 20%, negative below 0, deep negative ≤ −20%, extreme negative ≤ −100%**. The 20% and 50% edges are Pheme's book-lean edges (`pheme-rules.md`), so the two agents read funding alike. For high and extreme rates the reading says the yearly figure "assumes the rate holds, which rates this far from the baseline rarely do". It persists for hours, not years. | [R] for persistence and crash risk; [J] for 100% |
| Small markets: funding is set by few positions. | Flag `small_open_interest` under **$5M** of open interest, matching Pheme's `heldMinOiUsd`. | [J] |

## 3. Account risk (`account-book`, `liq-distance`)

| Fact | Rule or threshold it drives | |
|---|---|---|
| Cross positions are liquidated when account value (with unrealized PnL) falls below maintenance margin × open notional. Maintenance margin is half of the initial margin at max leverage: 1.25% (40×) to 16.7% (3×) [2][3]. Tiers raise it for large positions, with a deduction that keeps it continuous (BTC: 40× up to $150M, 20× above) [4]. | `maintenanceRatioPct` = maintenance margin / cross account value. **Liquidation at 100%**. `liquidationBufferUsd` = value − maintenance margin. | [R] |
| A liquidation first sends market orders to the book. Positions above **$100k** are liquidated **20% at a time**, with a 30-second cooldown. If equity falls below **2/3 of maintenance margin**, the backstop liquidator vault (part of HLP) takes the positions and the maintenance margin is not returned. Isolated liquidations leave cross margin untouched [2]. | `backstopRatioPct` **150** (1 / (2/3)). A `partialLiquidation` boolean per position, and a sentence in the near-liquidation flag and the reading for positions above $100k. Notes explain the backstop. | [R] |
| Binance liquidates at a margin ratio (maintenance / margin balance) of 100% and recommends keeping it below 80% [23]. | Maintenance ratio **watch / warning at 50%** and **danger at 80%** (unchanged; now documented). | [R] for 80% and 100%; [J] for 50% |
| At account leverage L, an adverse move of about 1/L minus the maintenance rate liquidates a cross book. At 10× on a 40× market that is about 8.75% [2][3]. | `HIGH_CROSS_LEVERAGE` 10× and the 10% near-liquidation line belong together: past 10× the account sits inside the near-liquidation zone for most markets. | [R] derivation; [J] the 10× line |
| Wealth managers treat one holding of 5% or more as concentrated and 10% or more as needing action [24]. Leveraged perp books are not long-only portfolios, so the useful questions are whether one coin dominates the risk and whether the book is hedged. The DOJ HHI scale (0 to 10,000) measures concentration ([27], as in trader-style). | `exposure`: gross, long, short, net, `netToGrossPct`, `accountLeverage`, the top position's share and the HHI. With two or more positions, flag `concentrated_book` (info) when one coin is **≥ 60%** of gross notional, the same line trader-style uses, and `one_way_book` (info) when net is **≥ 90%** of gross. | [R] for the measures; [J] for 60% and 90% |
| Volatility over n days scales as √n under independent returns, which is the RiskMetrics convention. With fat tails and volatility clustering the rule can under- or overstate risk [25][26]. | `liq-distance` reads 30 daily candles for at most the **5 positions nearest liquidation** (5 extra calls at most), computes the standard deviation of daily log returns, and reports `distanceInDailyMoves`. `reachableWithin` is "a day" (≤ 1σ), "a week" (≤ √7σ), "a month" (≤ √30σ) or "beyond a month". The reading adds the fat-tail caveat when the distance is beyond a month. The none/watch/danger level is unchanged and still follows the caller's threshold. | [R] for √t and its limit; [J] for 30 days, 10 returns minimum and 5 coins |
| The overall risk level of an account. | `riskLevel`: **high** with any danger flag, **elevated** with any warning, otherwise **normal**. Info flags (book shape, large stake share) never raise it. | [J] |

## 4. HYPE staking (`validator-board`)

| Fact | Rule or threshold it drives | |
|---|---|---|
| A validator needs **10,000 HYPE of self-delegation**, locked for a year. Below it, the validator goes undelegate-only and new delegations are disabled [7]. Self-delegation can be read live: `delegations` for the validator's own address lists its delegation to itself (Hypurrscanning 10,403.6, Nansen x HypurrCollective 10,378.3 on 2026-12-15). | For at most **5** of the delegator's non-dust, known validators, `validatorSelfDelegationHype` is read, with flag `delegated_to_low_self_delegation` (warning) under 10,000. | [R]; [J] for the 5-read cap |
| Commission "cannot be increased unless the new commission is less than or equal to 1%" [7]. On Cosmos chains, `max_rate` and `max_change_rate` cap the same risk [29]. Solana Compass counted 78 commission rises in 100 epochs and treats steady fees as a good sign [28]. | A note says a Hyperliquid validator's commission is a ceiling above 1%, so a hike after delegating is not possible there. The high-commission flag (default 10%) stays a caller threshold. | [R] |
| Jailing is a liveness penalty voted by peers (more than 2/3 of stake). A jailed validator earns its delegators nothing. There is no automatic slashing [7]. | Jailed is a **danger** flag and inactive a **warning**, unchanged. A note states there is no slashing. | [R] |
| Delegations lock for **1 day**. Leaving staking takes a **7-day queue**, with at most **5 pending withdrawals** per address. Rewards accrue every minute, are paid daily, are redelegated (compounding), and are based on the minimum balance in each ~90-minute epoch [7]. | Flag `withdrawal_queue_full` (info) at 5 pending withdrawals. `lockedCount` counts locked delegations. These numbers are returned in `thresholds`. | [R] |
| The reward rate is inversely proportional to the square root of total stake, about 2.37% a year at 400M HYPE [7]. Live: 435.08M HYPE staked, zero-commission validators predicted 2.248% (the doc's approximation gives 2.272%). `predictedApr` equals the zero-commission rate × (1 − commission) (live check, as before). | `rewards.grossWeekAprPct` is the median of active validators' predictedApr / (1 − commission), and `rewards.bestActiveWeekAprPct` is the best delegator rate. The reading compares the delegator's weighted rate with the best one. Metron still does not compute APR itself. | [R] |
| Consensus needs more than 2/3 of stake, so validators holding more than 1/3 together can halt it. The **Nakamoto coefficient** counts the fewest validators that do [7][28]. Live: 35 validators, 27 active, 6 jailed, and the three Hyper Foundation nodes (12.4%, 12.0%, 11.8%) alone exceed a third, so the coefficient is 3. Stake concentration is a network risk, and practitioner guides flag validators above about 10% of stake [28]. | `concentration`: `nakamotoCoefficient`, top-1 and top-3 shares, and a count of validators at ≥ 10%. Flag `large_stake_share` (info, not counted in `counts.flagged`) at **≥ 10%** of all stake. | [R] for the definition; [J] for 10% |
| Uptime: Solana Compass calls a healthy skip rate "well under 1%", and an offline validator earns nothing [28]. | The 99% uptime floor (day or week window) stays the default. | [R] |

## 5. Pheme: crowd-vs-book reading

`readBook`, `crowdStance` and the labels are unchanged (see `pheme-rules.md` §1 and §2). The fixed one-line readings
became templates of two or three sentences:

1. **Facts:** the crowd (mood score and authors, or "too few to read" with the 5-author minimum), then funding
   against the 10.95% baseline. The premium is added when abs(premium) ≥ 0.10% and held open interest when OI is at
   least 3× volume. **[R]** Those are Pheme's existing thresholds.
2. **One hedged inference per label.** For crowded-long, high funding with rising OI was followed by a higher BTC
   price only 28% of the time ([8] in `pheme-rules.md`), and high carry predicts crashes [18]: "in past data high
   funding has more often come before pullbacks than before further gains". For crowded-short, shorts forced to cover
   must buy (squeeze). For divergences, "suggests the optimism is not shared by positioning or has not reached it
   yet". Mood is never used as a direction call. **[R]**
3. **What would end it** (crowded and divergent labels only): funding back across the 50% / −20% strong edges, or
   back into the 0 to 20% band. Funding resets every hour [1]. **[R]** for the hourly reset; **[J]** for the wording.

## 6. Pheme: spot market cap for Unit tokens (bug fix)

**Bug.** `parseSpot` multiplied Hyperliquid's `circulatingSupply` by the spot price. For Unit bridge tokens that supply
is not coins in circulation. Live, `tokenDetails` for UBTC shows `maxSupply` 21,000,000, a genesis balance of
21,000,000 to Unit's deployer `0xf036…6155`, and `circulatingSupply` 20,999,999.9966. Only about 562 UBTC sit at the
EVM system address, and the deployer itself holds 1.1. Hyperliquid counts the whole genesis mint as circulating, while
only bridged-in BTC is backed. So UBTC × $46,481 gave a "market cap" of about $976B, larger than all bitcoin. UETH
(100M supply, $143.6B), USOL (500M, $28.3B) and UWLD ($16B with zero volume) had the same problem. USDT0 reports
184,467,440,737 (2^64 / 10^8), a placeholder.

**Fix** (`marketCapOf` in `pheme/markets.ts`; `coin-brief` passes the fields through and adds the note to `notes`):
`marketCapUsd` is now given only when the supply means circulation and the price is real. Otherwise it is `null`, with
a plain `marketCapNote`. A new `marketCapBasis: "hyperliquid-circulating-supply"` labels what the figure is when it
is given. It is withheld for:
- Unit bridge tokens (`fullName` starting "Unit "). The real figure is the bridged amount, which the public API does
  not give, so it is dropped rather than guessed. **[R]** (live).
- Supplies at or above 99% of 2^64 / 10^weiDecimals (placeholders). **[R]** (live).
- Pairs that traded under **$1,000** in 24 h, because an idle book can show any price (UBTC/USDH printed $76,644 with
  zero volume). **[J]** for $1,000.

`circulatingSupply` is still returned raw. The brief's narration already skips a null market cap. HYPE keeps its
figure: 300.6M circulating × price, from Hyperliquid's own supply, which excludes non-circulating balances.

## Sources

1. Hyperliquid Docs, Funding (raw page read to confirm the 0.5%/hour cap): https://hyperliquid.gitbook.io/hyperliquid-docs/trading/funding
2. Hyperliquid Docs, Liquidations: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/liquidations
3. Hyperliquid Docs, Margining: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/margining
4. Hyperliquid Docs, Margin tiers: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/margin-tiers
5. Hyperliquid Docs, Contract specifications: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/contract-specifications
6. Hyperliquid Docs, Fees: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/fees
7. Hyperliquid Docs, Staking: https://hyperliquid.gitbook.io/hyperliquid-docs/hypercore/staking
8. Gould & Bonart, Queue imbalance as a one-tick-ahead price predictor in a limit order book (arXiv 1512.03492): https://arxiv.org/abs/1512.03492
9. Cont, Cucuringu & Zhang, Cross-impact of order flow imbalance in equity markets (arXiv 2112.13213): https://arxiv.org/abs/2112.13213
10. Tóth, Lempérière, Deremble, de Lataillade, Kockelkoren & Bouchaud, Anomalous price impact and the critical nature of liquidity in financial markets, Phys. Rev. X 1 (2011): https://arxiv.org/abs/1105.1694
11. Tóth, Eisler & Bouchaud, The square-root impact law also holds for option markets (search summary): https://arxiv.org/pdf/1602.03043
12. Limit-order book resiliency after effective market orders: spread, depth and intensity (Kyle's dimensions; search summary): https://arxiv.org/pdf/1602.00731
13. SEC, Small-cap liquidity (effective and relative spread definitions; search summary): https://www.sec.gov/marketstructure/research/small_cap_liquidity.pdf
14. Kaiko, Moving markets: liquidity and large sell orders: https://www.kaiko.com/resources/moving-markets-liquidity-and-large-sell-orders
15. Kaiko order-book depth definitions (0.1% to 10% bands; search summary): https://research.kaiko.com/insights/centralized-exchange-liquidity
16. CFTC, Antidisruptive practices authority, interpretive guidance (78 FR 31890, 2013): https://www.cftc.gov/LawRegulation/FederalRegister/finalrules/2013-12365.html
17. Morgan Lewis, FX market-maker spoofing order (layering pattern, LSE notice; search summary): https://www.morganlewis.com/-/media/files/publication/outside-publication/article/fx-mm-spoofing-order-22dec15.pdf
18. Schmeling, Schrimpf & Todorov, Crypto carry, BIS Working Paper 1087: https://www.bis.org/publ/work1087.htm
19. He, Manela, Ross & von Wachter, Fundamentals of perpetual futures (arXiv 2212.06888): https://arxiv.org/abs/2212.06888
20. Funding-rate dynamics and cross-venue arbitrage across CEX and DEX, Mathematics 14(2) 346 (MDPI, 2026): https://www.mdpi.com/2227-7390/14/2/346
21. Kraken Learn, Funding rate arbitrage (search summary; the page refused the automated read): https://www.kraken.com/learn/futures-trading-funding-rate-arbitrage
22. Dwellir, Hyperliquid funding rates (annualizing hourly vs 8-hour rates; search summary): https://www.dwellir.com/guides/hyperliquid-funding-rates
23. Binance, Futures liquidation protocols (margin ratio, 80% recommendation; search summary): https://www.binance.com/en/support/faq/360033525271
24. Fidelity, Concentrated positions (5% and 10% lines; search summary): https://www.fidelity.com/learning-center/trading-investing/too-much-one-investment
25. Danielsson & Zigrand, On time-scaling of risk and the square-root-of-time rule (LSE FMG DP 439): https://eprints.lse.ac.uk/24827/1/dp439.pdf
26. Cameron, Gulati & Lin, Scaling by the square-root-of-time rule: an empirical investigation (Journal of Risk; search summary): https://www.risk.net/journal-of-risk/2475516/scaling-by-the-square-root-of-time-rule-an-empirical-investigation-using-five-market-indexes
27. U.S. DOJ, Herfindahl-Hirschman Index: https://www.justice.gov/atr/herfindahl-hirschman-index
28. Solana Compass, How to choose a Solana validator (commission changes, uptime, concentration, Nakamoto coefficient): https://solanacompass.com/staking/how-to-choose-a-solana-validator
29. Cosmos SDK x/staking (commission `max_rate` and `max_change_rate`; search summary): https://pkg.go.dev/cosmossdk.io/x/staking
30. Chainstack, Hyperliquid info `validatorSummaries` reference: https://docs.chainstack.com/reference/hyperliquid-info-validator-summaries
31. Hyperliquid info API, read live on 2026-12-15 (`l2Book`, `validatorSummaries`, `delegations`, `tokenDetails`, `spotClearinghouseState`, `spotMetaAndAssetCtxs`): https://api.hyperliquid.xyz/info
32. Cont, Kukanov & Stoikov, The price impact of order book events, Journal of Financial Econometrics 12(1) (arXiv 1011.6402): https://arxiv.org/abs/1011.6402

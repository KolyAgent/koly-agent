# Phylax rules: research notes

What real incidents and published rules say Phylax should catch, and the threshold each fact drives. Compiled
2026-12-15. Every Phylax rule is deterministic; no language model is involved.

Legend: **[R]** threshold or rule taken from a source; **[J]** Phylax's own judgment (the source gives context but
no number, or the number is calibrated by Phylax). Rule ids are the `rule` / `check` values in the skill output.

## 1. Signature and transaction phishing (sign-guard)

| Fact | Source | Drives |
|---|---|---|
| 2024: $494M drained by wallet drainers (332k addresses). Of the 30 cases over $1M: Permit 56.7%, setOwner 31.9%, transfer 4.5%, increaseAllowance 3.5%. Largest case: $55.48M DAI via a DSProxy `setOwner`. | [S1] | `offchain-permit`; `setOwner`/`changeOwner` decoded as `admin-action`, plus `owner-to-other` when the new owner is not the signer **[R: the pattern; weights J]** |
| 2025: losses fell 83% to $83.85M (106k victims); Permit/Permit2 the largest large-case category ($8.72M, 3 cases); EIP-7702 batch signatures appeared after Pectra ($2.54M in large cases). Jan 2026: permit + increaseAllowance case of ~$3.02M. | [S2], [S3] | `increase-allowance`; `eip7702-delegation` |
| Drainers use CREATE2 to sign approvals to addresses with no code yet, so the spender has no history; Inferno Drainer uses single-use contracts. | [S4], [S5] | `approval-to-wallet` also fires for a spender with **no code** (not yet deployed) **[R]** |
| Rabby blocks approvals whose spender is an EOA, has $0 "trust value", or was deployed < 3 days ago. | [S6] | `approval-to-wallet` **[R]**. Deploy age needs an indexer: not implemented (limit). |
| Standard ERC-20 approvals and setApprovalForAll never expire; signing fake 0 ETH marketplace listings is a common scam. | [S7] | `unlimited-approval`, `approve-all`, Seaport/Blur rules |
| `increaseAllowance` is non-standard and was removed from OpenZeppelin Contracts 5.0. | [S8] | `increase-allowance` weight 15 **[J]** |
| Permit2 AllowanceTransfer: `amount` uint160, `expiration` uint48, **expiration 0 = expires at `block.timestamp`**, `sigDeadline` on the signature. Uniswap's own front end signs allowances for **30 days** and sigDeadline **30 minutes**. | [S9], [S10], [S11] | `long-deadline` / `long-allowance` fire above **30 days** **[R: Uniswap default]**; expiration 0 reported as "only in the block it is used" **[R]** |
| Permit2 SignatureTransfer: whoever holds the signature can pull the tokens; `deadline`, unordered nonces. | [S10] | `signature-transfer` |
| A drainer passed `verifyingContract` as a **decimal number**; wallets normalised it to the same address but showed a number, bypassing alerts. | [S12] | `numeric-address` weight 60: any address field given as a number is decoded and flagged **[R: pattern; weight J]** |
| EIP-712: wallets should refuse when `chainId` does not match the active chain; `verifyingContract` may be used for phishing checks; no built-in replay protection. | [S13] | `wrong-chain` raised from 25 to 40 (review on its own) **[R: "refuse"; weight J]**; `no-chain-id`; `permit-domain-not-token` (verifyingContract has no code on the chain) **[J]** |
| Seaport: `consideration` alone sets the price; empty or zero consideration = free listing; "0 or 1 wei" consideration is the drainer tell; ERC-20s can be listed too. A single bulk signature listed all of Kevin Rose's approved NFTs (> $1.1M). MetaMask documents fake-Blur "Root" bulk signatures that let attackers take all NFTs. | [S14], [S15], [S16] | `seaport-free-listing` (payment to the offerer ≤ **1000 base units** counts as nothing **[J]**), `seaport-bulk-listing`, `blur-bulk-root`, `blur-free-listing` |
| EIP-7702: a signed tuple (chain_id, address, nonce) sets the EOA's code; chain_id 0 is valid on every chain; delegating to 0x0 clears the code; a weak delegate gives near-complete control. ethereum.org: wallets should use an allow-list, never delegate to a proxy, and chain_id 0 puts the account at risk on all chains. | [S17], [S18] | `eip7702-delegation` 50, `delegation-all-chains` 40, `delegation-to-proxy` 40 (EIP-1967 slot or EIP-1167 bytecode), `delegation-to-empty` 60, `revoke-delegation` (no signal) **[R: patterns; weights J]** |
| Wintermute: > 97% of early 7702 delegations pointed at copies of one sweeper ("CrimeEnjoyor") that forwards incoming ETH; USENIX'26 measurement: > 63% of 7702 authorisations malicious; arXiv: one phishing tuple gives durable, remotely triggerable takeover. | [S19], [S20], [S21] | Base weight of `eip7702-delegation` (review even for an unknown "good" delegate) and `delegated-wallet` in recipient-check **[J]** |
| Bybit ($1.5B, Feb 2025): signers approved a Safe transaction with `operation = 1` (delegatecall) to an attacker contract that rewrote the Safe's implementation slot. 0xhabitat (2021): delegatecall to a fake, verified "MultiSend"; Gnosis advises checking the MultiSend target whenever delegatecall is used. Request Finance (2025): a USDC approval hidden in a Safe batch, $3.05M. | [S22], [S23], [S24] | `safe-delegatecall` 85 unless the target is a canonical Safe MultiSend / MultiSendCallOnly / SignMessageLib (addresses from safe-deployments, all deployed on chains 999 and 99901 [S25]); Safe `execTransaction`, `SafeTx` typed data and `multiSend` batches are decoded **[R: pattern; weight J]** |
| Fake "claim" / airdrop sites push a payable claim. | [S5], [S26] | `payable-claim` 30: native value sent with an argument-less `claim()`-family or `SecurityUpdate()` call to an unknown contract **[J]**. Narrow on purpose (some real claims take a fee). |

## 2. Address poisoning (recipient-check)

| Fact | Source | Drives |
|---|---|---|
| CMU (USENIX Security '25): 270M poisoning attempts on Ethereum/BSC, 17M victims, 6,633 successful transfers, $83.8M lost. A lookalike is flagged when it matches **≥ 3 leading and ≥ 4 trailing hex characters**; testing (3,3) added only 0.36%. Most groups reach up to 14 matched digits, one GPU group 20. Wallets showed only the first and last 3–5 characters, explorers 6–7. Attacks follow the victim's transfer within ~20 minutes; tiny (< $10), zero-value `transferFrom` and counterfeit-token transfers seed the history. | [S27] | `address-poisoning`: poisoned when head ≥ 3 and tail ≥ 3 and head + tail ≥ 7 (covers the paper's (3,4) and its mirror) **[R]**. Random chance of such a match is ≤ 16^-7 ≈ 3.7e-9, so false positives are negligible. Matches ≥ 10 digits are reported as "vanity-grade" **[J]**. |
| Elliptic: zero-value, dust and fake-token transfers are the three seeding methods; fake tokens now most common. | [S28] | Reading tells the payer never to copy from history |
| HyperCore token system addresses are `0x20` followed by zeros and the big-endian token index; HYPE's is 0x2222…2222. Sending to them bridges to the sender's own HyperCore balance; "there are currently no checks … be careful". | [S29] | `system-address` for both forms **[R]** |
| Vault lock-ups: HLP 4 days, user vaults 1 day. | [S30] | Detail of `hypercore-vault` **[R]** |

## 3. Hyperliquid rules (order-check, agent-keys, sign-guard)

| Fact | Source | Drives |
|---|---|---|
| Prices: ≤ 5 significant figures and ≤ MAX_DECIMALS − szDecimals decimals (6 perps, 8 spot); integers always allowed. Sizes: szDecimals. | [S31] | `price-tick`, `size-precision` **[R]** (unchanged) |
| Error list: MinTradeNtl "$10", MinTradeSpotNtl "10 {quote}", ReduceOnly, BadAloPx, IocCancel, Oracle "Order price too far from oracle" (no number published), OI-cap errors, PerpMaxPosition (margin tier). | [S32] | `min-value` **[R]**; `oracle-distance` stays a warning **[J]**: Hyperliquid publishes no band |
| Maximum market order value: **$30M** if max leverage ≥ 25, **$5M** for [20, 25), **$2M** for [10, 20), else **$500k**; maximum limit order value is **10×** that. | [S33] | New `max-order-value` reject (main-dex perps) **[R]** |
| TWAP suborders cap slippage at **3%**; TP/SL market orders use a **10%** slippage tolerance. | [S34], [S35] | `price-distance` aggressive warn 3% / reject 10% now cited to these **[R: Hyperliquid's own tolerances]**. Market-order `slippage` warn 1% / reject 5% stay **[J]** (stricter than the exchange on purpose). Passive 30% and 5× "decimal slip" stay **[J]**. |
| Mark price is a median of oracle+EMA, book, and external perps; liquidations use mark. HIP-3 marks clamped to 1% per update and 10× start of day. | [S36], [S37] | New `mark-oracle-gap` **[J]**: warn at ≥ 2% on the main dex. Calibrated live on 2026-12-15: across 179 main-dex perps the gap was p50 0.11%, p99 0.42%, max 0.55%. On builder dexes gaps up to 5% occurred in normal trading (equities off-hours), so there it is info only. |
| JELLY (Mar 2025, HLP took a ~$12M unrealised loss, market delisted and settled at $0.0095), POPCAT (Nov 2025, ~$20M buy wall pulled, HLP −$4.9M), XPL pre-market (Aug 2025, 2.5× spike in thin book, hyperp price then capped at 10× 8h EMA). All thin, manipulable books. | [S38], [S39], [S40], [S41] | New `thin-market` warn when the order is ≥ 10% of the market's 24h volume **[J]**. Live median main-dex 24h volume was $244k and 126 of 179 markets were under $1M, so an absolute volume floor would be noise and was not added. |
| HIP-3: the deployer sets the oracle and can `haltTrading`, which cancels orders and settles positions at mark; 500k HYPE stake, slashable. | [S42], [S37] | New `builder-dex` info finding **[R]** |
| Maintenance margin = half the initial margin at max leverage (1.25% at 40×, 16.7% at 3×). | [S43], [S44] | New `liquidation-estimate` info: a fresh isolated position at leverage L is liquidated after a move of about 1/L − 1/(2·maxLev) **[R: formula; simplification J]** |
| Open orders: default limit 1000, +1 per $5M volume, max 5000; with ≥ 1000 open orders, **reduce-only and trigger orders are rejected**. Address rate limit: 1 request per 1 USDC traded + 10,000 buffer; when exceeded, one request per 10 s. | [S45] | New `open-orders` (reject for reduce-only at ≥ 1000; warn at the volume-based cap) and `rate-limit` (warn) **[R]**, read from `openOrders` and `userRateLimit` |
| API wallets: 1 unnamed + up to 3 named per account, +2 named per sub-account; `valid_until` appended to the name, **at most 180 days**; new unnamed/same-name approval deregisters the old one; deregistered, expired, or unfunded-account agents can be pruned, after which **previously signed actions can be replayed**; never reuse an agent address. | [S46], [S47] | `long-lived` (> 180 days) **[R]**; sign-guard parses `valid_until` (`agent-expiry-too-long` above 180 days, `agent-no-expiry` when missing); `approve-agent` no longer fires for a zero-address (revoke) approval; agent-keys `expired` and new `unfunded-account` flags warn about replay **[R]**. `many-agents` stays at > 5 **[J]**: above the 4 slots one account can hold, so it means sub-account agents too. |
| Builder fees: at most **0.1% perps, 1% spot**; units tenths of a bp; must be approved by the main wallet; at most **10** active approvals. | [S48] | `high-builder-fee` (> 0.1%) **[R]**, new `builder-fee-over-cap` (> 1%, Hyperliquid rejects it) **[R]**, a 0% approval decoded as a revoke, agent-keys `builder-cap` info at 10 **[R]** |
| Multi-sig: after `ConvertToMultiSigUser` every HyperCore action must go through the signers; at most 10 signers; the HyperEVM account stays controlled by the original key. | [S49] | `convert-to-multisig` detail; agent-keys `multi-sig` detail and `multisig-single-signer` info for threshold 1 **[R facts; J level]** |
| User-signed actions: `sendAsset`, `sendToEvmWithData` (destination chain + calldata), `usdSend`, `spotSend`, `withdraw3`, `usdClassTransfer`, `cDeposit`, `cWithdraw`, `tokenDelegate`, `approveAgent`, `approveBuilderFee`, `userDexAbstraction`, `userSetAbstraction`; all signed under domain `HyperliquidSignTransaction` with a zero verifyingContract. Trading actions are L1 "Agent" hashes. | [S50] | Decoders for `SendToEvmWithData` (`send-with-calldata` 25 when it carries call data **[J]**), `CWithdraw`, `CDeposit`, abstraction changes; `hyperliquid-domain-mismatch` when the domain claims Hyperliquid but verifyingContract is not zero **[R]** |

## 4. Sources

1. [S1] Scam Sniffer 2024 phishing report (mirror): https://defihacklabs.substack.com/p/scam-sniffer-2024-web3-phishing-attacks
2. [S2] Cointelegraph on Scam Sniffer 2025 report: https://cointelegraph.com/news/crypto-phishing-losses-fell-83-percent-2025-wallet-drainers ; crypto.news: https://crypto.news/crypto-phishing-losses-plunge-83-to-84m-report-finds/
3. [S3] Decrypt, Jan 2026 signature phishing: https://decrypt.co/357450/signature-phishing-up-200-as-january-losses-pass-6m
4. [S4] Scam Sniffer, drainers using CREATE2: https://defihacklabs.substack.com/p/wallet-drainers-starts-using-create2
5. [S5] Check Point Research, Inferno Drainer Reloaded (2025): https://research.checkpoint.com/2025/inferno-drainer-reloaded-deep-dive-into-the-return-of-the-most-sophisticated-crypto-drainer/
6. [S6] Rabby support, security engine alerts: https://support.rabby.io/en/articles/14133906-understanding-the-please-process-the-alert-before-signing-warning
7. [S7] Revoke.cash, what are token approvals: https://revoke.cash/learn/approvals/what-are-token-approvals
8. [S8] OpenZeppelin Contracts 5.x changelog: https://docs.openzeppelin.com/contracts/5.x/changelog
9. [S9] Uniswap Permit2 AllowanceTransfer reference: https://developers.uniswap.org/contracts/permit2/reference/allowance-transfer
10. [S10] Uniswap Permit2 SignatureTransfer reference: https://developers.uniswap.org/contracts/permit2/reference/signature-transfer
11. [S11] Uniswap interface, Permit2 defaults (30d / 30m): https://github.com/Uniswap/interface/blob/main/apps/web/src/hooks/permit2/usePermitAllowance.ts
12. [S12] Scam Sniffer, numeric verifyingContract bypass: https://defihacklabs.substack.com/p/wallet-drainer-exploits-numerical
13. [S13] EIP-712: https://eips.ethereum.org/EIPS/eip-712
14. [S14] DeFiHackLabs, offline signatures (Seaport consideration): https://defihacklabs.substack.com/p/user-asset-security-lesson-7-offline-7ed
15. [S15] Cointelegraph, Kevin Rose bulk-listing loss: https://cointelegraph.com/news/moonbirds-creator-kevin-rose-loses-1-1m-in-nfts-after-1-wrong-move
16. [S16] MetaMask, signature phishing (Blur "Root", Permit2): https://support.metamask.com/stay-safe/protect-yourself/wallet-and-hardware/signature-phishing
17. [S17] EIP-7702: https://eips.ethereum.org/EIPS/eip-7702
18. [S18] ethereum.org, Pectra 7702 guidelines: https://ethereum.org/roadmap/pectra/7702/
19. [S19] Cointelegraph, Wintermute CrimeEnjoyor: https://cointelegraph.com/news/wintermute-crimeenjoyor-flags-malicious-ethereum-contracts
20. [S20] USENIX Security '26, EIP-7702 measurement (Huang et al.): https://www.usenix.org/system/files/conference/usenixsecurity26/sec26_prepub_huang-mingyuan.pdf
21. [S21] arXiv 2512.12174, EIP-7702 Phishing Attack: https://arxiv.org/html/2512.12174v1
22. [S22] BlockSec, Bybit incident: https://blocksec.com/blog/bybit-incident-a-web2-breach-enables-the-largest-crypto-hack-in-history
23. [S23] Gnosis, 0xhabitat multisig analysis: https://medium.com/gnosis-pm/the-0xhabitat-multisig-got-drained-an-analysis-16ab74ddf42 ; SlowMist: https://slowmist.medium.com/gnosis-safe-multisig-user-incident-analysis-9a270b8e1452
24. [S24] Request Finance, Sept 2025 front-end report: https://help.request.finance/en/articles/12467616-september-2025-request-finance-front-end-compromission-public-technical-report
25. [S25] Safe deployments (MultiSend, SignMessageLib): https://github.com/safe-global/safe-deployments/tree/main/src/assets
26. [S26] Check Point, NFT airdrop campaign: https://research.checkpoint.com/2024/check-point-research-alerts-on-a-new-nft-airdrop-campaign/
27. [S27] Tsuchiya et al., Blockchain Address Poisoning (USENIX Security '25): https://arxiv.org/html/2501.16681
28. [S28] Elliptic, address poisoning: https://www.elliptic.co/blockchain-basics/what-is-address-poisoning/
29. [S29] Hyperliquid docs, HyperCore <> HyperEVM transfers: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/hypercore-less-than-greater-than-hyperevm-transfers
30. [S30] Hyperliquid docs, vault depositors: https://hyperliquid.gitbook.io/hyperliquid-docs/hypercore/vaults/for-vault-depositors-legacy
31. [S31] Hyperliquid docs, tick and lot size: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/tick-and-lot-size
32. [S32] Hyperliquid docs, error responses: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/error-responses
33. [S33] Hyperliquid docs, contract specifications: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/contract-specifications
34. [S34] Hyperliquid docs, order types (TWAP 3%): https://hyperliquid.gitbook.io/hyperliquid-docs/trading/order-types
35. [S35] Hyperliquid docs, TP/SL (10% tolerance): https://hyperliquid.gitbook.io/hyperliquid-docs/trading/take-profit-and-stop-loss-orders-tp-sl
36. [S36] Hyperliquid docs, robust price indices: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/robust-price-indices
37. [S37] Hyperliquid docs, HIP-3 deployer actions: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/hip-3-deployer-actions
38. [S38] The Block, JELLYJELLY delisting: https://www.theblock.co/post/348314/hyperliquid-delists-jellyjelly-memecoin-whale-manipulation
39. [S39] Cointelegraph, JELLY timeline: https://cointelegraph.com/news/timeline-jelly-token-exploit-hyperliquid
40. [S40] BeInCrypto, POPCAT manipulation: https://beincrypto.com/popcat-hyperliquid-crash-manipulation ; The Block: https://www.theblock.co/news/defi/2025-11-12-hyperliquid-pauses-deposits-withdrawals-popcat-trading-scheme-speculation-378606
41. [S41] The Block, XPL safeguards: https://www.theblock.co/amp/post/368486/hyperliquid-new-safeguards-following-whale-driven-xpl-pre-market-liquidations
42. [S42] Hyperliquid docs, HIP-3: https://hyperliquid.gitbook.io/hyperliquid-docs/hyperliquid-improvement-proposals-hips/hip-3-builder-deployed-perpetuals
43. [S43] Hyperliquid docs, margining: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/margining
44. [S44] Hyperliquid docs, liquidations: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/liquidations
45. [S45] Hyperliquid docs, rate limits and user limits: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits
46. [S46] Hyperliquid docs, nonces and API wallets: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/nonces-and-api-wallets
47. [S47] Hyperliquid docs, exchange endpoint (approveAgent, 180 days): https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint
48. [S48] Hyperliquid docs, builder codes: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/builder-codes
49. [S49] Hyperliquid docs, multi-sig: https://hyperliquid.gitbook.io/hyperliquid-docs/hypercore/multi-sig
50. [S50] Hyperliquid docs, exchange endpoint (user-signed action list): same URL as [S47]

## 5. Known limits

- No indexer: Phylax cannot see a spender's deployment age (Rabby's < 3 days rule), transfer history (poisoning seeds), or
  a token's authenticity list. It says so rather than guessing.
- Hyperliquid's oracle band and open-interest caps are not published; those rejections can still happen.
- Calldata to unknown contracts is reported as undecoded; Phylax does not emulate state changes beyond an `eth_call`.
- Each chain lookup is capped at 8 s (`RPC_TIMEOUT_MS`), so a hung RPC shows as "unreachable" instead of failing the call;
  on 2026-12-15 the Elysium RPC was down and every Elysium view degraded this way.

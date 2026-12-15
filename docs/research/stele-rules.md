# Stele: research behind the rules

Stele (Bitcoin Ordinals and runes) answers from fixed rules only; no language model is used. This note maps what was
researched to the rule or threshold in `packages/skills/src/agents/stele/`. Researched 2026-12-15. Bitcoin data comes
from mempool.space (fallback mempool.emzy.de); ordinals.com is not used (Cloudflare challenge), Hiro is optional.

## Ordinals inscriptions (`envelope.ts`, `ordfacts.ts`, `inscription-proof.ts`)

| Fact | Rule in Stele | Source |
|---|---|---|
| Envelope `OP_FALSE OP_IF "ord" … OP_ENDIF`; fields are tag/value push pairs; empty push starts the body; pushes ≤ 520 bytes | parser unchanged; body pushes counted | [1] |
| Tags: 1 content_type, 2 pointer, 3 parent, 5 metadata, 7 metaprotocol, 9 content_encoding, 11 delegate, 13 rune, 15 note (no-op), 17 properties, 19 property_encoding, 66 unbound, 255 no-op. Even unknown tags make an inscription unbound; odd ones are ignored | `TAG`; 66 → `unboundTag`, 255 no longer reported as unknown; even unknown → `unbound` flag | [1], [8] |
| Only metadata (5) and properties (17) are chunked (concatenated) | `takeChunked` for 5 and 17 | [8] |
| `duplicate_field` = any key with more than one value, so metadata split over several tag-5 pushes counts (ord's own test `metadata_is_parsed_correctly_from_chunks`) | `curseReasons` → `duplicate-field`, explained in the curse text | [9] |
| Curse reasons in ord's order: unrecognized even field, duplicate field, incomplete field, not in first input, not at offset zero, pointer, pushnum, stutter; then reinscription (needs the sat index) | `curseReasons`, `charmOf` | [10] |
| Jubilee: from block 824,544 a cursed inscription is "vindicated" and numbered positively; before it, negative | `JUBILEE_HEIGHT = 824544`; `charm.status` blessed / cursed / vindicated | [1], [10] |
| Unbound when the input value is 0 or there is an unrecognized even field | `unbound` from the commit prevout value and the envelope | [10] |
| Inscription sits on the first sat of its input; a pointer (LE integer, trailing zeros ignored) moves it, unless ≥ total output value | `initialSatpoint` (satpoint, postage, or "to the miner" when past all outputs) | [5] |
| Parent (tag 3) and delegate (tag 11): 32-byte txid reversed + LE index, trailing zeros trimmed; a child needs the parent spent in the same tx (needs an index) | existing decoder; "not knowable here" note | [6], [7] |
| Delegate: content, type and encoding come from the delegate; a missing delegate gives 404 | `delegate-and-body` info flag; reading says it shows the delegate's content | [6] |
| Metadata is CBOR in tag 5, chunked; ord renders maps, arrays, bytes as hex, tags as superscripts | `cbor.ts` (RFC 8949 decoder: all major types, floats, bignums 2/3, indefinite lengths, depth/item caps, duplicate keys refused) → `envelope.metadata.decoded/keys/name` | [3], [16] |
| Properties (tag 17) CBOR: key 0 gallery items (key 0 = id bytes, 2 = index), key 1 attributes (0 title, 1 traits), key 2 packed txids; tag 19 = "br" only; ≤ 4,000,000 bytes and ≤ 30:1; no indefinite lengths | `propertiesFacts` (gallery ids, title, traits, `ignoredByOrd`) | [4] |
| Recursive endpoints: `/content/<id>`, `/r/undelegated-content`, `/r/inscription`, `/r/metadata`, `/r/children…`, `/r/parents…`, `/r/sat…`, `/r/block…`, `/r/blockhash`, `/r/blockheight`, `/r/blocktime`, `/r/tx`, `/r/utxo`, legacy `/blockheight` etc. HTML/SVG run sandboxed with a CSP that blocks off-chain content | `recursion.ts` lists references and referenced ids; off-chain hosts in HTML/SVG/JS/CSS → `off-chain-urls` flag (JSON/Markdown URLs are data, not flagged) | [2], [1] |
| ord's media table (41 content types) | `ORD_MEDIA_TYPES`; unknown types get a note; declared type vs magic bytes → `type-mismatch` | [11] |
| ord wallet default postage 10,000 sats; `MAX_STANDARD_OP_RETURN_SIZE = 83` | `ORD_TARGET_POSTAGE`; rune OP_RETURN size note | [12] |

## BRC-20 (`brc20.ts`)

| Fact | Rule | Source |
|---|---|---|
| Content type first part (split at `;`, not trimmed) must be `text/plain` or `application/json`; strict JSON (no trailing comma); surrounding whitespace stripped | checked | [13], [15] |
| `p` = `brc-20`; `op` deploy/mint/transfer, lower case; `tick` 4 bytes (UTF-8 bytes, not characters), case-insensitive | `tickBytes`, `tickKey` | [13], [15] |
| Numeric fields are strings; digits with one optional dot, no sign, no leading/trailing dot; zero invalid (except `dec`); ≤ uint64 max; `dec` ≤ 18, default 18; `lim` defaults to `max`; more decimals than `dec` is invalid | each a separate problem; `mintsToFill = ceil(max/lim)` | [13] |
| Cursed inscriptions are not valid BRC-20, and jubilee-era (vindicated) types, delegation and encoding are ignored | any curse reason, content encoding or delegate → invalid | [13], [14] |
| 5-byte tickers and `self_mint` from block 837,090; 5-byte deploys must be self_mint; 4-byte cannot be; `max = 0` means unlimited for self_mint; a self_mint mint needs the deploy as parent | checked; parent requirement listed under `needsIndex` | [14] |
| 6-byte tickers: BRC2.0 programmable module, live at block 912,690 (planned 909,969) | not validated; noted under `needsIndex` | [17] |
| First deploy wins; mint ≤ `lim`; transfer ≤ available balance | `needsIndex` (cannot be checked without history) | [13] |

## Runes (`runes.ts`, `rune-flags.ts`, `rune-etching.ts`)

| Fact | Rule | Source |
|---|---|---|
| Names: 13+ letters open at block 840,000; one letter shorter every 17,500 blocks (12 from 857,500 … 1 from 1,032,500); `AAAAAAAAAAAAAAAAAAAAAAAAAAA` and up reserved | existing `minimumAtHeight`, `unlockHeight`, `RESERVED` | [18], [19], [23] |
| Commitment: the name (LE, trailing zeros trimmed) pushed in an input's tapscript whose spent output has ≥ 6 confirmations | existing `commitFindings` | [18] |
| Cenotaph causes: non-push opcode, bad varint, truncated field, edict output > outputs, edict id block 0 tx > 0, trailing integers, unrecognized even tag, unrecognized flag, pointer ≥ outputs; effects: inputs burned, etching has zero supply, mint counts but is burned | existing `FLAW_TEXT`; cenotaph → critical red flag | [18] |
| Turbo: opts into future changes that "may increase light client validation costs, or just be highly degenerate" | `turbo` info flag (0 points) | [18] |
| Supply = premine + cap × amount; premine is unallocated and goes by edicts, then pointer or first non-OP_RETURN output | `premineTo` | [18], [24] |
| Distribution practice: rune #1 (Z•Z•Z•Z•Z•FEHU) ~99% premined; runes 6 and 7 20% premined; the DOG crew's guidance: premine "below 10% seems to be accepted, < 5% preferred", number of mints should be large | premine ≥ 10% = 10 pts (low), ≥ 20% = 20 (medium), ≥ 50% = 40 (high) | [20], [21] |
| A mint transaction is ~230 vB, so ~4,000 fit in a 1 MvB block; analysts warn premine means "not necessarily a fair launch" | cap < 100 = 20 pts, < 1,000 = 10, ≤ 4,000 (one block) = 5 | [23] |
| Mint window: height and offset terms, the tighter wins; mint closes when any term fails | window < 6 blocks (~1 h) = 20, < 144 (~1 day) = 10; ends before it opens = 25; cap or amount 0 = 25 | [18], [19] |
| Levels | score capped at 100; ≥ 40 high, ≥ 15 medium, > 0 low; any critical flag → `invalid` | judgment, from the above |

The scoring describes risk to minters and buyers from the terms alone. A 100% premine is also how airdropped runes
(DOG) are made, so the flag text states the fact and does not call the project a scam.

## Fees, size and relay norms

| Fact | Rule | Source |
|---|---|---|
| Bitcoin Core relays no transaction over 400,000 WU (100 kvB); larger inscriptions (e.g. the 3.94 MWU JPEG in block 774,628) reached miners directly | `standardSize`, `non-standard-size` info flag | [25] |
| Min relay feerate 1 sat/vB for years, lowered to 0.1 sat/vB (PR #33106; Bitcoin Core 29.1/30.0) | `low-fee` (< 1), `below-relay-floor` (< 0.1), `zero-fee` info flags | [26], [27] |
| Core 30 raised `-datacarriersize` to 100,000 and allows several OP_RETURN outputs; 83 bytes before | `large-op-return` rune note | [27], [12] |
| Spam patterns: BRC-20 mints drove the 2023 fee spikes and UTXO bloat; text (mostly BRC-20) is ~95% of inscriptions by count; mass batches use pointers into one tx (seen in blocks 980,101 and 980,103: four 13-byte `.bitmap`-style texts per tx, each with a pointer) | `feePerContentByteSats`; pointer/pushnum shown as curse reasons; BRC-20 decoding | [28], [29], scan |

## On-chain models and large files (`formats.ts`, `onchain-model-audit.ts`)

| Fact | Rule | Source |
|---|---|---|
| Brok / Ordinance: manifest inscription `a43cad71…i0` (block 979,799) lists 44 files in 63 chunk inscriptions (+ manifest + index.html = 65); `model.ordw` is 18 chunks, 6,744,952 bytes, sha256 `be628472…`, 15,735,168 params, config dim 384 / layers 8 / heads 6 / hidden 1024 / vocab 4096 / seq 512 | manifest `files[]` reading (existing); new: manifest `model.bytes` and `model.config` checked against the ORDW header | on-chain manifest [30] |
| ORDW v2 (SPEC.txt §3): 40-byte header; matrices prefix-coded (step, zero, S ≤ 255, code lengths 1–15, Kraft ≤ 1, B bytes); file ends with the last tensor | new per-matrix accounting: B must lie in [⌈n·minLen/8⌉, ⌈n·maxLen/8⌉]; steps finite > 0; norm floats finite; `codedBitsPerWeight` (Brok: 3.415, manifest says 3.417) | on-chain SPEC.txt `38c99ba2…i0` [30] |
| OIP-04 (draft) chunk list: `{"p":"chunks","v":1,"mt":…,"iids":[…]}`, no hashes | accepted as a manifest; note that order is only checked by structure | [31] |
| safetensors: u64 header length, JSON header starting `{`, ≤ 100 MB, `__metadata__` string→string, buffer fully indexed with no holes or overlaps | new hole/overlap and metadata-type checks | [32] |
| GGUF: version 3, alignment default 32 (multiple of 8), tensor offsets aligned, ≤ 4 dims, ggml type table | new alignment, version and dims checks | [33] |
| Float weights are not random: exponent bytes carry ~2.7–3.3 bits, sign/mantissa near-random; popular models compress only ~33% | tensor-data byte entropy: < 2.0 bits/byte = padding, > 95% printable ASCII = text (renamed file), < 5.0 = low for weights; > 50% zero bytes flagged. Brok measures 7.989 bits/byte | [34], measured |
| A renamed file: extension vs magic bytes | `extensionCheck` (`.safetensors`, `.gguf`, `.ordw`, `.onnx`, `.pt`, …); `.bin` says nothing | judgment |

When a model is claimed (parameter claim or manifest model entry) and the sanity check fails, the audit verdict is
`mismatch`.

## Readings

Every skill output has `reading`: 1–3 sentences from fixed templates (`sentences()` in `shared.ts`). Each sentence uses
only fields of the same output (e.g. rune reading: `etching.spacedName`, `etching.runeId`, `block.height`,
`supply.maxSupply`, `supply.premineSharePct`, `supply.mintWindow.status`, `redFlags.score/level/flags`).

## Sources

Read directly unless marked "via search result" (the page itself could not be fetched from this machine).


1. ord docs, Inscriptions: https://docs.ordinals.com/inscriptions.html
2. ord docs, Recursion: https://docs.ordinals.com/inscriptions/recursion.html
3. ord docs, Metadata: https://docs.ordinals.com/inscriptions/metadata.html
4. ord docs, Properties: https://docs.ordinals.com/inscriptions/properties.html
5. ord docs, Pointer: https://docs.ordinals.com/inscriptions/pointer.html
6. ord docs, Delegate: https://docs.ordinals.com/inscriptions/delegate.html
7. ord docs, Provenance: https://docs.ordinals.com/inscriptions/provenance.html
8. ord source, tag.rs: https://github.com/ordinals/ord/blob/master/src/inscriptions/tag.rs
9. ord source, envelope.rs: https://github.com/ordinals/ord/blob/master/src/inscriptions/envelope.rs
10. ord source, inscription_updater.rs: https://github.com/ordinals/ord/blob/master/src/index/updater/inscription_updater.rs
11. ord source, media.rs: https://github.com/ordinals/ord/blob/master/src/inscriptions/media.rs
12. ord source, lib.rs (TARGET_POSTAGE, MAX_STANDARD_OP_RETURN_SIZE): https://github.com/ordinals/ord/blob/master/src/lib.rs
13. Layer 1 Foundation, BRC-20 indexing rules: https://layer1.gitbook.io/layer1-foundation/protocols/brc-20/indexing
14. Layer 1 Foundation, BRC-20 documentation (5-byte, self_mint, 837,090): https://layer1.gitbook.io/layer1-foundation/protocols/brc-20/documentation
15. Inscriptions indexing rules, text-based: https://inscriptions.gitbook.io/docs/indexing-rules/for-text-based.md
16. RFC 8949, CBOR: https://www.rfc-editor.org/rfc/rfc8949.html
17. Decrypt, BRC-20 indexer upgrade (BRC2.0 at block 912,690): https://decrypt.co/337463/brc-20-indexer-upgrade-ethereum-features-bitcoin
18. ord docs, Runes specification: https://docs.ordinals.com/runes/specification.html
19. ord docs, Runes: https://docs.ordinals.com/runes.html
20. Gate Learn, Runes minting rights and distribution models: https://www.gate.com/learn/articles/runes-minting-rights-distribution-models-and-circulation-methods/2865
21. Doggfather (DOG crew) on X, runes minting strategy (premine < 10% accepted, < 5% preferred; seen via search result, page not fetchable): https://x.com/DoggfatherCrew/status/1781528221382578427
22. Protos, first rune 99% premined (via search result): https://protos.com/?p=65830
23. Odaily, Runes principles, distribution rules and costs (230 vB mint, unlock schedule): https://www.odaily.news/post/5194650
24. UniSat docs, How to etch runes (supply = premine + amount × mints; via search result): https://docs.unisat.io/runes/how-to-etch-runes
25. b10c, An overview of recent non-standard Bitcoin transactions: https://b10c.me/observations/09-non-standard-transactions
26. Bitcoin Optech, Default minimum transaction relay feerates: https://bitcoinops.org/en/topics/default-minimum-transaction-relay-feerates/
27. Bitcoin Core 30.0 release notes: https://bitcoincore.org/en/releases/30.0/
28. Galaxy Research, Bitcoin inscriptions and ordinals (text ~95% of inscriptions, BRC-20; via search results): https://galaxy.com/insights/research/bitcoin-inscriptions-and-ordinals
29. Spark, Bitcoin ordinals and inscriptions: impact on fees and blocks (BRC-20 fee spikes, UTXO bloat; via search result): https://www.spark.money/tools/bitcoin-ordinals-inscriptions-guide
30. Ordinance (Brok) manifest and SPEC.txt, read from Bitcoin via mempool.space: inscriptions `a43cad713d9babab21955e9ccf25b4aaa72fff20673246103e31492d4709fcdci0` and `38c99ba21b83ab0e148e628e27dbf7cf3431d950489a63aecd7afb99a6da1d48i0`
31. OIP-04, Chunking of inscriptions for larger files: https://github.com/oipsio/oips/blob/main/oip-04-chunking-of-inscriptions-for-larger-files.md
32. safetensors format: https://github.com/huggingface/safetensors
33. GGUF spec: https://github.com/ggml-org/ggml/blob/master/docs/gguf.md
34. ZipNN: Lossless compression for AI models (arXiv 2411.05239): https://arxiv.org/abs/2411.05239; exponent-entropy figures from NeuralZip (arXiv 2610.09916; via search result): https://arxiv.org/pdf/2610.09916

"scan": blocks 980,100–980,104 read raw from mempool.space and every envelope parsed by Stele's own code, to find the
test fixtures (BRC-20 mint `c3216a86…i0`, recursive HTML with chunked CBOR metadata `13374628…i0`, CBOR-metadata image
with an unnamed rune etching `1ddcab46…i0`) and to see batch/pointer patterns.

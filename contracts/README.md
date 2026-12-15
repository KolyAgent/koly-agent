# Koly contracts

Smart contracts for Koly, a marketplace of paid skills for software agents, on **Elysium** (Kinetiq's
Arbitrum Orbit L2 for Hyperliquid: chain id `99901`, gas token HYPE, RPC `https://rpc.elysium.kinetiq.xyz`).

Buyers pay sellers per call in native HYPE over x402, **directly**. These contracts never receive, hold or move
funds. They have no payable functions, no `receive`/`fallback`, no token, no proxies and no upgrade path.

| Contract | File | Purpose |
| --- | --- | --- |
| `KolyRegistry` | `src/KolyRegistry.sol` | Listings: who sells which x402 endpoint, and where payments go. |
| `KolyReceipts` | `src/KolyReceipts.sol` | Merkle roots of settled-call receipts, and proof verification. |
| `KolyAdmin` | `src/KolyAdmin.sol` | Abstract base for both: two-step owner, guardian, pause. |

Toolchain: Solidity `0.8.28`, optimizer on with 200 runs, `evm_version = "cancun"`, `via_ir = false`
(see `foundry.toml`).

## Why two contracts

Registry and receipts are separate contracts that share one admin base.

- **Independent lifecycles.** Nothing is upgradeable. If the receipt leaf format ever has to change, a new
  `KolyReceipts` can be deployed without touching the registry, so listing ids, sellers and history stay put.
- **Least privilege.** Operators only exist on the receipts contract. A compromised operator key cannot touch
  listings, and a registry bug cannot affect anchored roots.
- **Separate pause switches.** The guardian can stop new listings without stopping receipt anchoring, and the
  other way round.
- **Smaller code per contract**, which keeps each one easier to review (registry 6.3 KB, receipts 4.6 KB of
  runtime code).

The cost is that the owner and guardian have to be set on both contracts, and ownership transfers happen once per
contract.

## Roles

| Role | Set by | Can | Cannot |
| --- | --- | --- | --- |
| **Owner** (`Ownable2Step`, one per contract) | Deployer; then two-step `transferOwnership` + `acceptOwnership` | Set the guardian; `pause`; `unpause`; lift a suspension (registry); add or remove operators (receipts) | Renounce ownership (disabled); edit, deactivate or transfer anyone's listing; anchor roots (unless it also makes itself an operator); change or delete an anchored root |
| **Guardian** (one per contract, may be `address(0)`) | Owner via `setGuardian` | `pause`; `suspend` a listing (registry) | `unpause`; lift a suspension; edit listings; set operators; anchor roots |
| **Operator** (receipts, any number) | Owner via `setOperator` | `anchor` a new root (while not paused) | Overwrite or delete a root; anchor the same root twice; anything on the registry |
| **Seller** (per listing: whoever registered it or accepted a transfer) | Self (`register`) or previous seller (`offerTransfer` + `acceptTransfer`) | `update`, `deactivate`, `reactivate`, `offerTransfer`, `cancelTransfer` on own listings | Reactivate or transfer a suspended listing; reactivate while paused; touch other listings |
| **Anyone** | n/a | `register` (while not paused); all views, including `verify` and `verifyReceipt` | Everything else |

Notes:

- Pausing is guardian **or** owner. Unpausing is owner only. A leaked guardian key can at worst pause, or suspend
  listings, which the owner can undo.
- The owner can appoint itself as guardian if it wants to suspend directly. The deploy script refuses
  `guardian == owner` to keep the roles separate.
- Use a multisig as owner in production. The guardian can be a hot key or a monitoring service.

## KolyRegistry

Stored per listing (3 storage slots):

| Field | Type | Meaning |
| --- | --- | --- |
| `seller` | `address` | Current controller of the listing. |
| `createdAt` | `uint64` | Block timestamp at registration. |
| `active` | `bool` | Seller-controlled on/off switch. Forced to `false` by a suspension. |
| `suspended` | `bool` | Set by the guardian, cleared by the owner. |
| `payTo` | `address` | Address that receives x402 payments (non-zero). |
| `updatedAt` | `uint64` | Block timestamp of the last change of any kind. |
| `metadataHash` | `bytes32` | keccak256 of the exact metadata JSON bytes the site serves. Not checked on-chain. |

**Emitted but not stored:** the endpoint `url` and the `metadataURI`. Indexers take the latest values from the most
recent `ListingRegistered` / `ListingUpdated` event for each id.

Input rules (`register` and `update`):

- `url`: 9 to 512 bytes, must start with `https://` (lowercase), visible ASCII only (`0x21`-`0x7E`: no spaces,
  control characters or non-ASCII bytes, so no homoglyph or invisible-character tricks).
- `metadataURI`: 0 to 512 bytes, visible ASCII only. Any scheme (`https://`, `ipfs://`, ...).
- `payTo != address(0)`.
- `suspend` reason: at most 256 bytes, free text.

Lifecycle rules:

- Ids start at 1 and go up by one. They are never reused or deleted. `listingCount` is the latest id.
- New listings start **active**.
- **Pausing blocks only `register` and `reactivate`.** Sellers can always `update`, `deactivate`, `offerTransfer`,
  `cancelTransfer` and `acceptTransfer`. The guardian can still suspend and the owner can still lift a suspension.
- **A suspended listing is never active.** `suspend` sets `active = false`. While suspended the seller cannot
  `reactivate`, `offerTransfer` or `acceptTransfer`. The seller can still `update` (for example to fix a bad URL) and
  `cancelTransfer`.
- `liftSuspension` clears the flag but leaves the listing **inactive**. The seller decides whether to reactivate.
- Transfers are two-step. A new offer replaces the old one. `acceptTransfer` changes only `seller`; `payTo`,
  metadata and status stay as they were, so the new seller should call `update` straight away.

Public functions:

| Function | Caller | Paused? |
| --- | --- | --- |
| `register(string url, string metadataURI, bytes32 metadataHash, address payTo) returns (uint256 id)` | anyone | blocked |
| `update(uint256 id, string url, string metadataURI, bytes32 metadataHash, address payTo)` | seller | allowed |
| `deactivate(uint256 id)` | seller | allowed |
| `reactivate(uint256 id)` | seller | blocked |
| `offerTransfer(uint256 id, address newSeller)` | seller | allowed |
| `cancelTransfer(uint256 id)` | seller | allowed |
| `acceptTransfer(uint256 id)` | pending seller | allowed |
| `suspend(uint256 id, string reason)` | guardian | allowed |
| `liftSuspension(uint256 id)` | owner | allowed |
| `getListing(uint256 id) returns (Listing)` | view | reverts for unknown ids |
| `isActive(uint256 id) returns (bool)` | view | `false` for unknown ids |
| `sellerOf(uint256 id)`, `payToOf(uint256 id)` | view | revert for unknown ids |
| `pendingSellerOf(uint256 id)`, `listingCount()` | view | |
| `MAX_URL_LENGTH()`, `MAX_METADATA_URI_LENGTH()`, `MAX_REASON_LENGTH()` | view | 512 / 512 / 256 |

Plus the admin functions listed under [Admin](#admin-both-contracts).

## KolyReceipts

Operators anchor one Merkle root per batch of settled calls:

```solidity
anchor(bytes32 merkleRoot, uint64 fromTime, uint64 toTime, uint32 count, string uri)
```

Rules: operator only; blocked while paused; `merkleRoot != 0`; each root can be anchored **once** (by anyone,
ever); `fromTime <= toTime <= block.timestamp + 1 hour` (the hour absorbs clock differences between the server and
the sequencer); `count > 0`; `uri` is 1 to 512 bytes and points to the full batch file.

Stored per root (one slot): `anchoredAt` (block timestamp), `fromTime`, `toTime`, `count`. The operator address and
the `uri` are in the `RootAnchored` event only.

Public functions:

| Function | Notes |
| --- | --- |
| `anchor(bytes32 merkleRoot, uint64 fromTime, uint64 toTime, uint32 count, string uri)` | operator, not paused |
| `setOperator(address operator, bool allowed)` | owner; reverts for `address(0)` |
| `verify(bytes32 root, bytes32 leaf, bytes32[] proof) returns (bool)` | `false` if the root is not anchored |
| `verifyReceipt(bytes32 root, Receipt receipt, bytes32[] proof) returns (bool)` | builds the leaf on-chain and also requires `fromTime <= settledAt <= toTime` |
| `receiptLeaf(Receipt receipt) returns (bytes32)` | pure; the reference encoder (use it from `eth_call` to test your own) |
| `isAnchored(bytes32 root)`, `getAnchor(bytes32 root)`, `isOperator(address)`, `anchorCount()` | views; `getAnchor` reverts for unknown roots |
| `MAX_URI_LENGTH()`, `MAX_FUTURE_SKEW()` | 512, 3600 |

Prefer `verifyReceipt` when you have the receipt fields: it cannot be fooled by passing an internal tree node as a
"leaf", and it checks the period.

### Receipt leaf encoding (version 1)

This is the exact format the server must use. All eight fields are ABI-encoded with `abi.encode` (every field
padded to 32 bytes, 256 bytes in total, no length prefixes), hashed, then hashed **again**:

```solidity
inner = keccak256(abi.encode(
    bytes32 network,      // keccak256 of the UTF-8 CAIP-2 chain id string, e.g. keccak256("eip155:99901")
    bytes32 txRef,        // settlement reference; on EVM networks the payment transaction hash
    address payer,        // address that paid
    address payTo,        // address that received the payment
    uint256 amount,       // amount in the smallest unit (wei for native HYPE)
    uint256 listingId,    // KolyRegistry listing id
    bytes32 skillIdHash,  // keccak256 of the UTF-8 skill id string
    uint64  settledAt     // unix seconds of settlement (block timestamp of the payment transaction)
))
leaf  = keccak256(bytes.concat(inner))   // i.e. keccak256 of the 32-byte value `inner`
```

The second hash means a leaf (hash of 32 bytes) can never collide with an internal node (hash of 64 bytes), which
blocks second-preimage attacks on the tree.

**Tree:** OpenZeppelin `MerkleProof` with sorted pairs. `parent = keccak256(min(a, b) ++ max(a, b))`, comparing the
32-byte values as unsigned integers. Leaves are not hashed again by the tree. A single-leaf tree has `root == leaf`
and an empty proof. This matches `StandardMerkleTree.of(values, types)` from the OpenZeppelin `merkle-tree` JavaScript
package with these types:

```json
["bytes32", "bytes32", "address", "address", "uint256", "uint256", "bytes32", "uint64"]
```

Any other builder works too, as long as it builds leaves as above and sorts each pair before hashing.

**Known-answer vector** (checked in `test_receiptLeaf_knownVector` and independently with `cast`):

| Field | Value |
| --- | --- |
| network | `keccak256("eip155:99901")` = `0xc2814ed399d60bdd0db01a414d64103b43b6b6659c77196e206e8dbd90ec091f` |
| txRef | `0x1111111111111111111111111111111111111111111111111111111111111111` |
| payer | `0x2222222222222222222222222222222222222222` |
| payTo | `0x3333333333333333333333333333333333333333` |
| amount | `1000000000000000` (0.001 HYPE) |
| listingId | `7` |
| skillIdHash | `keccak256("summarize")` = `0x3160d1484d2630a366ebac7509d8e94e396b7df0d65d28dd0eb8f84cd4df0f79` |
| settledAt | `1797254292` |
| **inner** | `0xd3473d17ee309eac213cc6bad115c518c78479cc0f3b94eac009c122e133e350` |
| **leaf** | `0xebde64546a801511ffe5290fb09b7ab1c2f431ab7547472687d176354db43be3` |

Reproduce with `cast`:

```sh
ENC=$(cast abi-encode "f(bytes32,bytes32,address,address,uint256,uint256,bytes32,uint64)" \
  $(cast keccak "eip155:99901") 0x1111111111111111111111111111111111111111111111111111111111111111 \
  0x2222222222222222222222222222222222222222 0x3333333333333333333333333333333333333333 \
  1000000000000000 7 $(cast keccak "summarize") 1797254292)
cast keccak $(cast keccak $ENC)   # leaf
```

What an anchored root proves: that an operator published this receipt. It does not prove the payment happened.
Anyone who needs that should also look up `txRef` on the payment network and compare payer, payTo and amount.

## Admin (both contracts)

| Function | Caller |
| --- | --- |
| `setGuardian(address newGuardian)` | owner (`address(0)` removes the guardian) |
| `pause()` | guardian or owner |
| `unpause()` | owner |
| `transferOwnership(address)`, `acceptOwnership()` | owner, then the new owner (`Ownable2Step`) |
| `renounceOwnership()` | always reverts (`RenounceDisabled`) |
| `owner()`, `pendingOwner()`, `guardian()`, `paused()` | views |

## Events

Every state change emits an event.

| Contract | Event | When |
| --- | --- | --- |
| both | `OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)` | `transferOwnership` |
| both | `OwnershipTransferred(address indexed previousOwner, address indexed newOwner)` | constructor, `acceptOwnership` |
| both | `GuardianUpdated(address indexed previousGuardian, address indexed newGuardian)` | constructor, `setGuardian` |
| both | `Paused(address account)` / `Unpaused(address account)` | `pause` / `unpause` |
| registry | `ListingRegistered(uint256 indexed id, address indexed seller, address indexed payTo, string url, string metadataURI, bytes32 metadataHash)` | `register` |
| registry | `ListingUpdated(uint256 indexed id, address indexed seller, address indexed payTo, string url, string metadataURI, bytes32 metadataHash)` | `update` |
| registry | `ListingDeactivated(uint256 indexed id, address indexed seller)` | `deactivate` |
| registry | `ListingReactivated(uint256 indexed id, address indexed seller)` | `reactivate` |
| registry | `ListingTransferOffered(uint256 indexed id, address indexed from, address indexed to)` | `offerTransfer` |
| registry | `ListingTransferCancelled(uint256 indexed id, address indexed from, address indexed to)` | `cancelTransfer` |
| registry | `ListingTransferred(uint256 indexed id, address indexed from, address indexed to)` | `acceptTransfer` |
| registry | `ListingSuspended(uint256 indexed id, address indexed guardian, string reason)` | `suspend` |
| registry | `ListingSuspensionLifted(uint256 indexed id, address indexed owner)` | `liftSuspension` |
| receipts | `OperatorUpdated(address indexed operator, bool allowed)` | constructor (if an operator is given), `setOperator` |
| receipts | `RootAnchored(bytes32 indexed root, address indexed operator, uint64 fromTime, uint64 toTime, uint32 count, string uri)` | `anchor` |

Indexer tip: a listing is shown as live when `active && !suspended`; `isActive(id)` returns exactly that.

## Build and test

Requires Foundry (tested with forge 1.5.1). Run from this folder:

```sh
forge build
forge test -vv                                  # everything, including the fork test
forge test --match-contract GasTest -vv         # gas per typical call
forge test --gas-report                         # full gas report
```

The fork test (`test/fork/ElysiumFork.t.sol`) forks Elysium, deploys both contracts, registers a listing, simulates a
direct HYPE payment, anchors a 3-receipt batch and verifies every proof. It uses `KOLY_FORK_URL` if set,
otherwise the public RPC, and is **skipped** (not failed) when the RPC cannot be reached. To run it against a local
anvil fork:

```sh
anvil --fork-url https://rpc.elysium.kinetiq.xyz         # terminal 1
KOLY_FORK_URL=http://127.0.0.1:8545 forge test --match-path test/fork/ElysiumFork.t.sol -vv
```

Test layout:

| File | What |
| --- | --- |
| `test/KolyRegistry.t.sol` | Unit tests for every registry function and revert path |
| `test/KolyReceipts.t.sol` | Unit tests for anchoring, operators, verification, leaf vector |
| `test/KolyAdmin.t.sol` | Owner, guardian, pause and ownership transfer, run against both contracts |
| `test/KolyRegistry.fuzz.t.sol` | Fuzz: input bounds and characters, access control, transfers, suspension rules |
| `test/KolyReceipts.fuzz.t.sol` | Fuzz: periods, URI bounds, one-time roots, access control, random trees and tampered proofs |
| `test/invariant/` | Invariants: listing count only grows; a suspended listing is never active; listings are well formed; pause never blocks update or deactivate; a root is anchored at most once and its data never changes; contracts hold no funds |
| `test/fork/ElysiumFork.t.sol` | Fork round trip (listing, anchor, verify) |
| `test/Gas.t.sol` | Gas per typical call, on cold storage |

Fuzz runs: 1000 per test (`FOUNDRY_PROFILE=ci` for 10000). Invariant runs: 256 x depth 64, `fail_on_revert = true`.

### Gas

Execution gas of one call on cold storage (from `test/Gas.t.sol`). A real transaction adds 21000 base gas,
calldata gas and Elysium's L1 data fee.

| Call | Gas |
| --- | --- |
| `register` (41-byte URL, 35-byte metadata URI) | 89,055 |
| `register` (512-byte URL, 512-byte URI, the maximum) | 185,507 |
| `update` | 29,410 |
| `deactivate` | 9,616 |
| `reactivate` | 11,904 |
| `offerTransfer` | 27,147 |
| `cancelTransfer` | 9,768 |
| `acceptTransfer` | 15,292 |
| `suspend` | 13,288 |
| `liftSuspension` | 11,689 |
| `anchor` (not the first root) | 36,544 |
| `verify`, depth-20 proof (about 1M receipts) | 7,834 |
| `verifyReceipt`, depth-20 proof | 9,690 |
| `pause` | 25,841 |
| `setOperator` | 26,294 |

Deployment: `KolyRegistry` about 1.37M gas (6,278 bytes), `KolyReceipts` about 1.01M gas (4,622 bytes).

## Dependencies

Vendored in `lib/` (there are no git submodules):

| Library | Version | Path |
| --- | --- | --- |
| forge-std | v1.11.0 | `lib/forge-std` |
| OpenZeppelin Contracts | v5.4.0 | `lib/openzeppelin-contracts` |

How they were installed, from this folder (it must already contain `foundry.toml`, or forge installs into the repo
root instead):

```sh
forge install --no-git --shallow foundry-rs/forge-std@v1.11.0 OpenZeppelin/openzeppelin-contracts@v5.4.0
rm -rf lib/openzeppelin-contracts/lib   # OpenZeppelin's own test submodules, not needed to compile
```

`--no-git` clones the tagged release and removes its `.git` folder, so no submodule entries are created in the
parent repository. Commit `lib/` as plain files. Remappings are in `foundry.toml`:
`forge-std/` and `@openzeppelin/contracts/`.

## Deploy

> **Do not broadcast without the owner's explicit go-ahead.** So far only dry runs against an anvil fork have been
> done.

`script/Deploy.s.sol` deploys both contracts and prints their addresses. It reads:

| Variable | Meaning |
| --- | --- |
| `KOLY_OWNER` | Owner of both contracts (use a multisig). Required, non-zero. |
| `KOLY_GUARDIAN` | Guardian of both contracts. Required, may be the zero address, must differ from the owner. |
| `KOLY_OPERATOR` | First receipts operator (the server's anchoring key). Required, may be the zero address. |

Dry run (simulation only, nothing is sent):

```sh
anvil --fork-url https://rpc.elysium.kinetiq.xyz         # terminal 1
KOLY_OWNER=0x... KOLY_GUARDIAN=0x... KOLY_OPERATOR=0x... \
  forge script script/Deploy.s.sol --fork-url http://127.0.0.1:8545 --sender 0x<deployer>
```

The script writes no files itself. `forge script` saves its usual simulation record under `broadcast/` and `cache/`
(both git-ignored).

Live deployment, **only after the owner approves**:

```sh
KOLY_OWNER=0x... KOLY_GUARDIAN=0x... KOLY_OPERATOR=0x... \
  forge script script/Deploy.s.sol --rpc-url elysium --broadcast --ledger   # or another signer option
```

After deploying: check `owner()`, `guardian()` and `isOperator()` on both contracts, and record the addresses and the
deployment block for the indexer.

## Review notes

Slither and Aderyn were not installed on the build machine, so the code was reviewed by hand. `forge lint` reports
nothing for `src/` except one gas note (`asm-keccak256` in `receiptLeaf`), which is deliberately turned off in
`foundry.toml` because that function is a pure helper.

**Reentrancy.** Neither contract makes external calls. The only library code is internal (`MerkleProof`,
`Ownable2Step`, `Pausable`). No function is payable and there is no `receive` or `fallback`, so a plain transfer
reverts. A forced transfer (`selfdestruct` still sends ether after Cancun) could leave a balance, but no code reads or
moves it. Reentrancy is not possible.

**Access control.**

- Seller functions check `seller == msg.sender` after checking the listing exists. `acceptTransfer` checks
  `pendingSellerOf[id] == msg.sender`, and the offer cannot target `address(0)` or the current seller, so the pending
  seller is never the seller (invariant-tested).
- `suspend` is guardian only, `liftSuspension` is owner only. Owner and guardian have no power to edit, deactivate or
  move a listing. The worst a guardian can do is suspend listings and pause, and the owner can undo both.
- `anchor` is operator only. Roots are write-once: a compromised operator can publish false roots but cannot alter or
  remove existing ones. Response: guardian pauses, owner revokes the operator.
- `renounceOwnership` is disabled, so `unpause`, `liftSuspension` and `setOperator` always stay reachable.
  `Ownable2Step` prevents handing ownership to a mistyped address.
- Setting the guardian to `address(0)` disables guardian powers. `msg.sender` is never zero, so nobody can act as a
  zero guardian.

**Pause scope.** Pause blocks `register`, `reactivate` and `anchor`. Everything a seller needs to stop or fix a
listing (`update`, `deactivate`, the transfer functions) works while paused. Tested in unit, fuzz and invariant tests.

**Event completeness.** Every state-changing function emits exactly one event, and constructors emit the initial
guardian and operator. `setGuardian` and `setOperator` emit even if the value did not change, so the event log is a
full audit trail.

**Input validation.** URL `https://` prefix, visible-ASCII check and length caps on all strings bound gas and stop
control-character, whitespace and homoglyph tricks from reaching clients. The character check is a small read-only
assembly loop over calldata, covered by unit and fuzz tests. `uint64` timestamps and `uint32` counts cannot
overflow in practice. `listingCount` and `anchorCount` use `++` on `uint256`.

**Merkle verification.** Leaves are double-hashed, so a 64-byte internal node cannot be presented as a leaf through
`verifyReceipt`. `verify` takes a raw leaf, and like any `MerkleProof` user it accepts an internal node together with
a shortened proof (shown in `test_verify_rejectsInternalNodeAsLeaf`). Callers should get leaves from
`receiptLeaf` or use `verifyReceipt`. Unanchored roots always return `false`.

**Known limitations (by design).**

- Registration is open, so spam listings cost only gas. Moderation is the guardian's `suspend` plus off-chain
  ranking. URLs are not unique on-chain.
- `metadataHash` and the `payTo` declared in an endpoint's 402 response are not checked on-chain. Clients should
  compare the endpoint's `payTo` with `payToOf(id)` before paying, and the site should check the metadata hash.
- An anchored root shows that an operator reported a receipt, not that the payment happened. Check `txRef`
  on-chain for that.
- `acceptTransfer` keeps the old `payTo` until the new seller calls `update`.
- Uppercase `HTTPS://` and non-ASCII (internationalized) URLs are rejected. Punycode works.

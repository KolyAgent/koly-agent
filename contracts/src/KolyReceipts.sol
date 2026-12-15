// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {KolyAdmin} from "./KolyAdmin.sol";

/// @title KolyReceipts
/// @notice Anchors Merkle roots of settled x402 call receipts so anyone can prove a receipt was reported.
/// @dev The contract never receives or holds funds and makes no external calls.
///
///      Leaf format (version 1). For each settled call the server builds:
///
///          inner = keccak256(abi.encode(
///              bytes32 network,      // keccak256(bytes(CAIP-2 id)), e.g. keccak256("eip155:99901")
///              bytes32 txRef,        // settlement reference; for EVM networks the payment transaction hash
///              address payer,        // address that paid
///              address payTo,        // address that received the payment
///              uint256 amount,       // amount paid, in the smallest unit (wei for native HYPE)
///              uint256 listingId,    // KolyRegistry listing id
///              bytes32 skillIdHash,  // keccak256(bytes(skillId)), skillId as UTF-8
///              uint64  settledAt     // unix seconds of settlement (block timestamp of the payment tx)
///          ));
///          leaf = keccak256(bytes.concat(inner));
///
///      `abi.encode` pads every field to 32 bytes, so `inner` hashes exactly 256 bytes. Hashing twice means a
///      leaf (keccak of 32 bytes) can never be confused with an internal node (keccak of 64 bytes).
///
///      Tree: OpenZeppelin `MerkleProof` with commutative (sorted-pair) hashing:
///      parent = keccak256(a < b ? a ++ b : b ++ a), with no extra hashing of leaves. This is the format produced
///      by the OpenZeppelin JavaScript merkle-tree library (`StandardMerkleTree`) for the leaf encoding above, or any builder that
///      sorts each pair before hashing. A single-leaf tree has root == leaf and an empty proof.
contract KolyReceipts is KolyAdmin {
    /// @notice Maximum URI length, in bytes.
    uint256 public constant MAX_URI_LENGTH = 512;
    /// @notice How far `toTime` may be ahead of the block timestamp, to absorb clock differences.
    uint256 public constant MAX_FUTURE_SKEW = 1 hours;

    /// @notice A settled-call receipt. Field order is the leaf encoding order.
    struct Receipt {
        bytes32 network;
        bytes32 txRef;
        address payer;
        address payTo;
        uint256 amount;
        uint256 listingId;
        bytes32 skillIdHash;
        uint64 settledAt;
    }

    /// @notice Stored data for an anchored root (one storage slot). `anchoredAt == 0` means not anchored.
    struct Anchor {
        uint64 anchoredAt;
        uint64 fromTime;
        uint64 toTime;
        uint32 count;
    }

    /// @notice Whether an address may anchor roots.
    mapping(address account => bool) public isOperator;

    /// @notice Number of roots anchored so far.
    uint256 public anchorCount;

    mapping(bytes32 root => Anchor) private _anchors;

    /// @notice The owner granted or revoked operator rights.
    event OperatorUpdated(address indexed operator, bool allowed);
    /// @notice An operator anchored a batch root covering receipts settled in [fromTime, toTime].
    event RootAnchored(
        bytes32 indexed root, address indexed operator, uint64 fromTime, uint64 toTime, uint32 count, string uri
    );

    error NotOperator(address caller);
    error ZeroOperator();
    error ZeroRoot();
    error RootAlreadyAnchored(bytes32 root);
    error RootNotAnchored(bytes32 root);
    error InvalidPeriod(uint64 fromTime, uint64 toTime);
    error PeriodInFuture(uint64 toTime);
    error ZeroCount();
    error EmptyUri();
    error UriTooLong(uint256 length);

    modifier onlyOperator() {
        _checkOperator();
        _;
    }

    /// @param initialOwner Owner (Ownable2Step).
    /// @param initialGuardian Guardian (may be zero).
    /// @param initialOperator First operator (may be zero to add operators later).
    constructor(address initialOwner, address initialGuardian, address initialOperator)
        KolyAdmin(initialOwner, initialGuardian)
    {
        if (initialOperator != address(0)) {
            isOperator[initialOperator] = true;
            emit OperatorUpdated(initialOperator, true);
        }
    }

    function _checkOperator() private view {
        if (!isOperator[msg.sender]) revert NotOperator(msg.sender);
    }

    // ----------------------------------------------------------------------------------------------------------
    // Admin
    // ----------------------------------------------------------------------------------------------------------

    /// @notice Owner grants or revokes operator rights. Emits even if the value does not change.
    function setOperator(address operator, bool allowed) external onlyOwner {
        if (operator == address(0)) revert ZeroOperator();
        isOperator[operator] = allowed;
        emit OperatorUpdated(operator, allowed);
    }

    // ----------------------------------------------------------------------------------------------------------
    // Operator
    // ----------------------------------------------------------------------------------------------------------

    /// @notice Anchor a batch root. Each root can be anchored once. Blocked while paused.
    /// @param merkleRoot Root of the receipt tree (non-zero).
    /// @param fromTime Earliest `settledAt` in the batch (unix seconds).
    /// @param toTime Latest `settledAt` in the batch; `fromTime <= toTime <= block.timestamp + MAX_FUTURE_SKEW`.
    /// @param count Number of leaves in the batch (non-zero).
    /// @param uri Where the full batch (all receipts) can be downloaded; 1..MAX_URI_LENGTH bytes.
    function anchor(bytes32 merkleRoot, uint64 fromTime, uint64 toTime, uint32 count, string calldata uri)
        external
        onlyOperator
        whenNotPaused
    {
        if (merkleRoot == bytes32(0)) revert ZeroRoot();
        if (_anchors[merkleRoot].anchoredAt != 0) revert RootAlreadyAnchored(merkleRoot);
        if (fromTime > toTime) revert InvalidPeriod(fromTime, toTime);
        if (toTime > block.timestamp + MAX_FUTURE_SKEW) revert PeriodInFuture(toTime);
        if (count == 0) revert ZeroCount();
        uint256 uriLen = bytes(uri).length;
        if (uriLen == 0) revert EmptyUri();
        if (uriLen > MAX_URI_LENGTH) revert UriTooLong(uriLen);

        _anchors[merkleRoot] =
            Anchor({anchoredAt: uint64(block.timestamp), fromTime: fromTime, toTime: toTime, count: count});
        unchecked {
            ++anchorCount;
        }
        emit RootAnchored(merkleRoot, msg.sender, fromTime, toTime, count, uri);
    }

    // ----------------------------------------------------------------------------------------------------------
    // Views
    // ----------------------------------------------------------------------------------------------------------

    /// @notice Whether `root` has been anchored.
    function isAnchored(bytes32 root) public view returns (bool) {
        return _anchors[root].anchoredAt != 0;
    }

    /// @notice Stored data for an anchored root. Reverts if the root is not anchored.
    function getAnchor(bytes32 root) external view returns (Anchor memory a) {
        a = _anchors[root];
        if (a.anchoredAt == 0) revert RootNotAnchored(root);
    }

    /// @notice True if `root` is anchored and `proof` proves `leaf` is in it (sorted-pair hashing).
    /// @dev `leaf` must already be the double-hashed leaf described in the contract NatSpec.
    ///      Returns false (does not revert) for roots that are not anchored.
    function verify(bytes32 root, bytes32 leaf, bytes32[] calldata proof) external view returns (bool) {
        if (!isAnchored(root)) return false;
        return MerkleProof.verifyCalldata(proof, root, leaf);
    }

    /// @notice Like `verify`, but takes the receipt fields, builds the leaf, and also requires
    ///         `settledAt` to fall inside the anchored period.
    function verifyReceipt(bytes32 root, Receipt calldata receipt, bytes32[] calldata proof)
        external
        view
        returns (bool)
    {
        Anchor memory a = _anchors[root];
        if (a.anchoredAt == 0) return false;
        if (receipt.settledAt < a.fromTime || receipt.settledAt > a.toTime) return false;
        return MerkleProof.verifyCalldata(proof, root, receiptLeaf(receipt));
    }

    /// @notice Leaf for a receipt (version 1 encoding). Servers can call this to cross-check their encoder.
    function receiptLeaf(Receipt calldata r) public pure returns (bytes32) {
        return keccak256(
            bytes.concat(
                keccak256(
                    abi.encode(r.network, r.txRef, r.payer, r.payTo, r.amount, r.listingId, r.skillIdHash, r.settledAt)
                )
            )
        );
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Hashes} from "@openzeppelin/contracts/utils/cryptography/Hashes.sol";
import {KolyReceipts} from "../src/KolyReceipts.sol";
import {TestBase} from "./utils/TestBase.sol";
import {MerkleBuilder} from "./utils/MerkleBuilder.sol";

contract KolyReceiptsTest is TestBase {
    event OperatorUpdated(address indexed operator, bool allowed);
    event RootAnchored(
        bytes32 indexed root, address indexed operator, uint64 fromTime, uint64 toTime, uint32 count, string uri
    );

    string internal constant BATCH_URI = "https://koly.example/receipts/2026-12-14.json";
    uint64 internal constant NOW = 1_800_000_000;

    function setUp() public {
        _deploy();
        vm.warp(NOW);
    }

    function _leaves(uint256 n) internal view returns (bytes32[] memory leaves) {
        leaves = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            leaves[i] = receipts.receiptLeaf(_receipt(i));
        }
    }

    function _anchor(bytes32 root) internal {
        vm.prank(operator);
        receipts.anchor(root, NOW - 3600, NOW, 1, BATCH_URI);
    }

    // ------------------------------------------------------------------ deployment / operators

    function test_constructor_setsRoles() public view {
        assertEq(receipts.owner(), owner);
        assertEq(receipts.guardian(), guardian);
        assertTrue(receipts.isOperator(operator));
        assertFalse(receipts.isOperator(stranger));
        assertEq(receipts.anchorCount(), 0);
        assertEq(receipts.MAX_URI_LENGTH(), 512);
        assertEq(receipts.MAX_FUTURE_SKEW(), 1 hours);
    }

    function test_constructor_emitsOperatorUpdated() public {
        vm.expectEmit(true, false, false, true);
        emit OperatorUpdated(operator, true);
        new KolyReceipts(owner, guardian, operator);
    }

    function test_constructor_withoutOperator() public {
        vm.recordLogs();
        KolyReceipts r = new KolyReceipts(owner, address(0), address(0));
        assertEq(vm.getRecordedLogs().length, 2, "OwnershipTransferred + GuardianUpdated only");
        assertFalse(r.isOperator(address(0)));
        assertEq(r.guardian(), address(0));
    }

    function test_constructor_revertsOnZeroOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new KolyReceipts(address(0), guardian, operator);
    }

    function test_setOperator_grantAndRevoke() public {
        vm.startPrank(owner);
        vm.expectEmit(true, false, false, true);
        emit OperatorUpdated(stranger, true);
        receipts.setOperator(stranger, true);
        assertTrue(receipts.isOperator(stranger));

        vm.expectEmit(true, false, false, true);
        emit OperatorUpdated(stranger, false);
        receipts.setOperator(stranger, false);
        assertFalse(receipts.isOperator(stranger));
        vm.stopPrank();
    }

    function test_setOperator_revertsForNonOwner() public {
        address[3] memory callers = [stranger, guardian, operator];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, callers[i]));
            receipts.setOperator(callers[i], true);
        }
    }

    function test_setOperator_revertsOnZero() public {
        vm.prank(owner);
        vm.expectRevert(KolyReceipts.ZeroOperator.selector);
        receipts.setOperator(address(0), true);
    }

    function test_revokedOperatorCannotAnchor() public {
        vm.prank(owner);
        receipts.setOperator(operator, false);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(KolyReceipts.NotOperator.selector, operator));
        receipts.anchor(keccak256("r"), NOW, NOW, 1, BATCH_URI);
    }

    // ------------------------------------------------------------------ anchor

    function test_anchor_storesAndEmits() public {
        bytes32 root = keccak256("root");
        vm.expectEmit(true, true, false, true);
        emit RootAnchored(root, operator, NOW - 86_400, NOW - 1, 42, BATCH_URI);
        vm.prank(operator);
        receipts.anchor(root, NOW - 86_400, NOW - 1, 42, BATCH_URI);

        assertTrue(receipts.isAnchored(root));
        KolyReceipts.Anchor memory a = receipts.getAnchor(root);
        assertEq(a.anchoredAt, NOW);
        assertEq(a.fromTime, NOW - 86_400);
        assertEq(a.toTime, NOW - 1);
        assertEq(a.count, 42);
        assertEq(receipts.anchorCount(), 1);
    }

    function test_anchor_multipleRoots() public {
        _anchor(keccak256("a"));
        _anchor(keccak256("b"));
        assertEq(receipts.anchorCount(), 2);
    }

    function test_anchor_acceptsBoundaries() public {
        vm.startPrank(operator);
        receipts.anchor(keccak256("1"), 0, 0, 1, "u");
        receipts.anchor(keccak256("2"), NOW, NOW + 1 hours, type(uint32).max, _repeat("u", 512));
        vm.stopPrank();
    }

    function test_anchor_revertsForNonOperator() public {
        address[3] memory callers = [stranger, owner, guardian];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(KolyReceipts.NotOperator.selector, callers[i]));
            receipts.anchor(keccak256("r"), NOW, NOW, 1, BATCH_URI);
        }
    }

    function test_anchor_revertsWhenPaused() public {
        vm.prank(guardian);
        receipts.pause();
        vm.prank(operator);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        receipts.anchor(keccak256("r"), NOW, NOW, 1, BATCH_URI);
    }

    function test_anchor_revertsOnZeroRoot() public {
        vm.prank(operator);
        vm.expectRevert(KolyReceipts.ZeroRoot.selector);
        receipts.anchor(bytes32(0), NOW, NOW, 1, BATCH_URI);
    }

    function test_anchor_revertsOnDuplicateRoot() public {
        bytes32 root = keccak256("r");
        _anchor(root);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(KolyReceipts.RootAlreadyAnchored.selector, root));
        receipts.anchor(root, NOW - 10, NOW - 5, 3, "https://other");
        // Also by a different operator.
        vm.prank(owner);
        receipts.setOperator(stranger, true);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(KolyReceipts.RootAlreadyAnchored.selector, root));
        receipts.anchor(root, NOW, NOW, 1, BATCH_URI);
    }

    function test_anchor_revertsOnInvalidPeriod() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(KolyReceipts.InvalidPeriod.selector, NOW, NOW - 1));
        receipts.anchor(keccak256("r"), NOW, NOW - 1, 1, BATCH_URI);
    }

    function test_anchor_revertsOnFuturePeriod() public {
        uint64 toTime = NOW + 1 hours + 1;
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(KolyReceipts.PeriodInFuture.selector, toTime));
        receipts.anchor(keccak256("r"), NOW, toTime, 1, BATCH_URI);
    }

    function test_anchor_revertsOnZeroCount() public {
        vm.prank(operator);
        vm.expectRevert(KolyReceipts.ZeroCount.selector);
        receipts.anchor(keccak256("r"), NOW, NOW, 0, BATCH_URI);
    }

    function test_anchor_revertsOnEmptyUri() public {
        vm.prank(operator);
        vm.expectRevert(KolyReceipts.EmptyUri.selector);
        receipts.anchor(keccak256("r"), NOW, NOW, 1, "");
    }

    function test_anchor_revertsOnUriTooLong() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(KolyReceipts.UriTooLong.selector, 513));
        receipts.anchor(keccak256("r"), NOW, NOW, 1, _repeat("u", 513));
    }

    // ------------------------------------------------------------------ views

    function test_getAnchor_revertsWhenUnknown() public {
        bytes32 root = keccak256("nope");
        vm.expectRevert(abi.encodeWithSelector(KolyReceipts.RootNotAnchored.selector, root));
        receipts.getAnchor(root);
        assertFalse(receipts.isAnchored(root));
    }

    /// @dev Known-answer vector, also listed in README.md. Cross-checked off-chain with `cast`.
    function test_receiptLeaf_knownVector() public view {
        KolyReceipts.Receipt memory r = _vector();
        bytes32 inner = keccak256(
            abi.encode(r.network, r.txRef, r.payer, r.payTo, r.amount, r.listingId, r.skillIdHash, r.settledAt)
        );
        bytes32 expected = keccak256(abi.encode(inner));
        assertEq(receipts.receiptLeaf(r), expected);
        // Encoding the struct directly is identical (all fields are static).
        assertEq(keccak256(abi.encode(r)), inner);
        assertEq(receipts.receiptLeaf(r), 0xebde64546a801511ffe5290fb09b7ab1c2f431ab7547472687d176354db43be3);
    }

    function test_verify_singleLeafTree() public {
        bytes32 leaf = receipts.receiptLeaf(_receipt(0));
        _anchor(leaf);
        assertTrue(receipts.verify(leaf, leaf, new bytes32[](0)));
    }

    function test_verify_twoLeafTree() public {
        bytes32[] memory leaves = _leaves(2);
        bytes32 root = Hashes.commutativeKeccak256(leaves[0], leaves[1]);
        assertEq(MerkleBuilder.root(leaves), root);
        _anchor(root);
        bytes32[] memory p = new bytes32[](1);
        p[0] = leaves[1];
        assertTrue(receipts.verify(root, leaves[0], p));
        p[0] = leaves[0];
        assertTrue(receipts.verify(root, leaves[1], p));
    }

    function test_verify_largerTree() public {
        bytes32[] memory leaves = _leaves(13);
        bytes32 root = MerkleBuilder.root(leaves);
        vm.prank(operator);
        receipts.anchor(root, 1_700_000_000, 1_700_000_012, 13, BATCH_URI);
        for (uint256 i; i < leaves.length; ++i) {
            bytes32[] memory p = MerkleBuilder.proof(leaves, i);
            assertTrue(receipts.verify(root, leaves[i], p));
            assertTrue(receipts.verifyReceipt(root, _receipt(i), p));
        }
    }

    function test_verify_falseForUnanchoredRoot() public view {
        bytes32 leaf = receipts.receiptLeaf(_receipt(0));
        assertFalse(receipts.verify(leaf, leaf, new bytes32[](0)));
        assertFalse(receipts.verifyReceipt(leaf, _receipt(0), new bytes32[](0)));
    }

    function test_verify_falseForWrongLeafOrProof() public {
        bytes32[] memory leaves = _leaves(4);
        bytes32 root = MerkleBuilder.root(leaves);
        _anchor(root);
        bytes32[] memory p = MerkleBuilder.proof(leaves, 0);
        assertFalse(receipts.verify(root, leaves[1], p), "wrong leaf");
        assertFalse(receipts.verify(root, keccak256("x"), p), "foreign leaf");
        p[0] = keccak256("bad");
        assertFalse(receipts.verify(root, leaves[0], p), "bad proof");
    }

    function test_verify_rejectsInnerHashAsLeaf() public {
        // The single-hashed value must not verify: only the double-hashed leaf is in the tree.
        KolyReceipts.Receipt memory r = _receipt(0);
        bytes32 leaf = receipts.receiptLeaf(r);
        _anchor(leaf);
        assertFalse(receipts.verify(leaf, keccak256(abi.encode(r)), new bytes32[](0)));
    }

    function test_verify_rejectsInternalNodeAsLeaf() public {
        bytes32[] memory leaves = _leaves(4);
        bytes32 root = MerkleBuilder.root(leaves);
        _anchor(root);
        bytes32 node01 = Hashes.commutativeKeccak256(leaves[0], leaves[1]);
        bytes32 node23 = Hashes.commutativeKeccak256(leaves[2], leaves[3]);
        bytes32[] memory p = new bytes32[](1);
        p[0] = node23;
        // MerkleProof itself accepts an internal node with a shortened proof; the defense is that no receipt
        // can hash to that node, because receiptLeaf always double-hashes a 256-byte encoding.
        assertTrue(receipts.verify(root, node01, p));
        assertFalse(receipts.verifyReceipt(root, _receipt(0), p));
    }

    function test_verifyReceipt_checksPeriod() public {
        bytes32[] memory leaves = _leaves(4);
        bytes32 root = MerkleBuilder.root(leaves);
        // Receipts settle at 1_700_000_000 + i. Anchor a period that excludes i = 0 and i = 3.
        vm.prank(operator);
        receipts.anchor(root, 1_700_000_001, 1_700_000_002, 4, BATCH_URI);
        assertFalse(receipts.verifyReceipt(root, _receipt(0), MerkleBuilder.proof(leaves, 0)));
        assertTrue(receipts.verifyReceipt(root, _receipt(1), MerkleBuilder.proof(leaves, 1)));
        assertTrue(receipts.verifyReceipt(root, _receipt(2), MerkleBuilder.proof(leaves, 2)));
        assertFalse(receipts.verifyReceipt(root, _receipt(3), MerkleBuilder.proof(leaves, 3)));
        // verify() does not look at the period.
        assertTrue(receipts.verify(root, leaves[0], MerkleBuilder.proof(leaves, 0)));
    }

    function test_verifyReceipt_falseForTamperedField() public {
        bytes32[] memory leaves = _leaves(4);
        bytes32 root = MerkleBuilder.root(leaves);
        vm.prank(operator);
        receipts.anchor(root, 0, NOW, 4, BATCH_URI);
        bytes32[] memory p = MerkleBuilder.proof(leaves, 2);
        KolyReceipts.Receipt memory r = _receipt(2);
        assertTrue(receipts.verifyReceipt(root, r, p));
        r.amount += 1;
        assertFalse(receipts.verifyReceipt(root, r, p));
    }

    function test_receipts_holdsNoFunds() public {
        vm.deal(buyer, 1 ether);
        vm.prank(buyer);
        (bool ok,) = address(receipts).call{value: 1}("");
        assertFalse(ok);
        assertEq(address(receipts).balance, 0);
    }

    function _vector() internal pure returns (KolyReceipts.Receipt memory) {
        return KolyReceipts.Receipt({
            network: keccak256("eip155:99901"),
            txRef: 0x1111111111111111111111111111111111111111111111111111111111111111,
            payer: 0x2222222222222222222222222222222222222222,
            payTo: 0x3333333333333333333333333333333333333333,
            amount: 1_000_000_000_000_000, // 0.001 HYPE
            listingId: 7,
            skillIdHash: keccak256("summarize"),
            settledAt: 1_797_254_292
        });
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {KolyReceipts} from "../src/KolyReceipts.sol";
import {TestBase} from "./utils/TestBase.sol";
import {MerkleBuilder} from "./utils/MerkleBuilder.sol";

contract KolyReceiptsFuzzTest is TestBase {
    string internal constant BATCH_URI = "https://koly.example/receipts/batch.json";

    function setUp() public {
        _deploy();
        vm.warp(1_800_000_000);
    }

    function _leaves(uint256 n, uint256 salt) internal view returns (bytes32[] memory leaves) {
        leaves = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            KolyReceipts.Receipt memory r = _receipt(i);
            r.txRef = keccak256(abi.encode(salt, i));
            leaves[i] = receipts.receiptLeaf(r);
        }
    }

    function testFuzz_anchor_period(uint64 fromTime, uint64 toTime, uint32 count) public {
        uint256 limit = block.timestamp + 1 hours;
        bytes32 root = keccak256(abi.encode(fromTime, toTime, count));
        vm.prank(operator);
        if (fromTime > toTime) {
            vm.expectRevert(abi.encodeWithSelector(KolyReceipts.InvalidPeriod.selector, fromTime, toTime));
        } else if (toTime > limit) {
            vm.expectRevert(abi.encodeWithSelector(KolyReceipts.PeriodInFuture.selector, toTime));
        } else if (count == 0) {
            vm.expectRevert(KolyReceipts.ZeroCount.selector);
        }
        receipts.anchor(root, fromTime, toTime, count, BATCH_URI);
        if (fromTime <= toTime && toTime <= limit && count > 0) {
            KolyReceipts.Anchor memory a = receipts.getAnchor(root);
            assertEq(a.fromTime, fromTime);
            assertEq(a.toTime, toTime);
            assertEq(a.count, count);
            assertEq(a.anchoredAt, block.timestamp);
        }
    }

    function testFuzz_anchor_uriLength(uint256 len) public {
        len = _bound(len, 0, 1024);
        vm.prank(operator);
        if (len == 0) vm.expectRevert(KolyReceipts.EmptyUri.selector);
        else if (len > 512) vm.expectRevert(abi.encodeWithSelector(KolyReceipts.UriTooLong.selector, len));
        receipts.anchor(keccak256("r"), 0, 0, 1, _repeat("u", len));
    }

    function testFuzz_anchor_onlyOnce(bytes32 root, uint64 t1, uint64 t2) public {
        vm.assume(root != bytes32(0));
        t1 = uint64(_bound(t1, 0, block.timestamp));
        t2 = uint64(_bound(t2, t1, block.timestamp));
        vm.startPrank(operator);
        receipts.anchor(root, t1, t2, 1, BATCH_URI);
        vm.expectRevert(abi.encodeWithSelector(KolyReceipts.RootAlreadyAnchored.selector, root));
        receipts.anchor(root, t1, t2, 1, BATCH_URI);
        vm.stopPrank();
        assertEq(receipts.anchorCount(), 1);
    }

    function testFuzz_anchor_onlyOperator(address caller) public {
        vm.assume(caller != operator);
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(KolyReceipts.NotOperator.selector, caller));
        receipts.anchor(keccak256("r"), 0, 0, 1, BATCH_URI);
    }

    function testFuzz_setOperator_onlyOwner(address caller, address who) public {
        vm.assume(caller != owner);
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
        receipts.setOperator(who, true);
    }

    /// @dev Random tree size and leaf: every proof built off-chain verifies against the anchored root.
    function testFuzz_verify_roundTrip(uint256 n, uint256 index, uint256 salt) public {
        n = _bound(n, 1, 64);
        index = _bound(index, 0, n - 1);
        bytes32[] memory leaves = _leaves(n, salt);
        bytes32 root = MerkleBuilder.root(leaves);
        vm.prank(operator);
        receipts.anchor(root, 0, uint64(block.timestamp), uint32(n), BATCH_URI);

        bytes32[] memory p = MerkleBuilder.proof(leaves, index);
        assertTrue(receipts.verify(root, leaves[index], p));

        KolyReceipts.Receipt memory r = _receipt(index);
        r.txRef = keccak256(abi.encode(salt, index));
        assertTrue(receipts.verifyReceipt(root, r, p));
    }

    /// @dev Flipping any bit of any proof element, or of the leaf, makes verification fail.
    function testFuzz_verify_tamperedProofFails(uint256 n, uint256 index, uint256 salt, uint256 pos, uint8 bit) public {
        n = _bound(n, 2, 64);
        index = _bound(index, 0, n - 1);
        bytes32[] memory leaves = _leaves(n, salt);
        bytes32 root = MerkleBuilder.root(leaves);
        vm.prank(operator);
        receipts.anchor(root, 0, uint64(block.timestamp), uint32(n), BATCH_URI);

        bytes32[] memory p = MerkleBuilder.proof(leaves, index);
        pos = _bound(pos, 0, p.length); // p.length means "tamper with the leaf"
        bytes32 mask = bytes32(uint256(1) << bit);
        bytes32 leaf = leaves[index];
        if (pos == p.length) leaf ^= mask;
        else p[pos] ^= mask;
        assertFalse(receipts.verify(root, leaf, p));
    }

    function testFuzz_verify_unanchoredRootAlwaysFalse(bytes32 root, bytes32 leaf, bytes32[] memory proof) public view {
        assertFalse(receipts.verify(root, leaf, proof));
    }

    function testFuzz_receiptLeaf_matchesSpec(KolyReceipts.Receipt memory r) public view {
        bytes32 expected = keccak256(
            bytes.concat(
                keccak256(
                    abi.encode(r.network, r.txRef, r.payer, r.payTo, r.amount, r.listingId, r.skillIdHash, r.settledAt)
                )
            )
        );
        assertEq(receipts.receiptLeaf(r), expected);
    }

    function testFuzz_verifyReceipt_period(uint64 settledAt, uint64 fromTime, uint64 toTime) public {
        fromTime = uint64(_bound(fromTime, 0, block.timestamp));
        toTime = uint64(_bound(toTime, fromTime, block.timestamp));
        KolyReceipts.Receipt memory r = _receipt(0);
        r.settledAt = settledAt;
        bytes32 leaf = receipts.receiptLeaf(r);
        vm.prank(operator);
        receipts.anchor(leaf, fromTime, toTime, 1, BATCH_URI);
        bool inside = settledAt >= fromTime && settledAt <= toTime;
        assertEq(receipts.verifyReceipt(leaf, r, new bytes32[](0)), inside);
        assertTrue(receipts.verify(leaf, leaf, new bytes32[](0)));
    }
}

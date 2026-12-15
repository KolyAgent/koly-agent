// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {KolyRegistry} from "../../src/KolyRegistry.sol";
import {KolyReceipts} from "../../src/KolyReceipts.sol";
import {TestBase} from "../utils/TestBase.sol";
import {RegistryHandler} from "./RegistryHandler.sol";
import {ReceiptsHandler} from "./ReceiptsHandler.sol";

contract RegistryInvariantTest is StdInvariant, TestBase {
    RegistryHandler internal handler;

    function setUp() public {
        _deploy();
        vm.warp(1_800_000_000);
        handler = new RegistryHandler(registry, owner, guardian);
        targetContract(address(handler));
    }

    function invariant_listingCountOnlyGrows() public view {
        assertFalse(handler.countDecreased());
        assertGe(registry.listingCount(), handler.lastSeenCount());
        assertEq(registry.listingCount(), handler.ghostRegistered());
    }

    function invariant_suspendedListingIsNeverActive() public view {
        uint256 n = registry.listingCount();
        for (uint256 id = 1; id <= n; ++id) {
            KolyRegistry.Listing memory l = registry.getListing(id);
            assertFalse(l.suspended && l.active);
            assertEq(registry.isActive(id), l.active && !l.suspended);
        }
        assertFalse(handler.suspendedReactivated());
    }

    function invariant_listingsAreWellFormed() public view {
        uint256 n = registry.listingCount();
        for (uint256 id = 1; id <= n; ++id) {
            KolyRegistry.Listing memory l = registry.getListing(id);
            assertTrue(l.seller != address(0));
            assertTrue(l.payTo != address(0));
            assertTrue(registry.pendingSellerOf(id) != l.seller, "pending seller is never the seller");
            assertLe(l.createdAt, l.updatedAt);
        }
    }

    function invariant_pauseOnlyBlocksNewActivity() public view {
        assertFalse(handler.pausedRegistered(), "register/reactivate succeeded while paused");
        assertFalse(handler.pauseBlockedSellerExit(), "update/deactivate failed");
    }

    function invariant_noFundsHeld() public view {
        assertEq(address(registry).balance, 0);
    }
}

contract ReceiptsInvariantTest is StdInvariant, TestBase {
    ReceiptsHandler internal handler;

    function setUp() public {
        _deploy();
        vm.warp(1_800_000_000);
        handler = new ReceiptsHandler(receipts, owner, guardian, operator);
        targetContract(address(handler));
    }

    function invariant_rootAnchoredAtMostOnce() public view {
        assertFalse(handler.duplicateAccepted(), "duplicate root accepted");
        assertFalse(handler.validAnchorFailed(), "valid anchor rejected");
        assertEq(receipts.anchorCount(), handler.ghostAnchored());
        uint256 anchored;
        for (uint256 i; i < handler.POOL(); ++i) {
            bytes32 root = handler.pool(i);
            if (!receipts.isAnchored(root)) continue;
            anchored++;
            KolyReceipts.Anchor memory a = receipts.getAnchor(root);
            (uint64 at, uint64 fromTime, uint64 toTime, uint32 count) = handler.firstAnchor(root);
            assertEq(a.anchoredAt, at, "anchor data never overwritten");
            assertEq(a.fromTime, fromTime);
            assertEq(a.toTime, toTime);
            assertEq(a.count, count);
        }
        assertEq(anchored, receipts.anchorCount());
    }

    function invariant_accessAndPauseRespected() public view {
        assertFalse(handler.pausedAnchorAccepted());
        assertFalse(handler.revokedAnchorAccepted());
    }

    function invariant_noFundsHeld() public view {
        assertEq(address(receipts).balance, 0);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {KolyAdmin} from "../src/KolyAdmin.sol";
import {KolyRegistry} from "../src/KolyRegistry.sol";
import {TestBase} from "./utils/TestBase.sol";

contract KolyRegistryFuzzTest is TestBase {
    function setUp() public {
        _deploy();
        vm.warp(1_800_000_000);
    }

    function _notRole(address a) internal view returns (bool) {
        return a != owner && a != guardian && a != address(0);
    }

    // ------------------------------------------------------------------ input bounds

    function testFuzz_register_urlLength(uint256 len) public {
        len = _bound(len, 0, 1024);
        string memory url = len == 0 ? "" : len < 9 ? _repeat("h", len) : _httpsUrlOfLength(len);
        vm.prank(seller);
        if (len == 0) {
            vm.expectRevert(KolyRegistry.EmptyUrl.selector);
        } else if (len > 512) {
            vm.expectRevert(abi.encodeWithSelector(KolyRegistry.UrlTooLong.selector, len));
        } else if (len < 9) {
            vm.expectRevert(KolyRegistry.UrlNotHttps.selector);
        }
        registry.register(url, META, META_HASH, payTo);
    }

    function testFuzz_register_metadataUriLength(uint256 len) public {
        len = _bound(len, 0, 1024);
        vm.prank(seller);
        if (len > 512) vm.expectRevert(abi.encodeWithSelector(KolyRegistry.MetadataUriTooLong.selector, len));
        registry.register(URL, _repeat("m", len), META_HASH, payTo);
    }

    /// @dev Arbitrary bytes after "https://": accepted iff every byte is visible ASCII.
    function testFuzz_register_urlCharacters(bytes memory tail) public {
        vm.assume(tail.length > 0 && tail.length <= 504);
        bytes memory url = abi.encodePacked("https://", tail);
        uint256 bad = type(uint256).max;
        for (uint256 i; i < tail.length; ++i) {
            if (uint8(tail[i]) < 0x21 || uint8(tail[i]) > 0x7e) {
                bad = i + 8;
                break;
            }
        }
        vm.prank(seller);
        if (bad != type(uint256).max) {
            vm.expectRevert(abi.encodeWithSelector(KolyRegistry.InvalidCharacter.selector, bad));
        }
        registry.register(string(url), META, META_HASH, payTo);
    }

    function testFuzz_register_singleByteInMetadata(uint8 c) public {
        vm.prank(seller);
        if (c < 0x21 || c > 0x7e) {
            vm.expectRevert(abi.encodeWithSelector(KolyRegistry.InvalidCharacter.selector, 0));
        }
        registry.register(URL, string(abi.encodePacked(bytes1(c))), META_HASH, payTo);
    }

    function testFuzz_register_storesInputs(address who, address to, bytes32 h, uint64 ts) public {
        vm.assume(who != address(0) && to != address(0));
        vm.warp(ts);
        vm.prank(who);
        uint256 id = registry.register(URL, META, h, to);
        KolyRegistry.Listing memory l = registry.getListing(id);
        assertEq(l.seller, who);
        assertEq(l.payTo, to);
        assertEq(l.metadataHash, h);
        assertEq(l.createdAt, ts);
        assertTrue(l.active);
    }

    // ------------------------------------------------------------------ access control

    function testFuzz_sellerFunctions_rejectOthers(address caller) public {
        vm.assume(caller != seller);
        uint256 id = _register(seller);
        bytes memory err = abi.encodeWithSelector(KolyRegistry.NotSeller.selector, id, caller);

        vm.startPrank(caller);
        vm.expectRevert(err);
        registry.update(id, URL2, META2, META_HASH2, payTo);
        vm.expectRevert(err);
        registry.deactivate(id);
        vm.expectRevert(err);
        registry.reactivate(id);
        vm.expectRevert(err);
        registry.offerTransfer(id, caller == address(0) ? stranger : caller);
        vm.expectRevert(err);
        registry.cancelTransfer(id);
        vm.stopPrank();
    }

    function testFuzz_suspend_onlyGuardian(address caller) public {
        vm.assume(caller != guardian);
        uint256 id = _register(seller);
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(KolyAdmin.NotGuardian.selector, caller));
        registry.suspend(id, "x");
    }

    function testFuzz_liftSuspension_onlyOwner(address caller) public {
        vm.assume(caller != owner);
        uint256 id = _register(seller);
        vm.prank(guardian);
        registry.suspend(id, "x");
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
        registry.liftSuspension(id);
    }

    function testFuzz_adminFunctions_rejectOthers(address caller) public {
        vm.assume(_notRole(caller));
        vm.startPrank(caller);
        vm.expectRevert(abi.encodeWithSelector(KolyAdmin.NotGuardianOrOwner.selector, caller));
        registry.pause();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
        registry.unpause();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
        registry.setGuardian(caller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
        registry.transferOwnership(caller);
        vm.stopPrank();
    }

    function testFuzz_unknownIdsRevert(uint256 id) public {
        _register(seller);
        vm.assume(id != 1);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, id));
        registry.update(id, URL, META, META_HASH, payTo);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, id));
        registry.suspend(id, "");
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, id));
        registry.getListing(id);
    }

    // ------------------------------------------------------------------ pause never blocks seller exits

    function testFuzz_pauseNeverBlocksUpdateOrDeactivate(address who, address to) public {
        vm.assume(who != address(0) && to != address(0));
        uint256 id = _register(who);
        vm.prank(guardian);
        registry.pause();
        vm.startPrank(who);
        registry.update(id, URL2, META2, META_HASH2, to);
        registry.deactivate(id);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.reactivate(id);
        vm.stopPrank();
        assertEq(registry.payToOf(id), to);
        assertFalse(registry.isActive(id));
    }

    // ------------------------------------------------------------------ transfer

    function testFuzz_transfer(address to, address intruder) public {
        vm.assume(to != address(0) && to != seller && intruder != to);
        uint256 id = _register(seller);
        vm.prank(seller);
        registry.offerTransfer(id, to);

        vm.prank(intruder);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotPendingSeller.selector, id, intruder));
        registry.acceptTransfer(id);

        vm.prank(to);
        registry.acceptTransfer(id);
        assertEq(registry.sellerOf(id), to);
        assertEq(registry.pendingSellerOf(id), address(0));
        assertEq(registry.payToOf(id), payTo);

        if (seller != to) {
            vm.prank(seller);
            vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotSeller.selector, id, seller));
            registry.update(id, URL2, META2, META_HASH2, payTo);
        }
        vm.prank(to);
        registry.update(id, URL2, META2, META_HASH2, to);
        assertEq(registry.payToOf(id), to);
    }

    function testFuzz_transferChain(address[5] memory chain) public {
        uint256 id = _register(seller);
        address current = seller;
        for (uint256 i; i < chain.length; ++i) {
            address next = chain[i];
            vm.prank(current);
            if (next == address(0) || next == current) {
                vm.expectRevert(abi.encodeWithSelector(KolyRegistry.InvalidNewSeller.selector, next));
                registry.offerTransfer(id, next);
                continue;
            }
            registry.offerTransfer(id, next);
            vm.prank(next);
            registry.acceptTransfer(id);
            current = next;
        }
        assertEq(registry.sellerOf(id), current);
        assertTrue(registry.isActive(id));
    }

    // ------------------------------------------------------------------ suspension rules

    /// @dev Drives a random sequence of seller/guardian/owner actions on one listing and checks the
    ///      suspension rules after each step.
    function testFuzz_suspensionRules(uint8[24] memory ops) public {
        uint256 id = _register(seller);
        for (uint256 i; i < ops.length; ++i) {
            KolyRegistry.Listing memory before = registry.getListing(id);
            uint8 op = ops[i] % 6;
            if (op == 0) {
                vm.prank(guardian);
                if (before.suspended) {
                    vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingIsSuspended.selector, id));
                }
                registry.suspend(id, "x");
            } else if (op == 1) {
                vm.prank(owner);
                if (!before.suspended) {
                    vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotSuspended.selector, id));
                }
                registry.liftSuspension(id);
            } else if (op == 2) {
                vm.prank(seller);
                if (before.suspended) {
                    vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingIsSuspended.selector, id));
                } else if (before.active) {
                    vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingAlreadyActive.selector, id));
                }
                registry.reactivate(id);
            } else if (op == 3) {
                vm.prank(seller);
                if (!before.active) {
                    vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotActive.selector, id));
                }
                registry.deactivate(id);
            } else if (op == 4) {
                vm.prank(seller);
                registry.update(id, URL2, META2, META_HASH2, payTo);
                KolyRegistry.Listing memory afterUpdate = registry.getListing(id);
                assertEq(afterUpdate.suspended, before.suspended, "update keeps suspension");
                assertEq(afterUpdate.active, before.active, "update keeps status");
            } else {
                vm.prank(seller);
                if (before.suspended) {
                    vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingIsSuspended.selector, id));
                }
                registry.offerTransfer(id, stranger);
            }
            KolyRegistry.Listing memory l = registry.getListing(id);
            assertFalse(l.suspended && l.active, "suspended listing is never active");
            assertEq(registry.isActive(id), l.active);
            if (op == 1 && before.suspended) assertFalse(l.active, "lifting does not reactivate");
            assertEq(l.seller, seller, "no transfer accepted");
        }
    }
}

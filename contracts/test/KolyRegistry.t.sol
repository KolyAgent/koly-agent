// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {KolyAdmin} from "../src/KolyAdmin.sol";
import {KolyRegistry} from "../src/KolyRegistry.sol";
import {TestBase} from "./utils/TestBase.sol";

contract KolyRegistryTest is TestBase {
    address internal newSeller = makeAddr("newSeller");

    event ListingRegistered(
        uint256 indexed id,
        address indexed seller,
        address indexed payTo,
        string url,
        string metadataURI,
        bytes32 metadataHash
    );
    event ListingUpdated(
        uint256 indexed id,
        address indexed seller,
        address indexed payTo,
        string url,
        string metadataURI,
        bytes32 metadataHash
    );
    event ListingDeactivated(uint256 indexed id, address indexed seller);
    event ListingReactivated(uint256 indexed id, address indexed seller);
    event ListingTransferOffered(uint256 indexed id, address indexed from, address indexed to);
    event ListingTransferCancelled(uint256 indexed id, address indexed from, address indexed to);
    event ListingTransferred(uint256 indexed id, address indexed from, address indexed to);
    event ListingSuspended(uint256 indexed id, address indexed guardian, string reason);
    event ListingSuspensionLifted(uint256 indexed id, address indexed owner);

    function setUp() public {
        _deploy();
        vm.warp(1_800_000_000);
    }

    // ------------------------------------------------------------------ deployment

    function test_constructor_setsRoles() public view {
        assertEq(registry.owner(), owner);
        assertEq(registry.guardian(), guardian);
        assertEq(registry.listingCount(), 0);
        assertFalse(registry.paused());
        assertEq(registry.MAX_URL_LENGTH(), 512);
        assertEq(registry.MAX_METADATA_URI_LENGTH(), 512);
        assertEq(registry.MAX_REASON_LENGTH(), 256);
    }

    function test_constructor_emitsGuardianUpdated() public {
        vm.expectEmit(true, true, false, false);
        emit KolyAdmin.GuardianUpdated(address(0), guardian);
        new KolyRegistry(owner, guardian);
    }

    function test_constructor_revertsOnZeroOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new KolyRegistry(address(0), guardian);
    }

    // ------------------------------------------------------------------ register

    function test_register_storesListing() public {
        vm.expectEmit(true, true, true, true);
        emit ListingRegistered(1, seller, payTo, URL, META, META_HASH);
        uint256 id = _register(seller);

        assertEq(id, 1);
        assertEq(registry.listingCount(), 1);
        KolyRegistry.Listing memory l = registry.getListing(id);
        assertEq(l.seller, seller);
        assertEq(l.payTo, payTo);
        assertTrue(l.active);
        assertFalse(l.suspended);
        assertEq(l.metadataHash, META_HASH);
        assertEq(l.createdAt, block.timestamp);
        assertEq(l.updatedAt, block.timestamp);
        assertTrue(registry.isActive(id));
        assertEq(registry.sellerOf(id), seller);
        assertEq(registry.payToOf(id), payTo);
        assertEq(registry.pendingSellerOf(id), address(0));
    }

    function test_register_incrementsIds() public {
        assertEq(_register(seller), 1);
        assertEq(_register(stranger), 2);
        assertEq(_register(seller), 3);
        assertEq(registry.listingCount(), 3);
        assertEq(registry.sellerOf(2), stranger);
    }

    function test_register_allowsEmptyMetadataUriAndZeroHash() public {
        vm.prank(seller);
        uint256 id = registry.register(URL, "", bytes32(0), payTo);
        assertEq(registry.getListing(id).metadataHash, bytes32(0));
    }

    function test_register_acceptsMaxLengths() public {
        vm.prank(seller);
        registry.register(_httpsUrlOfLength(512), _repeat("m", 512), META_HASH, payTo);
        assertEq(registry.listingCount(), 1);
    }

    function test_register_acceptsShortestUrl() public {
        vm.prank(seller);
        registry.register("https://a", META, META_HASH, payTo);
    }

    function test_register_revertsWhenPaused() public {
        vm.prank(guardian);
        registry.pause();
        vm.prank(seller);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.register(URL, META, META_HASH, payTo);
    }

    function test_register_revertsOnEmptyUrl() public {
        vm.prank(seller);
        vm.expectRevert(KolyRegistry.EmptyUrl.selector);
        registry.register("", META, META_HASH, payTo);
    }

    function test_register_revertsOnUrlTooLong() public {
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.UrlTooLong.selector, 513));
        registry.register(_httpsUrlOfLength(513), META, META_HASH, payTo);
    }

    function test_register_revertsOnNonHttpsUrl() public {
        string[5] memory bad =
            ["http://example.com", "https://", "HTTPS://example.com", "ftp://x", "javascript:alert(1)"];
        for (uint256 i; i < bad.length; ++i) {
            vm.prank(seller);
            vm.expectRevert(KolyRegistry.UrlNotHttps.selector);
            registry.register(bad[i], META, META_HASH, payTo);
        }
    }

    function test_register_revertsOnShortNonEmptyUrl() public {
        vm.prank(seller);
        vm.expectRevert(KolyRegistry.UrlNotHttps.selector);
        registry.register("h", META, META_HASH, payTo);
    }

    function test_register_revertsOnSpaceInUrl() public {
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.InvalidCharacter.selector, 12));
        registry.register("https://evil example.com", META, META_HASH, payTo);
    }

    function test_register_revertsOnControlCharInUrl() public {
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.InvalidCharacter.selector, 9));
        registry.register(string(abi.encodePacked("https://a", bytes1(0x0a), "b")), META, META_HASH, payTo);
    }

    function test_register_revertsOnNonAsciiInUrl() public {
        // "https://pаypal.com" with a Cyrillic "а" (0xD0 0xB0).
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.InvalidCharacter.selector, 9));
        registry.register(string(hex"68747470733a2f2f70d0b07970616c2e636f6d"), META, META_HASH, payTo);
    }

    function test_register_revertsOnDelInUrl() public {
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.InvalidCharacter.selector, 8));
        registry.register(string(abi.encodePacked("https://", bytes1(0x7f))), META, META_HASH, payTo);
    }

    function test_register_revertsOnMetadataUriTooLong() public {
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.MetadataUriTooLong.selector, 513));
        registry.register(URL, _repeat("m", 513), META_HASH, payTo);
    }

    function test_register_revertsOnInvalidCharInMetadataUri() public {
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.InvalidCharacter.selector, 4));
        registry.register(URL, "ipfs bad", META_HASH, payTo);
    }

    function test_register_revertsOnZeroPayTo() public {
        vm.prank(seller);
        vm.expectRevert(KolyRegistry.ZeroPayTo.selector);
        registry.register(URL, META, META_HASH, address(0));
    }

    // ------------------------------------------------------------------ update

    function test_update_replacesFields() public {
        uint256 id = _register(seller);
        address newPayTo = makeAddr("newPayTo");
        vm.warp(block.timestamp + 100);

        vm.expectEmit(true, true, true, true);
        emit ListingUpdated(id, seller, newPayTo, URL2, META2, META_HASH2);
        vm.prank(seller);
        registry.update(id, URL2, META2, META_HASH2, newPayTo);

        KolyRegistry.Listing memory l = registry.getListing(id);
        assertEq(l.payTo, newPayTo);
        assertEq(l.metadataHash, META_HASH2);
        assertEq(l.updatedAt, block.timestamp);
        assertEq(l.createdAt, block.timestamp - 100);
        assertTrue(l.active);
    }

    function test_update_worksWhilePaused() public {
        uint256 id = _register(seller);
        vm.prank(guardian);
        registry.pause();
        vm.prank(seller);
        registry.update(id, URL2, META2, META_HASH2, payTo);
        assertEq(registry.getListing(id).metadataHash, META_HASH2);
    }

    function test_update_worksWhileSuspended_andKeepsSuspension() public {
        uint256 id = _register(seller);
        vm.prank(guardian);
        registry.suspend(id, "phishing");
        vm.prank(seller);
        registry.update(id, URL2, META2, META_HASH2, payTo);
        KolyRegistry.Listing memory l = registry.getListing(id);
        assertTrue(l.suspended);
        assertFalse(l.active);
    }

    function test_update_worksOnInactiveListing() public {
        uint256 id = _register(seller);
        vm.startPrank(seller);
        registry.deactivate(id);
        registry.update(id, URL2, META2, META_HASH2, payTo);
        vm.stopPrank();
        assertFalse(registry.getListing(id).active);
    }

    function test_update_revertsOnUnknownListing() public {
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 1));
        registry.update(1, URL2, META2, META_HASH2, payTo);
    }

    function test_update_revertsForNonSeller() public {
        uint256 id = _register(seller);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotSeller.selector, id, stranger));
        registry.update(id, URL2, META2, META_HASH2, payTo);
    }

    function test_update_revertsForOwnerAndGuardian() public {
        uint256 id = _register(seller);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotSeller.selector, id, owner));
        registry.update(id, URL2, META2, META_HASH2, payTo);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotSeller.selector, id, guardian));
        registry.update(id, URL2, META2, META_HASH2, payTo);
    }

    function test_update_validatesInputs() public {
        uint256 id = _register(seller);
        vm.startPrank(seller);
        vm.expectRevert(KolyRegistry.EmptyUrl.selector);
        registry.update(id, "", META2, META_HASH2, payTo);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.UrlTooLong.selector, 600));
        registry.update(id, _httpsUrlOfLength(600), META2, META_HASH2, payTo);
        vm.expectRevert(KolyRegistry.UrlNotHttps.selector);
        registry.update(id, "http://x.y", META2, META_HASH2, payTo);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.MetadataUriTooLong.selector, 513));
        registry.update(id, URL2, _repeat("m", 513), META_HASH2, payTo);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.InvalidCharacter.selector, 0));
        registry.update(id, URL2, " ", META_HASH2, payTo);
        vm.expectRevert(KolyRegistry.ZeroPayTo.selector);
        registry.update(id, URL2, META2, META_HASH2, address(0));
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ deactivate / reactivate

    function test_deactivate() public {
        uint256 id = _register(seller);
        vm.expectEmit(true, true, false, false);
        emit ListingDeactivated(id, seller);
        vm.prank(seller);
        registry.deactivate(id);
        assertFalse(registry.getListing(id).active);
        assertFalse(registry.isActive(id));
    }

    function test_deactivate_worksWhilePaused() public {
        uint256 id = _register(seller);
        vm.prank(owner);
        registry.pause();
        vm.prank(seller);
        registry.deactivate(id);
        assertFalse(registry.isActive(id));
    }

    function test_deactivate_revertsOnUnknownListing() public {
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 7));
        registry.deactivate(7);
    }

    function test_deactivate_revertsForNonSeller() public {
        uint256 id = _register(seller);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotSeller.selector, id, stranger));
        registry.deactivate(id);
    }

    function test_deactivate_revertsWhenInactive() public {
        uint256 id = _register(seller);
        vm.startPrank(seller);
        registry.deactivate(id);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotActive.selector, id));
        registry.deactivate(id);
        vm.stopPrank();
    }

    function test_deactivate_revertsWhenSuspended() public {
        uint256 id = _register(seller);
        vm.prank(guardian);
        registry.suspend(id, "");
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotActive.selector, id));
        registry.deactivate(id);
    }

    function test_reactivate() public {
        uint256 id = _register(seller);
        vm.startPrank(seller);
        registry.deactivate(id);
        vm.warp(block.timestamp + 5);
        vm.expectEmit(true, true, false, false);
        emit ListingReactivated(id, seller);
        registry.reactivate(id);
        vm.stopPrank();
        assertTrue(registry.isActive(id));
        assertEq(registry.getListing(id).updatedAt, block.timestamp);
    }

    function test_reactivate_revertsWhenPaused() public {
        uint256 id = _register(seller);
        vm.prank(seller);
        registry.deactivate(id);
        vm.prank(guardian);
        registry.pause();
        vm.prank(seller);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.reactivate(id);
    }

    function test_reactivate_revertsOnUnknownListing() public {
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 1));
        registry.reactivate(1);
    }

    function test_reactivate_revertsForNonSeller() public {
        uint256 id = _register(seller);
        vm.prank(seller);
        registry.deactivate(id);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotSeller.selector, id, stranger));
        registry.reactivate(id);
    }

    function test_reactivate_revertsWhenActive() public {
        uint256 id = _register(seller);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingAlreadyActive.selector, id));
        registry.reactivate(id);
    }

    function test_reactivate_revertsWhenSuspended() public {
        uint256 id = _register(seller);
        vm.prank(guardian);
        registry.suspend(id, "phishing");
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingIsSuspended.selector, id));
        registry.reactivate(id);
    }

    // ------------------------------------------------------------------ transfer

    function test_offerTransfer() public {
        uint256 id = _register(seller);
        vm.expectEmit(true, true, true, false);
        emit ListingTransferOffered(id, seller, newSeller);
        vm.prank(seller);
        registry.offerTransfer(id, newSeller);
        assertEq(registry.pendingSellerOf(id), newSeller);
        assertEq(registry.sellerOf(id), seller);
    }

    function test_offerTransfer_replacesEarlierOffer() public {
        uint256 id = _register(seller);
        vm.startPrank(seller);
        registry.offerTransfer(id, stranger);
        registry.offerTransfer(id, newSeller);
        vm.stopPrank();
        assertEq(registry.pendingSellerOf(id), newSeller);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotPendingSeller.selector, id, stranger));
        registry.acceptTransfer(id);
    }

    function test_offerTransfer_worksWhilePaused() public {
        uint256 id = _register(seller);
        vm.prank(guardian);
        registry.pause();
        vm.prank(seller);
        registry.offerTransfer(id, newSeller);
        vm.prank(newSeller);
        registry.acceptTransfer(id);
        assertEq(registry.sellerOf(id), newSeller);
    }

    function test_offerTransfer_revertsOnUnknownListing() public {
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 1));
        registry.offerTransfer(1, newSeller);
    }

    function test_offerTransfer_revertsForNonSeller() public {
        uint256 id = _register(seller);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotSeller.selector, id, stranger));
        registry.offerTransfer(id, stranger);
    }

    function test_offerTransfer_revertsOnZeroOrSelf() public {
        uint256 id = _register(seller);
        vm.startPrank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.InvalidNewSeller.selector, address(0)));
        registry.offerTransfer(id, address(0));
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.InvalidNewSeller.selector, seller));
        registry.offerTransfer(id, seller);
        vm.stopPrank();
    }

    function test_offerTransfer_revertsWhenSuspended() public {
        uint256 id = _register(seller);
        vm.prank(guardian);
        registry.suspend(id, "phishing");
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingIsSuspended.selector, id));
        registry.offerTransfer(id, newSeller);
    }

    function test_cancelTransfer() public {
        uint256 id = _register(seller);
        vm.startPrank(seller);
        registry.offerTransfer(id, newSeller);
        vm.expectEmit(true, true, true, false);
        emit ListingTransferCancelled(id, seller, newSeller);
        registry.cancelTransfer(id);
        vm.stopPrank();
        assertEq(registry.pendingSellerOf(id), address(0));
        vm.prank(newSeller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotPendingSeller.selector, id, newSeller));
        registry.acceptTransfer(id);
    }

    function test_cancelTransfer_revertsOnUnknownListing() public {
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 3));
        registry.cancelTransfer(3);
    }

    function test_cancelTransfer_revertsForNonSeller() public {
        uint256 id = _register(seller);
        vm.prank(seller);
        registry.offerTransfer(id, newSeller);
        vm.prank(newSeller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotSeller.selector, id, newSeller));
        registry.cancelTransfer(id);
    }

    function test_cancelTransfer_revertsWithoutOffer() public {
        uint256 id = _register(seller);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NoPendingTransfer.selector, id));
        registry.cancelTransfer(id);
    }

    function test_acceptTransfer() public {
        uint256 id = _register(seller);
        vm.prank(seller);
        registry.offerTransfer(id, newSeller);
        vm.warp(block.timestamp + 1 days);

        vm.expectEmit(true, true, true, false);
        emit ListingTransferred(id, seller, newSeller);
        vm.prank(newSeller);
        registry.acceptTransfer(id);

        KolyRegistry.Listing memory l = registry.getListing(id);
        assertEq(l.seller, newSeller);
        assertEq(l.payTo, payTo, "payTo unchanged");
        assertTrue(l.active, "status unchanged");
        assertEq(l.updatedAt, block.timestamp);
        assertEq(registry.pendingSellerOf(id), address(0));

        // Old seller lost control, new seller has it.
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotSeller.selector, id, seller));
        registry.deactivate(id);
        vm.prank(newSeller);
        registry.deactivate(id);
    }

    function test_acceptTransfer_revertsOnUnknownListing() public {
        vm.prank(newSeller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 1));
        registry.acceptTransfer(1);
    }

    function test_acceptTransfer_revertsWithoutOffer() public {
        uint256 id = _register(seller);
        vm.prank(newSeller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotPendingSeller.selector, id, newSeller));
        registry.acceptTransfer(id);
    }

    function test_acceptTransfer_revertsForCurrentSeller() public {
        uint256 id = _register(seller);
        vm.startPrank(seller);
        registry.offerTransfer(id, newSeller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotPendingSeller.selector, id, seller));
        registry.acceptTransfer(id);
        vm.stopPrank();
    }

    function test_acceptTransfer_revertsWhenSuspendedAfterOffer() public {
        uint256 id = _register(seller);
        vm.prank(seller);
        registry.offerTransfer(id, newSeller);
        vm.prank(guardian);
        registry.suspend(id, "phishing");
        vm.prank(newSeller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingIsSuspended.selector, id));
        registry.acceptTransfer(id);

        // After the owner lifts the suspension the pending offer can be accepted.
        vm.prank(owner);
        registry.liftSuspension(id);
        vm.prank(newSeller);
        registry.acceptTransfer(id);
        assertEq(registry.sellerOf(id), newSeller);
    }

    function test_acceptTransfer_cannotBeReplayed() public {
        uint256 id = _register(seller);
        vm.prank(seller);
        registry.offerTransfer(id, newSeller);
        vm.startPrank(newSeller);
        registry.acceptTransfer(id);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.NotPendingSeller.selector, id, newSeller));
        registry.acceptTransfer(id);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ suspension

    function test_suspend() public {
        uint256 id = _register(seller);
        vm.expectEmit(true, true, false, true);
        emit ListingSuspended(id, guardian, "phishing");
        vm.prank(guardian);
        registry.suspend(id, "phishing");
        KolyRegistry.Listing memory l = registry.getListing(id);
        assertTrue(l.suspended);
        assertFalse(l.active);
        assertFalse(registry.isActive(id));
    }

    function test_suspend_inactiveListing() public {
        uint256 id = _register(seller);
        vm.prank(seller);
        registry.deactivate(id);
        vm.prank(guardian);
        registry.suspend(id, "");
        assertTrue(registry.getListing(id).suspended);
    }

    function test_suspend_worksWhilePaused() public {
        uint256 id = _register(seller);
        vm.startPrank(guardian);
        registry.pause();
        registry.suspend(id, "x");
        vm.stopPrank();
        assertTrue(registry.getListing(id).suspended);
    }

    function test_suspend_acceptsMaxReason() public {
        uint256 id = _register(seller);
        vm.prank(guardian);
        registry.suspend(id, _repeat("r", 256));
    }

    function test_suspend_revertsForNonGuardian() public {
        uint256 id = _register(seller);
        address[3] memory callers = [stranger, owner, seller];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(KolyAdmin.NotGuardian.selector, callers[i]));
            registry.suspend(id, "x");
        }
    }

    function test_suspend_revertsOnUnknownListing() public {
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 1));
        registry.suspend(1, "x");
    }

    function test_suspend_revertsOnReasonTooLong() public {
        uint256 id = _register(seller);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ReasonTooLong.selector, 257));
        registry.suspend(id, _repeat("r", 257));
    }

    function test_suspend_revertsWhenAlreadySuspended() public {
        uint256 id = _register(seller);
        vm.startPrank(guardian);
        registry.suspend(id, "x");
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingIsSuspended.selector, id));
        registry.suspend(id, "x");
        vm.stopPrank();
    }

    function test_suspend_revertsWhenNoGuardian() public {
        uint256 id = _register(seller);
        vm.prank(owner);
        registry.setGuardian(address(0));
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(KolyAdmin.NotGuardian.selector, guardian));
        registry.suspend(id, "x");
    }

    function test_liftSuspension_leavesListingInactive() public {
        uint256 id = _register(seller);
        vm.prank(guardian);
        registry.suspend(id, "x");

        vm.expectEmit(true, true, false, false);
        emit ListingSuspensionLifted(id, owner);
        vm.prank(owner);
        registry.liftSuspension(id);

        KolyRegistry.Listing memory l = registry.getListing(id);
        assertFalse(l.suspended);
        assertFalse(l.active);

        vm.prank(seller);
        registry.reactivate(id);
        assertTrue(registry.isActive(id));
    }

    function test_liftSuspension_revertsForNonOwner() public {
        uint256 id = _register(seller);
        vm.prank(guardian);
        registry.suspend(id, "x");
        address[3] memory callers = [stranger, guardian, seller];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, callers[i]));
            registry.liftSuspension(id);
        }
    }

    function test_liftSuspension_revertsOnUnknownListing() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 1));
        registry.liftSuspension(1);
    }

    function test_liftSuspension_revertsWhenNotSuspended() public {
        uint256 id = _register(seller);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotSuspended.selector, id));
        registry.liftSuspension(id);
    }

    // ------------------------------------------------------------------ views

    function test_views_revertOnUnknownListing() public {
        _register(seller);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 0));
        registry.getListing(0);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 2));
        registry.getListing(2);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 2));
        registry.sellerOf(2);
        vm.expectRevert(abi.encodeWithSelector(KolyRegistry.ListingNotFound.selector, 2));
        registry.payToOf(2);
        assertFalse(registry.isActive(0));
        assertFalse(registry.isActive(2));
        assertEq(registry.pendingSellerOf(2), address(0));
    }

    function test_registry_holdsNoFunds() public {
        vm.deal(buyer, 1 ether);
        vm.prank(buyer);
        (bool ok,) = address(registry).call{value: 1}("");
        assertFalse(ok, "no receive or fallback");
        assertEq(address(registry).balance, 0);
    }
}

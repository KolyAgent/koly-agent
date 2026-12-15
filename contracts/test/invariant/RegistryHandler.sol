// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {KolyRegistry} from "../../src/KolyRegistry.sol";

/// @dev Drives the registry with valid calls only (the invariant config sets fail_on_revert = true).
///      Calls that must revert are attempted with try/catch and recorded as violations if they succeed.
contract RegistryHandler is Test {
    KolyRegistry public immutable registry;
    address public immutable owner;
    address public immutable guardian;

    address[] internal actors;

    uint256 public ghostRegistered;
    uint256 public lastSeenCount;
    bool public countDecreased;
    bool public suspendedReactivated;
    bool public pausedRegistered;
    bool public pauseBlockedSellerExit;

    mapping(bytes32 => uint256) public calls;

    constructor(KolyRegistry registry_, address owner_, address guardian_) {
        registry = registry_;
        owner = owner_;
        guardian = guardian_;
        for (uint256 i = 1; i <= 5; ++i) {
            actors.push(address(uint160(0xA11CE0 + i)));
        }
    }

    modifier tracked(bytes32 name) {
        uint256 before = registry.listingCount();
        if (before < lastSeenCount) countDecreased = true;
        _;
        uint256 afterCount = registry.listingCount();
        if (afterCount < before) countDecreased = true;
        lastSeenCount = afterCount;
        calls[name]++;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _id(uint256 seed) internal view returns (uint256 id, bool ok) {
        uint256 n = registry.listingCount();
        if (n == 0) return (0, false);
        return (1 + (seed % n), true);
    }

    function register(uint256 actorSeed, address payTo, bytes32 h) external tracked("register") {
        if (payTo == address(0)) payTo = address(0xBEEF);
        address a = _actor(actorSeed);
        bool isPaused = registry.paused();
        vm.prank(a);
        if (isPaused) {
            try registry.register("https://x.example/a", "ipfs://m", h, payTo) {
                pausedRegistered = true;
            } catch {}
            return;
        }
        registry.register("https://x.example/a", "ipfs://m", h, payTo);
        ghostRegistered++;
    }

    function update(uint256 idSeed, address payTo, bytes32 h) external tracked("update") {
        (uint256 id, bool ok) = _id(idSeed);
        if (!ok) return;
        if (payTo == address(0)) payTo = address(0xBEEF);
        address s = registry.sellerOf(id);
        vm.prank(s);
        try registry.update(id, "https://y.example/b", "", h, payTo) {}
        catch {
            pauseBlockedSellerExit = true;
        }
    }

    function deactivate(uint256 idSeed) external tracked("deactivate") {
        (uint256 id, bool ok) = _id(idSeed);
        if (!ok) return;
        KolyRegistry.Listing memory l = registry.getListing(id);
        if (!l.active) return;
        vm.prank(l.seller);
        try registry.deactivate(id) {}
        catch {
            pauseBlockedSellerExit = true;
        }
    }

    function reactivate(uint256 idSeed) external tracked("reactivate") {
        (uint256 id, bool ok) = _id(idSeed);
        if (!ok) return;
        KolyRegistry.Listing memory l = registry.getListing(id);
        if (l.active) return;
        bool isPaused = registry.paused();
        vm.prank(l.seller);
        if (l.suspended) {
            try registry.reactivate(id) {
                suspendedReactivated = true;
            } catch {}
            return;
        }
        if (isPaused) {
            try registry.reactivate(id) {
                pausedRegistered = true;
            } catch {}
            return;
        }
        registry.reactivate(id);
    }

    function offerTransfer(uint256 idSeed, uint256 toSeed) external tracked("offerTransfer") {
        (uint256 id, bool ok) = _id(idSeed);
        if (!ok) return;
        KolyRegistry.Listing memory l = registry.getListing(id);
        address to = _actor(toSeed);
        if (l.suspended || to == l.seller) return;
        vm.prank(l.seller);
        registry.offerTransfer(id, to);
    }

    function cancelTransfer(uint256 idSeed) external tracked("cancelTransfer") {
        (uint256 id, bool ok) = _id(idSeed);
        if (!ok || registry.pendingSellerOf(id) == address(0)) return;
        vm.prank(registry.sellerOf(id));
        registry.cancelTransfer(id);
    }

    function acceptTransfer(uint256 idSeed) external tracked("acceptTransfer") {
        (uint256 id, bool ok) = _id(idSeed);
        if (!ok) return;
        address pending = registry.pendingSellerOf(id);
        if (pending == address(0) || registry.getListing(id).suspended) return;
        vm.prank(pending);
        registry.acceptTransfer(id);
    }

    function suspend(uint256 idSeed) external tracked("suspend") {
        (uint256 id, bool ok) = _id(idSeed);
        if (!ok || registry.getListing(id).suspended) return;
        vm.prank(guardian);
        registry.suspend(id, "invariant");
    }

    function liftSuspension(uint256 idSeed) external tracked("liftSuspension") {
        (uint256 id, bool ok) = _id(idSeed);
        if (!ok || !registry.getListing(id).suspended) return;
        vm.prank(owner);
        registry.liftSuspension(id);
    }

    function togglePause(bool byOwner) external tracked("togglePause") {
        if (registry.paused()) {
            vm.prank(owner);
            registry.unpause();
        } else {
            vm.prank(byOwner ? owner : guardian);
            registry.pause();
        }
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {KolyAdmin} from "../src/KolyAdmin.sol";
import {TestBase} from "./utils/TestBase.sol";

/// @dev Admin behaviour shared by both contracts; every test runs against the registry and the receipts contract.
contract KolyAdminTest is TestBase {
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event GuardianUpdated(address indexed previousGuardian, address indexed newGuardian);
    event Paused(address account);
    event Unpaused(address account);

    address internal newOwner = makeAddr("newOwner");

    function setUp() public {
        _deploy();
    }

    function _targets() internal view returns (KolyAdmin[2] memory) {
        return [KolyAdmin(address(registry)), KolyAdmin(address(receipts))];
    }

    function test_setGuardian() public {
        KolyAdmin[2] memory t = _targets();
        for (uint256 i; i < 2; ++i) {
            vm.expectEmit(true, true, false, false, address(t[i]));
            emit GuardianUpdated(guardian, stranger);
            vm.prank(owner);
            t[i].setGuardian(stranger);
            assertEq(t[i].guardian(), stranger);

            // Old guardian lost the pause power.
            vm.prank(guardian);
            vm.expectRevert(abi.encodeWithSelector(KolyAdmin.NotGuardianOrOwner.selector, guardian));
            t[i].pause();

            vm.prank(owner);
            t[i].setGuardian(address(0));
            assertEq(t[i].guardian(), address(0));
        }
    }

    function test_setGuardian_revertsForNonOwner() public {
        KolyAdmin[2] memory t = _targets();
        for (uint256 i; i < 2; ++i) {
            vm.prank(guardian);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
            t[i].setGuardian(stranger);
            vm.prank(stranger);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
            t[i].setGuardian(stranger);
        }
    }

    function test_pause_byGuardian_unpause_byOwner() public {
        KolyAdmin[2] memory t = _targets();
        for (uint256 i; i < 2; ++i) {
            vm.expectEmit(false, false, false, true, address(t[i]));
            emit Paused(guardian);
            vm.prank(guardian);
            t[i].pause();
            assertTrue(t[i].paused());

            vm.expectEmit(false, false, false, true, address(t[i]));
            emit Unpaused(owner);
            vm.prank(owner);
            t[i].unpause();
            assertFalse(t[i].paused());
        }
    }

    function test_pause_byOwner() public {
        KolyAdmin[2] memory t = _targets();
        for (uint256 i; i < 2; ++i) {
            vm.prank(owner);
            t[i].pause();
            assertTrue(t[i].paused());
        }
    }

    function test_pause_revertsForOthers() public {
        KolyAdmin[2] memory t = _targets();
        for (uint256 i; i < 2; ++i) {
            vm.prank(stranger);
            vm.expectRevert(abi.encodeWithSelector(KolyAdmin.NotGuardianOrOwner.selector, stranger));
            t[i].pause();
            vm.prank(operator);
            vm.expectRevert(abi.encodeWithSelector(KolyAdmin.NotGuardianOrOwner.selector, operator));
            t[i].pause();
        }
    }

    function test_pause_revertsWhenAlreadyPaused() public {
        KolyAdmin[2] memory t = _targets();
        for (uint256 i; i < 2; ++i) {
            vm.startPrank(guardian);
            t[i].pause();
            vm.expectRevert(Pausable.EnforcedPause.selector);
            t[i].pause();
            vm.stopPrank();
        }
    }

    function test_unpause_revertsForGuardianAndOthers() public {
        KolyAdmin[2] memory t = _targets();
        for (uint256 i; i < 2; ++i) {
            vm.prank(guardian);
            t[i].pause();
            vm.prank(guardian);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
            t[i].unpause();
            vm.prank(stranger);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
            t[i].unpause();
        }
    }

    function test_unpause_revertsWhenNotPaused() public {
        KolyAdmin[2] memory t = _targets();
        for (uint256 i; i < 2; ++i) {
            vm.prank(owner);
            vm.expectRevert(Pausable.ExpectedPause.selector);
            t[i].unpause();
        }
    }

    function test_renounceOwnership_disabled() public {
        KolyAdmin[2] memory t = _targets();
        for (uint256 i; i < 2; ++i) {
            vm.prank(owner);
            vm.expectRevert(KolyAdmin.RenounceDisabled.selector);
            t[i].renounceOwnership();
            vm.prank(stranger);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
            t[i].renounceOwnership();
            assertEq(t[i].owner(), owner);
        }
    }

    function test_twoStepOwnershipTransfer() public {
        KolyAdmin[2] memory t = _targets();
        for (uint256 i; i < 2; ++i) {
            vm.expectEmit(true, true, false, false, address(t[i]));
            emit OwnershipTransferStarted(owner, newOwner);
            vm.prank(owner);
            t[i].transferOwnership(newOwner);
            assertEq(t[i].owner(), owner, "unchanged until accepted");
            assertEq(t[i].pendingOwner(), newOwner);

            vm.prank(stranger);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
            t[i].acceptOwnership();

            vm.expectEmit(true, true, false, false, address(t[i]));
            emit OwnershipTransferred(owner, newOwner);
            vm.prank(newOwner);
            t[i].acceptOwnership();
            assertEq(t[i].owner(), newOwner);
            assertEq(t[i].pendingOwner(), address(0));

            // Old owner lost its powers.
            vm.prank(owner);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
            t[i].setGuardian(stranger);
        }
    }

    function test_transferOwnership_revertsForNonOwner() public {
        KolyAdmin[2] memory t = _targets();
        for (uint256 i; i < 2; ++i) {
            vm.prank(guardian);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
            t[i].transferOwnership(guardian);
        }
    }
}

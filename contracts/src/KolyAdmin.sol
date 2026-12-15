// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @title KolyAdmin
/// @notice Shared administration for the Koly contracts: a two-step owner, a separate guardian, and a pause switch.
/// @dev Role summary:
///      - Owner (Ownable2Step): appoints the guardian, unpauses, and holds the contract-specific owner powers.
///        Ownership cannot be renounced, because unpausing and lifting suspensions would become impossible.
///      - Guardian: may pause. Contract-specific guardian powers are defined by the inheriting contract.
///        The guardian may be set to address(0) to disable the role.
///      Pausing is guardian-or-owner; unpausing is owner-only, so a compromised guardian can at worst stop new
///      activity, never resume it or touch anything else.
abstract contract KolyAdmin is Ownable2Step, Pausable {
    /// @notice The current guardian. address(0) means no guardian.
    address public guardian;

    /// @notice Emitted whenever the guardian changes (including at construction).
    event GuardianUpdated(address indexed previousGuardian, address indexed newGuardian);

    /// @notice The caller is not the guardian.
    error NotGuardian(address caller);
    /// @notice The caller is neither the guardian nor the owner.
    error NotGuardianOrOwner(address caller);
    /// @notice Ownership renunciation is disabled.
    error RenounceDisabled();

    modifier onlyGuardian() {
        _checkGuardian();
        _;
    }

    modifier onlyGuardianOrOwner() {
        _checkGuardianOrOwner();
        _;
    }

    /// @param initialOwner Initial owner (must be non-zero; enforced by Ownable).
    /// @param initialGuardian Initial guardian (may be zero to start without one).
    constructor(address initialOwner, address initialGuardian) Ownable(initialOwner) {
        guardian = initialGuardian;
        emit GuardianUpdated(address(0), initialGuardian);
    }

    /// @notice Owner sets the guardian. Use address(0) to remove the guardian.
    function setGuardian(address newGuardian) external onlyOwner {
        address previous = guardian;
        guardian = newGuardian;
        emit GuardianUpdated(previous, newGuardian);
    }

    /// @notice Guardian or owner pauses new activity (see the inheriting contract for what is paused).
    /// @dev Emits `Paused(account)`. Reverts with `EnforcedPause` if already paused.
    function pause() external onlyGuardianOrOwner {
        _pause();
    }

    /// @notice Owner resumes new activity.
    /// @dev Emits `Unpaused(account)`. Reverts with `ExpectedPause` if not paused.
    function unpause() external onlyOwner {
        _unpause();
    }

    function _checkGuardian() internal view {
        if (msg.sender != guardian) revert NotGuardian(msg.sender);
    }

    function _checkGuardianOrOwner() internal view {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardianOrOwner(msg.sender);
    }

    /// @notice Disabled: the owner role must always exist.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {KolyReceipts} from "../../src/KolyReceipts.sol";

/// @dev Anchors roots from a small pool so that duplicates are attempted often.
contract ReceiptsHandler is Test {
    KolyReceipts public immutable receipts;
    address public immutable owner;
    address public immutable guardian;
    address public immutable operator;

    uint256 public constant POOL = 16;
    bytes32[POOL] public pool;

    mapping(bytes32 root => KolyReceipts.Anchor) public firstAnchor;
    uint256 public ghostAnchored;
    bool public duplicateAccepted;
    bool public pausedAnchorAccepted;
    bool public revokedAnchorAccepted;
    bool public validAnchorFailed;

    address public extraOperator = address(0x0b0b);
    bool public extraEnabled;

    constructor(KolyReceipts receipts_, address owner_, address guardian_, address operator_) {
        receipts = receipts_;
        owner = owner_;
        guardian = guardian_;
        operator = operator_;
        for (uint256 i; i < POOL; ++i) {
            pool[i] = keccak256(abi.encode("root", i));
        }
    }

    function anchor(uint256 rootSeed, uint64 fromTime, uint64 toTime, uint32 count, bool useExtra) external {
        bytes32 root = pool[rootSeed % POOL];
        toTime = uint64(_bound(toTime, 0, block.timestamp));
        fromTime = uint64(_bound(fromTime, 0, toTime));
        if (count == 0) count = 1;
        address who = useExtra ? extraOperator : operator;

        bool expectFail = receipts.isAnchored(root) || receipts.paused() || (useExtra && !extraEnabled);
        vm.prank(who);
        try receipts.anchor(root, fromTime, toTime, count, "https://r.example/batch") {
            if (expectFail) {
                if (receipts.paused()) pausedAnchorAccepted = true;
                else if (useExtra && !extraEnabled) revokedAnchorAccepted = true;
                else duplicateAccepted = true;
                return;
            }
            firstAnchor[root] = KolyReceipts.Anchor(uint64(block.timestamp), fromTime, toTime, count);
            ghostAnchored++;
        } catch {
            // A valid anchor must never fail.
            if (!expectFail) validAnchorFailed = true;
        }
    }

    function toggleExtraOperator() external {
        extraEnabled = !extraEnabled;
        vm.prank(owner);
        receipts.setOperator(extraOperator, extraEnabled);
    }

    function togglePause(bool byOwner) external {
        if (receipts.paused()) {
            vm.prank(owner);
            receipts.unpause();
        } else {
            vm.prank(byOwner ? owner : guardian);
            receipts.pause();
        }
    }

    function warp(uint32 dt) external {
        vm.warp(block.timestamp + _bound(dt, 1, 7 days));
    }
}

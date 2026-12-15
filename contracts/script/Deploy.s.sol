// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {KolyRegistry} from "../src/KolyRegistry.sol";
import {KolyReceipts} from "../src/KolyReceipts.sol";

/// @notice Deploys KolyRegistry and KolyReceipts.
/// @dev Environment:
///      KOLY_OWNER     (required) owner of both contracts; use a multisig for production.
///      KOLY_GUARDIAN  (required) guardian of both contracts; may be 0x0000000000000000000000000000000000000000.
///      KOLY_OPERATOR  (required) first receipts operator; may be the zero address to add later.
///      The script only deploys and prints addresses. It writes no files of its own and sets nothing else.
///      Dry run (simulation only, nothing is sent):
///        forge script script/Deploy.s.sol --fork-url http://127.0.0.1:8545
///      Broadcasting to a live network needs the owner's explicit go-ahead; see README.md.
contract Deploy is Script {
    uint256 internal constant ELYSIUM_CHAIN_ID = 99901;

    function run() external returns (KolyRegistry registry, KolyReceipts receipts) {
        address owner = vm.envAddress("KOLY_OWNER");
        address guardian = vm.envAddress("KOLY_GUARDIAN");
        address operator = vm.envAddress("KOLY_OPERATOR");
        require(owner != address(0), "KOLY_OWNER is zero");
        require(guardian != owner, "guardian must differ from owner");

        console2.log("chain id ", block.chainid);
        if (block.chainid != ELYSIUM_CHAIN_ID) console2.log("WARNING: not Elysium (99901)");
        console2.log("owner    ", owner);
        console2.log("guardian ", guardian);
        console2.log("operator ", operator);

        vm.startBroadcast();
        registry = new KolyRegistry(owner, guardian);
        receipts = new KolyReceipts(owner, guardian, operator);
        vm.stopBroadcast();

        console2.log("KolyRegistry", address(registry));
        console2.log("KolyReceipts", address(receipts));
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {KolyRegistry} from "../../src/KolyRegistry.sol";
import {KolyReceipts} from "../../src/KolyReceipts.sol";

/// @dev Shared actors, deployments and helpers.
abstract contract TestBase is Test {
    address internal owner = makeAddr("owner");
    address internal guardian = makeAddr("guardian");
    address internal operator = makeAddr("operator");
    address internal seller = makeAddr("seller");
    address internal buyer = makeAddr("buyer");
    address internal payTo = makeAddr("payTo");
    address internal stranger = makeAddr("stranger");

    string internal constant URL = "https://skills.example.com/x402/summarize";
    string internal constant URL2 = "https://api.example.org/v2/translate?lang=en";
    string internal constant META = "https://koly.example/meta/1.json";
    string internal constant META2 = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    bytes32 internal constant META_HASH = keccak256("metadata-v1");
    bytes32 internal constant META_HASH2 = keccak256("metadata-v2");
    bytes32 internal constant ELYSIUM = keccak256("eip155:99901");

    KolyRegistry internal registry;
    KolyReceipts internal receipts;

    function _deploy() internal {
        registry = new KolyRegistry(owner, guardian);
        receipts = new KolyReceipts(owner, guardian, operator);
    }

    function _register(address who) internal returns (uint256 id) {
        vm.prank(who);
        id = registry.register(URL, META, META_HASH, payTo);
    }

    function _repeat(bytes1 c, uint256 n) internal pure returns (string memory) {
        bytes memory b = new bytes(n);
        for (uint256 i; i < n; ++i) {
            b[i] = c;
        }
        return string(b);
    }

    /// @dev "https://" followed by `n - 8` copies of 'a' (total length n, n >= 9).
    function _httpsUrlOfLength(uint256 n) internal pure returns (string memory) {
        return string.concat("https://", _repeat("a", n - 8));
    }

    function _receipt(uint256 i) internal pure returns (KolyReceipts.Receipt memory r) {
        r = KolyReceipts.Receipt({
            network: ELYSIUM,
            txRef: keccak256(abi.encode("tx", i)),
            payer: address(uint160(0x1000 + i)),
            payTo: address(uint160(0x2000 + i)),
            amount: 1e15 + i,
            listingId: 1 + (i % 7),
            skillIdHash: keccak256(abi.encode("skill", i % 3)),
            settledAt: uint64(1_700_000_000 + i)
        });
    }
}

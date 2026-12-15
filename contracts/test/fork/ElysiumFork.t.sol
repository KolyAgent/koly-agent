// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {KolyRegistry} from "../../src/KolyRegistry.sol";
import {KolyReceipts} from "../../src/KolyReceipts.sol";
import {MerkleBuilder} from "../utils/MerkleBuilder.sol";

/// @notice Deploys both contracts on a fork of Elysium and runs a listing + anchor + verify round trip.
/// @dev Fork source, in order of preference:
///      1. `KOLY_FORK_URL` (for example a local anvil fork: `anvil --fork-url elysium`), else
///      2. the public Elysium RPC.
///      If the RPC cannot be reached the test is skipped, not failed.
contract ElysiumForkTest is Test {
    uint256 internal constant ELYSIUM_CHAIN_ID = 99901;
    string internal constant DEFAULT_RPC = "https://rpc.elysium.kinetiq.xyz";

    address internal owner = makeAddr("fork-owner");
    address internal guardian = makeAddr("fork-guardian");
    address internal operator = makeAddr("fork-operator");
    address internal seller = makeAddr("fork-seller");
    address internal buyer = makeAddr("fork-buyer");

    bool internal forked;

    function setUp() public {
        string memory url = vm.envOr("KOLY_FORK_URL", DEFAULT_RPC);
        try vm.createSelectFork(url) {
            forked = true;
        } catch {
            console2.log("Elysium RPC unreachable, skipping fork test:", url);
        }
    }

    function test_fork_listingAnchorVerifyRoundTrip() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        assertEq(block.chainid, ELYSIUM_CHAIN_ID, "not an Elysium fork");
        console2.log("forked Elysium at block", block.number);

        KolyRegistry registry = new KolyRegistry(owner, guardian);
        KolyReceipts receipts = new KolyReceipts(owner, guardian, operator);

        // 1. Seller lists an endpoint.
        vm.prank(seller);
        uint256 id = registry.register(
            "https://skills.example.com/x402/summarize",
            "https://koly.example/meta/summarize.json",
            keccak256("{\"name\":\"summarize\"}"),
            seller
        );
        assertTrue(registry.isActive(id));

        // 2. Buyer pays the seller directly in native HYPE (simulated x402 settlement); contracts hold nothing.
        vm.deal(buyer, 1 ether);
        uint256 sellerBefore = seller.balance;
        vm.prank(buyer);
        (bool ok,) = payable(registry.payToOf(id)).call{value: 0.001 ether}("");
        assertTrue(ok);
        assertEq(seller.balance - sellerBefore, 0.001 ether);
        assertEq(address(registry).balance, 0);
        assertEq(address(receipts).balance, 0);

        // 3. Operator anchors a batch of receipts that includes this call.
        uint64 settledAt = uint64(block.timestamp);
        KolyReceipts.Receipt[] memory rs = new KolyReceipts.Receipt[](3);
        bytes32[] memory leaves = new bytes32[](3);
        for (uint256 i; i < 3; ++i) {
            rs[i] = KolyReceipts.Receipt({
                network: keccak256("eip155:99901"),
                txRef: keccak256(abi.encode("fork-tx", i)),
                payer: buyer,
                payTo: seller,
                amount: 0.001 ether,
                listingId: id,
                skillIdHash: keccak256("summarize"),
                settledAt: settledAt
            });
            leaves[i] = receipts.receiptLeaf(rs[i]);
        }
        bytes32 root = MerkleBuilder.root(leaves);
        vm.prank(operator);
        receipts.anchor(root, settledAt, settledAt, 3, "https://koly.example/receipts/fork.json");

        // 4. Anyone verifies.
        for (uint256 i; i < 3; ++i) {
            bytes32[] memory proof = MerkleBuilder.proof(leaves, i);
            assertTrue(receipts.verify(root, leaves[i], proof));
            assertTrue(receipts.verifyReceipt(root, rs[i], proof));
        }
        assertFalse(receipts.verify(root, keccak256("forged"), MerkleBuilder.proof(leaves, 0)));
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";
import {Hashes} from "@openzeppelin/contracts/utils/cryptography/Hashes.sol";
import {KolyReceipts} from "../src/KolyReceipts.sol";
import {TestBase} from "./utils/TestBase.sol";

/// @dev Gas for typical calls. All state is prepared in setUp so each measured call touches cold storage,
///      like a real transaction. Numbers are execution gas only (no 21000 base cost, no calldata cost).
///      Run: forge test --match-contract GasTest -vv
contract GasTest is TestBase {
    bytes32 internal deepRoot;
    bytes32 internal deepLeaf;
    bytes32[] internal deepProof;
    KolyReceipts.Receipt internal deepReceipt;

    function setUp() public {
        _deploy();
        vm.warp(1_800_000_000);
        _register(seller); // 1: active
        _register(seller); // 2: inactive
        _register(seller); // 3: pending transfer to stranger
        _register(seller); // 4: suspended
        vm.startPrank(seller);
        registry.deactivate(2);
        registry.offerTransfer(3, stranger);
        vm.stopPrank();
        vm.prank(guardian);
        registry.suspend(4, "phishing");

        // A depth-20 proof (a batch of ~1M receipts).
        deepReceipt = _receipt(1);
        deepLeaf = receipts.receiptLeaf(deepReceipt);
        bytes32 node = deepLeaf;
        for (uint256 i; i < 20; ++i) {
            bytes32 sib = keccak256(abi.encode("sibling", i));
            deepProof.push(sib);
            node = Hashes.commutativeKeccak256(node, sib);
        }
        deepRoot = node;
        vm.prank(operator);
        receipts.anchor(deepRoot, 1_700_000_000, 1_700_000_100, 1_000_000, "https://r.example/batch-1.json");
    }

    function _log(string memory name) internal view {
        Vm.Gas memory g = vm.lastCallGas();
        console2.log(name, g.gasTotalUsed);
    }

    function test_gas_register() public {
        vm.prank(stranger);
        registry.register(URL, META, META_HASH, payTo);
        _log("register (41-byte URL, 35-byte URI)");
    }

    function test_gas_registerMaxLengths() public {
        string memory url = _httpsUrlOfLength(512);
        string memory meta = _repeat("m", 512);
        vm.prank(stranger);
        registry.register(url, meta, META_HASH, payTo);
        _log("register (512-byte URL, 512-byte URI)");
    }

    function test_gas_update() public {
        vm.prank(seller);
        registry.update(1, URL2, META2, META_HASH2, stranger);
        _log("update");
    }

    function test_gas_deactivate() public {
        vm.prank(seller);
        registry.deactivate(1);
        _log("deactivate");
    }

    function test_gas_reactivate() public {
        vm.prank(seller);
        registry.reactivate(2);
        _log("reactivate");
    }

    function test_gas_offerTransfer() public {
        vm.prank(seller);
        registry.offerTransfer(1, stranger);
        _log("offerTransfer");
    }

    function test_gas_cancelTransfer() public {
        vm.prank(seller);
        registry.cancelTransfer(3);
        _log("cancelTransfer");
    }

    function test_gas_acceptTransfer() public {
        vm.prank(stranger);
        registry.acceptTransfer(3);
        _log("acceptTransfer");
    }

    function test_gas_suspend() public {
        vm.prank(guardian);
        registry.suspend(1, "phishing: impersonates a known brand");
        _log("suspend");
    }

    function test_gas_liftSuspension() public {
        vm.prank(owner);
        registry.liftSuspension(4);
        _log("liftSuspension");
    }

    function test_gas_anchor() public {
        vm.prank(operator);
        receipts.anchor(keccak256("next"), 1_700_000_101, 1_700_003_700, 2500, "https://r.example/batch-2.json");
        _log("anchor (2nd root)");
    }

    function test_gas_verifyDepth20() public view {
        assertTrue(receipts.verify(deepRoot, deepLeaf, deepProof));
        _log("verify (depth 20)");
    }

    function test_gas_verifyReceiptDepth20() public view {
        assertTrue(receipts.verifyReceipt(deepRoot, deepReceipt, deepProof));
        _log("verifyReceipt (depth 20)");
    }

    function test_gas_pause() public {
        vm.prank(guardian);
        registry.pause();
        _log("pause");
    }

    function test_gas_setOperator() public {
        vm.prank(owner);
        receipts.setOperator(stranger, true);
        _log("setOperator");
    }
}

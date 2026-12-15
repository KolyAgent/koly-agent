// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Hashes} from "@openzeppelin/contracts/utils/cryptography/Hashes.sol";

/// @dev Minimal sorted-pair Merkle tree builder for tests. Layers are built bottom-up; an odd node at the end of
///      a layer is carried up unchanged. Proofs are compatible with OpenZeppelin MerkleProof.
library MerkleBuilder {
    function root(bytes32[] memory leaves) internal pure returns (bytes32) {
        require(leaves.length > 0, "empty");
        bytes32[] memory layer = leaves;
        while (layer.length > 1) {
            layer = _next(layer);
        }
        return layer[0];
    }

    function proof(bytes32[] memory leaves, uint256 index) internal pure returns (bytes32[] memory) {
        require(index < leaves.length, "index");
        bytes32[] memory tmp = new bytes32[](256);
        uint256 n;
        bytes32[] memory layer = leaves;
        while (layer.length > 1) {
            uint256 sibling = index ^ 1;
            if (sibling < layer.length) tmp[n++] = layer[sibling];
            layer = _next(layer);
            index >>= 1;
        }
        bytes32[] memory p = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            p[i] = tmp[i];
        }
        return p;
    }

    function _next(bytes32[] memory layer) private pure returns (bytes32[] memory up) {
        uint256 len = (layer.length + 1) / 2;
        up = new bytes32[](len);
        for (uint256 i; i < len; ++i) {
            uint256 l = 2 * i;
            up[i] = l + 1 < layer.length ? Hashes.commutativeKeccak256(layer[l], layer[l + 1]) : layer[l];
        }
    }
}

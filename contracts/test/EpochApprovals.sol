// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./TestBase.sol";
import {ClearlineClearinghouse} from "../src/ClearlineClearinghouse.sol";

/// @notice Signs epoch approvals for every leg account whose private key was registered with `_registerKey`.
abstract contract EpochApprovals is TestBase {
    mapping(address => uint256) internal pkOf;

    function _registerKey(uint256 pk) internal returns (address account) {
        account = vm.addr(pk);
        pkOf[account] = pk;
    }

    /// @dev Accounts without a registered key get an empty signature, which openEpoch must refuse.
    function _approvalSigs(
        ClearlineClearinghouse ch,
        bytes32 epochRoot,
        bytes32 excludedRoot,
        ClearlineClearinghouse.LegInput[] memory debtors,
        ClearlineClearinghouse.LegInput[] memory creditors,
        uint64 deadline,
        bool enforceAllowlist
    ) internal view returns (bytes[] memory sigs) {
        bytes32 digest = ch.epochApprovalDigest(
            ch.nextEpochId(), epochRoot, excludedRoot, debtors, creditors, deadline, enforceAllowlist
        );
        sigs = new bytes[](debtors.length + creditors.length);
        for (uint256 i = 0; i < sigs.length; ++i) {
            address account = i < debtors.length ? debtors[i].account : creditors[i - debtors.length].account;
            uint256 pk = pkOf[account];
            if (pk == 0) continue;
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
            sigs[i] = abi.encodePacked(r, s, v);
        }
    }

    function _open(
        ClearlineClearinghouse ch,
        address coordinator,
        bytes32 epochRoot,
        bytes32 excludedRoot,
        ClearlineClearinghouse.LegInput[] memory debtors,
        ClearlineClearinghouse.LegInput[] memory creditors,
        uint64 deadline,
        bool enforceAllowlist
    ) internal returns (uint256) {
        bytes[] memory sigs = _approvalSigs(ch, epochRoot, excludedRoot, debtors, creditors, deadline, enforceAllowlist);
        vm.prank(coordinator);
        return ch.openEpoch(epochRoot, excludedRoot, debtors, creditors, deadline, enforceAllowlist, sigs);
    }

    function _openExpectRevert(
        ClearlineClearinghouse ch,
        address coordinator,
        bytes memory revertData,
        bytes32 epochRoot,
        bytes32 excludedRoot,
        ClearlineClearinghouse.LegInput[] memory debtors,
        ClearlineClearinghouse.LegInput[] memory creditors,
        uint64 deadline,
        bool enforceAllowlist
    ) internal {
        bytes[] memory sigs = _approvalSigs(ch, epochRoot, excludedRoot, debtors, creditors, deadline, enforceAllowlist);
        vm.prank(coordinator);
        vm.expectRevert(revertData);
        ch.openEpoch(epochRoot, excludedRoot, debtors, creditors, deadline, enforceAllowlist, sigs);
    }

    /// @dev What the settlement runner does after settleEpoch: collect every creditor's allocation.
    function _claimAll(ClearlineClearinghouse ch, uint256 epochId) internal {
        ClearlineClearinghouse.CreditorLeg[] memory legs = ch.getEpochCreditors(epochId);
        for (uint256 j = 0; j < legs.length; ++j) {
            if (legs[j].allocated > legs[j].paidOut) ch.claimFor(epochId, legs[j].creditor);
        }
    }
}

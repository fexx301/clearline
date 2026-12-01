// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {EpochApprovals} from "./EpochApprovals.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";
import {ClearlineReceiverFactory} from "../src/ClearlineReceiverFactory.sol";
import {ClearlineClearinghouse} from "../src/ClearlineClearinghouse.sol";

/// @notice Stateful fuzz handler driving random deposits, epochs, HSP sweeps, defaults, settlements, and withdrawals.
contract ClearlineHandler is EpochApprovals {
    MockUSDC public token;
    ClearlineReceiverFactory public factory;
    ClearlineClearinghouse public ch;
    address public coordinator;

    address[5] public actors;
    uint256[] public openEpochIds;

    // Ghost variables tracking honest members who have never defaulted
    mapping(address => bool) public hasEverDefaulted;
    mapping(address => uint256) public ghostMarginDeposits;
    mapping(address => uint256) public ghostMarginWithdrawals;

    constructor(
        MockUSDC _token,
        ClearlineReceiverFactory _factory,
        ClearlineClearinghouse _ch,
        address _coordinator,
        uint256[5] memory _actorKeys
    ) {
        token = _token;
        factory = _factory;
        ch = _ch;
        coordinator = _coordinator;
        for (uint256 i = 0; i < 5; ++i) {
            actors[i] = _registerKey(_actorKeys[i]);
        }
    }

    function depositMargin(uint256 actorSeed, uint256 rawAmount) external {
        address actor = actors[actorSeed % 5];
        if (ch.frozen(actor)) return;
        uint256 amt = (rawAmount % 100_000) + 1_000;
        token.mint(actor, amt);
        vm.startPrank(actor);
        token.approve(address(ch), amt);
        ch.depositInitialMargin(amt);
        vm.stopPrank();
        ghostMarginDeposits[actor] += amt;
    }

    function withdrawMargin(uint256 actorSeed, uint256 rawAmount) external {
        address actor = actors[actorSeed % 5];
        if (ch.lockedEpochs(actor) != 0) return;
        uint256 bal = ch.initialMargin(actor);
        if (bal == 0) return;
        uint256 amt = (rawAmount % bal) + 1;
        vm.prank(actor);
        ch.withdrawInitialMargin(amt);
        ghostMarginWithdrawals[actor] += amt;
    }

    function depositDF(uint256 actorSeed, uint256 rawAmount) external {
        address actor = actors[actorSeed % 5];
        if (ch.frozen(actor)) return;
        uint256 amt = (rawAmount % 100_000) + 1_000;
        token.mint(actor, amt);
        vm.startPrank(actor);
        token.approve(address(ch), amt);
        ch.depositDefaultFund(amt);
        vm.stopPrank();
    }

    function withdrawDF(uint256 actorSeed, uint256 shareSeed) external {
        if (ch.openEpochCount() != 0) return;
        address actor = actors[actorSeed % 5];
        if (ch.lockedEpochs(actor) != 0) return;
        uint256 ownedBal = ch.defaultFundBalanceOf(actor);
        if (ownedBal == 0) return;
        uint256 shares = ch.defaultFundShares(actor);
        if (shares == 0) return;
        uint256 toWithdraw = (shareSeed % shares) + 1;
        vm.prank(actor);
        ch.withdrawDefaultFund(toWithdraw);
    }

    function toggleSelfFreeze(uint256 actorSeed, bool doFreeze) external {
        address actor = actors[actorSeed % 5];
        if (hasEverDefaulted[actor]) return;
        if (doFreeze) {
            vm.prank(actor);
            ch.freezeSelf();
        } else if (ch.frozen(actor)) {
            vm.prank(coordinator);
            ch.unfreezeMember(actor);
        }
    }

    function openSingleDebtorEpoch(uint256 debtorSeed, uint256 creditorSeed, uint256 rawAmount) external {
        uint256 dIdx = debtorSeed % 5;
        uint256 cIdx = creditorSeed % 5;
        if (dIdx == cIdx) cIdx = (cIdx + 1) % 5;
        address debtor = actors[dIdx];
        address creditor = actors[cIdx];

        uint256 maxRoom = ch.maxNetDebitOf(debtor);
        if (maxRoom == 0) return;
        uint256 amt = (rawAmount % maxRoom) + 1;

        ClearlineClearinghouse.LegInput[] memory debtors = new ClearlineClearinghouse.LegInput[](1);
        debtors[0] = ClearlineClearinghouse.LegInput({account: debtor, amount: amt});
        ClearlineClearinghouse.LegInput[] memory creditors = new ClearlineClearinghouse.LegInput[](1);
        creditors[0] = ClearlineClearinghouse.LegInput({account: creditor, amount: amt});

        uint256 epochId = _open(ch, coordinator, keccak256(abi.encode("root", epochCount())),
            bytes32(0),
            debtors,
            creditors,
            uint64(block.timestamp + 60),
            true);
        openEpochIds.push(epochId);
    }

    function openMultiDebtorEpoch(uint256 seed1, uint256 seed2, uint256 rawAmt1, uint256 rawAmt2) external {
        uint256 i1 = seed1 % 5;
        uint256 i2 = seed2 % 5;
        if (i1 == i2) i2 = (i1 + 1) % 5;
        uint256 cIdx = (i2 + 1) % 5;
        if (cIdx == i1) cIdx = (cIdx + 1) % 5;

        address d1 = actors[i1];
        address d2 = actors[i2];
        if (d1 > d2) (d1, d2) = (d2, d1);
        address creditor = actors[cIdx];

        uint256 room1 = ch.maxNetDebitOf(d1);
        uint256 room2 = ch.maxNetDebitOf(d2);
        if (room1 == 0 || room2 == 0) return;
        uint256 amt1 = (rawAmt1 % room1) + 1;
        uint256 amt2 = (rawAmt2 % room2) + 1;

        ClearlineClearinghouse.LegInput[] memory debtors = new ClearlineClearinghouse.LegInput[](2);
        debtors[0] = ClearlineClearinghouse.LegInput({account: d1, amount: amt1});
        debtors[1] = ClearlineClearinghouse.LegInput({account: d2, amount: amt2});
        ClearlineClearinghouse.LegInput[] memory creditors = new ClearlineClearinghouse.LegInput[](1);
        creditors[0] = ClearlineClearinghouse.LegInput({account: creditor, amount: amt1 + amt2});

        uint256 epochId = _open(ch, coordinator, keccak256(abi.encode("multi", epochCount())),
            bytes32(0),
            debtors,
            creditors,
            uint64(block.timestamp + 60),
            true);
        openEpochIds.push(epochId);
    }

    function payAndSettleEpoch(uint256 epochSeed) external {
        if (openEpochIds.length == 0) return;
        uint256 idx = epochSeed % openEpochIds.length;
        uint256 epochId = openEpochIds[idx];
        ClearlineClearinghouse.DebtorLeg[] memory dLegs = ch.getEpochDebtors(epochId);
        if (dLegs.length == 0) return;

        for (uint256 i = 0; i < dLegs.length; ++i) {
            if (dLegs[i].settled) continue;
            address debtor = dLegs[i].debtor;
            uint256 owed = dLegs[i].amount;
            address receiver = ch.predictDebtorReceiver(epochId, debtor);
            token.mint(receiver, owed);
            ch.sweepDebtor(epochId, debtor);
        }
        ch.settleEpoch(epochId);
        settledEpochIds.push(epochId);
        _removeOpenEpoch(idx);
    }

    function defaultAndSettleEpoch(uint256 epochSeed, uint256 partialSeed) external {
        if (openEpochIds.length == 0) return;
        uint256 idx = epochSeed % openEpochIds.length;
        uint256 epochId = openEpochIds[idx];
        ClearlineClearinghouse.DebtorLeg[] memory dLegs = ch.getEpochDebtors(epochId);
        if (dLegs.length == 0) return;

        vm.warp(block.timestamp + 61);
        for (uint256 i = 0; i < dLegs.length; ++i) {
            if (dLegs[i].settled) continue;
            address debtor = dLegs[i].debtor;
            uint256 owed = dLegs[i].amount;
            uint256 partialPay = (partialSeed + i) % owed;
            if (partialPay > 0) {
                address receiver = ch.predictDebtorReceiver(epochId, debtor);
                token.mint(receiver, partialPay);
            }
            hasEverDefaulted[debtor] = true;
            ch.liquidateDefault(epochId, debtor);
        }
        ch.settleEpoch(epochId);
        settledEpochIds.push(epochId);
        _removeOpenEpoch(idx);
    }

    uint256[] public settledEpochIds;

    /// @notice Collects a random settled epoch's outstanding creditor claims via claimFor or claimTo.
    function claimSettled(uint256 epochSeed, bool useClaimTo) external {
        if (settledEpochIds.length == 0) return;
        uint256 epochId = settledEpochIds[epochSeed % settledEpochIds.length];
        ClearlineClearinghouse.CreditorLeg[] memory legs = ch.getEpochCreditors(epochId);
        for (uint256 j = 0; j < legs.length; ++j) {
            if (legs[j].allocated > legs[j].paidOut) {
                if (useClaimTo) {
                    vm.prank(legs[j].creditor);
                    ch.claimTo(epochId, address(0xBEEF0001));
                } else {
                    ch.claimFor(epochId, legs[j].creditor);
                }
            }
        }
    }

    /// @notice Exercises permissionless recoverExcess() when a duplicate payment arrives after a debtor leg settled.
    function recoverDuplicatePayment(uint256 epochSeed, uint256 rawAmount) external {
        if (settledEpochIds.length == 0) return;
        uint256 epochId = settledEpochIds[epochSeed % settledEpochIds.length];
        ClearlineClearinghouse.DebtorLeg[] memory dLegs = ch.getEpochDebtors(epochId);
        if (dLegs.length == 0 || !dLegs[0].settled) return;
        uint256 dup = (rawAmount % 50_000) + 1;
        address receiver = ch.predictDebtorReceiver(epochId, dLegs[0].debtor);
        token.mint(receiver, dup);
        ch.recoverExcess(epochId, dLegs[0].debtor);
    }

    function epochCount() public view returns (uint256) {
        return ch.nextEpochId();
    }

    function openEpochCount() public view returns (uint256) {
        return openEpochIds.length;
    }

    function getOpenEpochId(uint256 i) public view returns (uint256) {
        return openEpochIds[i];
    }

    function _removeOpenEpoch(uint256 idx) internal {
        uint256 last = openEpochIds.length - 1;
        if (idx != last) openEpochIds[idx] = openEpochIds[last];
        openEpochIds.pop();
    }
}

contract ClearlineInvariantTest is EpochApprovals {
    MockUSDC internal token;
    ClearlineReceiverFactory internal factory;
    ClearlineClearinghouse internal ch;
    ClearlineHandler internal handler;

    address internal coordinator = address(0xC00D);
    address[5] internal actors;

    function setUp() public {
        vm.warp(1_800_000_000);
        token = new MockUSDC();
        factory = new ClearlineReceiverFactory();
        ch = new ClearlineClearinghouse(address(token), factory, coordinator);

        uint256[5] memory actorKeys = [uint256(0xC1EA0010), 0xC1EA0002, 0xC1EA0005, 0xC1EA000a, 0xC1EA000d];
        for (uint256 i = 0; i < 5; ++i) {
            actors[i] = vm.addr(actorKeys[i]);
        }

        for (uint256 i = 0; i < 5; ++i) {
            vm.startPrank(actors[i]);
            for (uint256 j = 0; j < 5; ++j) {
                if (i != j) ch.setCounterpartyAllowed(actors[j], true);
            }
            vm.stopPrank();
        }

        handler = new ClearlineHandler(token, factory, ch, coordinator, actorKeys);
        targetContract(address(handler));
    }

    /// @notice Solvency: Clearinghouse ERC-20 balance always covers totalInitialMargin + totalDefaultFund + open funded epochs + outstanding creditor claims.
    function invariant_solvency() public view {
        uint256 openFunded;
        uint256 n = handler.openEpochCount();
        for (uint256 i = 0; i < n; ++i) {
            uint256 epId = handler.getOpenEpochId(i);
            (,,, uint256 funded,,,,,, , bool settled) = ch.epochs(epId);
            if (!settled) openFunded += funded;
        }
        assertGe(
            token.balanceOf(address(ch)),
            ch.totalInitialMargin() + ch.totalDefaultFund() + openFunded + ch.totalClaimable(),
            "SOLVENCY_VIOLATED"
        );
    }

    /// @notice Accounting conservation: sum of all member Initial Margin balances equals totalInitialMargin.
    function invariant_initialMarginConservation() public view {
        uint256 sumMargin;
        for (uint256 i = 0; i < 5; ++i) {
            sumMargin += ch.initialMargin(actors[i]);
        }
        assertEq(sumMargin, ch.totalInitialMargin(), "MARGIN_SUM_MISMATCH");
    }

    /// @notice Non-defaulting members' Initial Margin bonds are NEVER slashed by another member's default.
    function invariant_honestMemberBondUntouched() public view {
        for (uint256 i = 0; i < 5; ++i) {
            address a = actors[i];
            if (!handler.hasEverDefaulted(a)) {
                assertEq(
                    ch.initialMargin(a),
                    handler.ghostMarginDeposits(a) - handler.ghostMarginWithdrawals(a),
                    "HONEST_BOND_SLASHED"
                );
            }
        }
    }

    /// @notice Every active non-frozen debtor stays strictly within the 25% Initial Margin bond rule (<= 4x margin).
    function invariant_activeNetDebitWithinMarginCap() public view {
        for (uint256 i = 0; i < 5; ++i) {
            address a = actors[i];
            if (!ch.frozen(a)) {
                assertLe(ch.activeNetDebit(a), ch.initialMargin(a) * ch.MARGIN_MULTIPLIER(), "ACTIVE_DEBIT_OVER_CAP");
            }
        }
    }

    /// @notice maxNetDebitOf() always enforces the post-default Cover-1 auto-throttle:
    ///         activeNetDebit + maxNetDebitOf <= min(4 * initialMargin, initialMargin + totalDefaultFund).
    function invariant_maxNetDebitRespectsCover1Throttle() public view {
        uint256 df = ch.totalDefaultFund();
        for (uint256 i = 0; i < 5; ++i) {
            address a = actors[i];
            uint256 room = ch.maxNetDebitOf(a);
            if (room > 0) {
                uint256 projected = ch.activeNetDebit(a) + room;
                assertLe(projected, ch.initialMargin(a) * ch.MARGIN_MULTIPLIER(), "ROOM_EXCEEDS_4X");
                assertLe(projected, ch.initialMargin(a) + df, "ROOM_EXCEEDS_COVER1");
            }
        }
    }

    /// @notice Zero stranded default-fund tokens: reserve never exceeds total fund, member claims never exceed owned fund, and openEpochCount matches openEpochIds.
    function invariant_defaultFundAccountingAndEpochCount() public view {
        assertEq(ch.openEpochCount(), handler.openEpochCount(), "OPEN_EPOCH_COUNT_MISMATCH");
        assertLe(ch.reserveDefaultFund(), ch.totalDefaultFund(), "RESERVE_EXCEEDS_TOTAL_DF");
        if (ch.totalDefaultFundShares() == 0) {
            // Only the locked, unowned reserve may remain without shareholders.
            assertEq(ch.totalDefaultFund(), ch.reserveDefaultFund(), "STRANDED_DF_TOKENS_WITH_ZERO_SHARES");
        } else {
            uint256 sumMemberDf;
            for (uint256 i = 0; i < 5; ++i) {
                sumMemberDf += ch.defaultFundBalanceOf(actors[i]);
            }
            assertLe(sumMemberDf, ch.totalDefaultFund() - ch.reserveDefaultFund(), "MEMBER_DF_EXCEEDS_OWNED");
        }
    }
}

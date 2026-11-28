// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {EpochApprovals} from "./EpochApprovals.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";
import {ClearlineReceiver, ClearlineReceiverFactory} from "../src/ClearlineReceiverFactory.sol";
import {ClearlineClearinghouse} from "../src/ClearlineClearinghouse.sol";

contract ClearlineClearinghouseTest is EpochApprovals {
    MockUSDC internal token;
    ClearlineReceiverFactory internal factory;
    ClearlineClearinghouse internal ch;

    address internal coordinator = address(0xC00D);
    address internal hspRelayer = address(0x1aaA5E4371aAdf96bEfb5bd2Af4d896FD16915Ea);

    // 5 simulated vendor operator wallets (sorted strictly ascending for canonical legs)
    uint256 internal constant DESK_PK = 0xA11CE;
    address internal deskBroker;
    // Keys chosen so addresses keep the original ascending order (0x28.. < 0x3E.. < 0x47.. < 0x52..)
    address internal auditScan;
    address internal depthSight;
    address internal chainFeed;
    address internal veriCheck;

    // Exact 1:1 on-chain 6-decimal amounts ($0.0500 bond, $0.0300 fund share -> $0.1500 Cover-1 fund, $0.1820 net)
    uint256 internal constant BOND = 50_000; // $0.0500
    uint256 internal constant DF_SHARE = 30_000; // $0.0300 (5 * 30_000 = 150_000 = Cover-1!)
    uint256 internal constant NET_DEBIT = 182_000; // $0.1820

    function setUp() public {
        vm.warp(1_800_000_000);
        deskBroker = _registerKey(DESK_PK);
        auditScan = _registerKey(0xC1EA0002);
        depthSight = _registerKey(0xC1EA0005);
        chainFeed = _registerKey(0xC1EA000a);
        veriCheck = _registerKey(0xC1EA000d);

        token = new MockUSDC();
        factory = new ClearlineReceiverFactory();
        ch = new ClearlineClearinghouse(address(token), factory, coordinator);

        address[5] memory ops = [deskBroker, auditScan, depthSight, chainFeed, veriCheck];
        for (uint256 i = 0; i < ops.length; ++i) {
            token.mint(ops[i], 1_000_000); // $1.00 each
            vm.startPrank(ops[i]);
            token.approve(address(ch), type(uint256).max);
            ch.depositInitialMargin(BOND);
            ch.depositDefaultFund(DF_SHARE);
            for (uint256 j = 0; j < ops.length; ++j) {
                if (i != j) ch.setCounterpartyAllowed(ops[j], true);
            }
            vm.stopPrank();
        }
    }

    function _demoLegs()
        internal
        view
        returns (ClearlineClearinghouse.LegInput[] memory debtors, ClearlineClearinghouse.LegInput[] memory creditors)
    {
        debtors = new ClearlineClearinghouse.LegInput[](1);
        debtors[0] = ClearlineClearinghouse.LegInput({account: deskBroker, amount: NET_DEBIT});

        // 4 net creditor operators summing strictly to 182_000 ($0.1820)
        creditors = new ClearlineClearinghouse.LegInput[](4);
        creditors[0] = ClearlineClearinghouse.LegInput({account: auditScan, amount: 66_000});
        creditors[1] = ClearlineClearinghouse.LegInput({account: depthSight, amount: 58_000});
        creditors[2] = ClearlineClearinghouse.LegInput({account: chainFeed, amount: 35_000});
        creditors[3] = ClearlineClearinghouse.LegInput({account: veriCheck, amount: 23_000});
    }

    function _signEip3009(
        uint256 pk,
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce
    ) internal view returns (uint8 v, bytes32 r, bytes32 s) {
        bytes32 structHash = keccak256(
            abi.encode(token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), from, to, value, validAfter, validBefore, nonce)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        return vm.sign(pk, digest);
    }

    /// @notice Full happy path: HSP EIP-3009 relayer settles $0.1820 directly to zero-code CREATE2 receiver ->
    ///         permissionless sweepDebtor -> settleEpoch -> debtor's $0.0500 bond stays untouched & reusable for Epoch 2!
    function test_happyPath_HSP_CREATE2_and_ReusableBond() public {
        (ClearlineClearinghouse.LegInput[] memory debtors, ClearlineClearinghouse.LegInput[] memory creditors) =
            _demoLegs();

        uint256 epochId = _open(ch, coordinator, keccak256("epoch-1-valid"), keccak256("epoch-1-excluded"), debtors, creditors, uint64(block.timestamp + 300), true);

        address receiver = ch.predictDebtorReceiver(epochId, deskBroker);
        assertEq(receiver.code.length, 0, "receiver should be zero-code counterfactual before sweep");

        // HSP relayer broadcasts gasless EIP-3009 transferWithAuthorization directly to counterfactual CREATE2 pay_to
        {
            bytes32 nonce = keccak256("hsp-epoch-1-nonce");
            (uint8 v, bytes32 r, bytes32 s) =
                _signEip3009(DESK_PK, deskBroker, receiver, NET_DEBIT, block.timestamp - 1, block.timestamp + 300, nonce);

            vm.prank(hspRelayer);
            token.transferWithAuthorization(
                deskBroker, receiver, NET_DEBIT, block.timestamp - 1, block.timestamp + 300, nonce, v, r, s
            );
        }

        assertEq(token.balanceOf(receiver), NET_DEBIT, "HSP funds arrived at counterfactual CREATE2 receiver");

        {
            uint256 balAuditBefore = token.balanceOf(auditScan);
            uint256 balDepthBefore = token.balanceOf(depthSight);
            uint256 balChainBefore = token.balanceOf(chainFeed);
            uint256 balVeriBefore = token.balanceOf(veriCheck);

            // Anyone can sweep and settle permissionlessly
            ch.sweepDebtor(epochId, deskBroker);
            assertTrue(receiver.code.length > 0, "receiver deployed on sweep");
            ch.settleEpoch(epochId);
            _claimAll(ch, epochId);

            assertEq(token.balanceOf(auditScan) - balAuditBefore, 66_000, "AuditScan paid 100%");
            assertEq(token.balanceOf(depthSight) - balDepthBefore, 58_000, "DepthSight paid 100%");
            assertEq(token.balanceOf(chainFeed) - balChainBefore, 35_000, "ChainFeed paid 100%");
            assertEq(token.balanceOf(veriCheck) - balVeriBefore, 23_000, "VeriCheck paid 100%");
        }

        // Reusable bond check: deskBroker's $0.0500 bond & $0.0300 default fund untouched and unlocked for Epoch 2!
        assertEq(ch.initialMargin(deskBroker), BOND, "reusable bond untouched after HSP settlement");
        assertEq(ch.lockedEpochs(deskBroker), 0, "debtor unlocked after epoch settles");
        assertEq(ch.activeNetDebit(deskBroker), 0, "active debit cleared");

        // Reuse the SAME bond immediately in Epoch 2 without re-depositing!
        uint256 epoch2 = _open(ch, coordinator, keccak256("epoch-2-valid"), keccak256("epoch-2-excluded"), debtors, creditors, uint64(block.timestamp + 300), true);
        assertEq(epoch2, 2, "same bond reused for epoch 2");
    }

    /// @notice Cover-1 Default Waterfall: Desk Broker skips $0.1820 HSP payment ->
    ///         Tier 1 slashes $0.0500 bond + burns defaulter's DF shares & freezes ->
    ///         Tier 2 draws $0.1320 from $0.1500 Cover-1 Default Fund ->
    ///         All 4 creditors paid 100%, $0.0180 remains in Default Fund for honest members, honest bonds untouched!
    function test_defaultWaterfall_Cover1_CreditorsPaid100Percent() public {
        (ClearlineClearinghouse.LegInput[] memory debtors, ClearlineClearinghouse.LegInput[] memory creditors) =
            _demoLegs();

        uint256 epochId = _open(ch, coordinator, keccak256("epoch-default"), keccak256("excluded"), debtors, creditors, uint64(block.timestamp + 60), true);

        // Cannot liquidate before settlementDeadline
        vm.expectRevert(
            abi.encodeWithSelector(
                ClearlineClearinghouse.DeadlineNotReached.selector, uint64(block.timestamp + 60), block.timestamp
            )
        );
        ch.liquidateDefault(epochId, deskBroker);

        // Advance past settlement deadline -> permissionless liquidation
        vm.warp(block.timestamp + 61);
        uint256 balAuditBefore = token.balanceOf(auditScan);
        uint256 balDepthBefore = token.balanceOf(depthSight);
        uint256 balChainBefore = token.balanceOf(chainFeed);
        uint256 balVeriBefore = token.balanceOf(veriCheck);

        ch.liquidateDefault(epochId, deskBroker);
        ch.settleEpoch(epochId);
        _claimAll(ch, epochId);

        // Creditors paid 100% despite total default!
        assertEq(token.balanceOf(auditScan) - balAuditBefore, 66_000, "AuditScan paid 100% on default");
        assertEq(token.balanceOf(depthSight) - balDepthBefore, 58_000, "DepthSight paid 100% on default");
        assertEq(token.balanceOf(chainFeed) - balChainBefore, 35_000, "ChainFeed paid 100% on default");
        assertEq(token.balanceOf(veriCheck) - balVeriBefore, 23_000, "VeriCheck paid 100% on default");

        // Verify Tier 1 + Tier 2 state transitions
        assertEq(ch.initialMargin(deskBroker), 0, "defaulter bond slashed to 0");
        assertEq(ch.defaultFundBalanceOf(deskBroker), 0, "defaulter DF share forfeited");
        assertTrue(ch.frozen(deskBroker), "defaulter frozen");
        assertEq(ch.defaultCount(deskBroker), 1, "default counter incremented");
        assertEq(ch.totalDefaultFund(), 18_000, "150_000 - 132_000 = 18_000 remaining in Cover-1 pool");

        // Honest members' Initial Margin bonds are NEVER touched!
        assertEq(ch.initialMargin(auditScan), BOND, "honest bond untouched");
        assertEq(ch.initialMargin(depthSight), BOND, "honest bond untouched");
        assertEq(ch.initialMargin(chainFeed), BOND, "honest bond untouched");
        assertEq(ch.initialMargin(veriCheck), BOND, "honest bond untouched");

        // Honest members can withdraw their remaining share ($0.0180 / 4 = $0.0045 each)
        assertEq(ch.defaultFundBalanceOf(auditScan), 4_500, "honest member owns 1/4 of remaining 18_000");
        vm.prank(auditScan);
        ch.withdrawDefaultFund(DF_SHARE);
        assertEq(ch.defaultFundBalanceOf(auditScan), 0, "honest DF share withdrawn cleanly");
    }

    /// @notice Post-Default Cover-1 Auto-Throttle & Replenishment Gate:
    ///         After Epoch 1's $0.1820 default draws the Default Fund from $0.1500 down to $0.0180,
    ///         Round 2 automatically throttles max net debit from $0.2000 down to $0.0680 ($0.0500 bond + $0.0180 fund)
    ///         and rejects higher exposure with Cover1CapExceeded until operators replenish the fund.
    function test_postDefault_Cover1AutoThrottle_And_Replenishment() public {
        (ClearlineClearinghouse.LegInput[] memory debtors, ClearlineClearinghouse.LegInput[] memory creditors) =
            _demoLegs();

        uint256 ep1 = _open(ch, coordinator, keccak256("ep1-default"), keccak256("excluded"), debtors, creditors, uint64(block.timestamp + 60), true);
        vm.warp(block.timestamp + 61);
        ch.liquidateDefault(ep1, deskBroker);
        ch.settleEpoch(ep1);
        _claimAll(ch, ep1);

        // Default Fund dropped $0.1500 -> $0.0180; honest member auditScan's maxNetDebit auto-throttles to $0.0680
        assertEq(ch.totalDefaultFund(), 18_000, "DF dropped to 18_000");
        assertEq(ch.maxNetDebitOf(auditScan), 68_000, "auto-throttled to bond (50k) + remaining DF (18k)");

        // Attempting to open Round 2 at $0.1000 (uncovered $0.0500 > remaining DF $0.0180) reverts with Cover1CapExceeded!
        ClearlineClearinghouse.LegInput[] memory d2 = new ClearlineClearinghouse.LegInput[](1);
        d2[0] = ClearlineClearinghouse.LegInput({account: auditScan, amount: 100_000});
        ClearlineClearinghouse.LegInput[] memory c2 = new ClearlineClearinghouse.LegInput[](1);
        c2[0] = ClearlineClearinghouse.LegInput({account: depthSight, amount: 100_000});

        _openExpectRevert(ch, coordinator, abi.encodeWithSelector(ClearlineClearinghouse.Cover1CapExceeded.selector, auditScan, 50_000, 18_000), keccak256("ep2-unreplenished"), bytes32(0), d2, c2, uint64(block.timestamp + 60), true);

        // Throttled Round 2 at $0.0680 ($0.0180 uncovered == remaining DF) succeeds and stays 100% Cover-1 solvent!
        d2[0].amount = 68_000;
        c2[0].amount = 68_000;
        uint256 ep2 = _open(ch, coordinator, keccak256("ep2-throttled"), bytes32(0), d2, c2, uint64(block.timestamp + 60), true);
        assertEq(ep2, 2, "throttled round admitted safely");

        // Settle throttled Round 2 via HSP, then replenish Default Fund back to $0.1500 -> full $0.2000 unlocks!
        address r2 = ch.predictDebtorReceiver(ep2, auditScan);
        vm.prank(auditScan);
        token.transfer(r2, 68_000);
        ch.sweepDebtor(ep2, auditScan);
        ch.settleEpoch(ep2);
        _claimAll(ch, ep2);

        // 4 remaining honest operators top up $0.0330 each (4 * 33_000 = 132_000 -> totalDefaultFund = 150_000)
        address[4] memory honest = [auditScan, depthSight, chainFeed, veriCheck];
        for (uint256 i = 0; i < 4; ++i) {
            vm.prank(honest[i]);
            ch.depositDefaultFund(33_000);
        }
        assertEq(ch.totalDefaultFund(), 150_000, "Cover-1 fund replenished to 150_000");
        assertEq(ch.maxNetDebitOf(auditScan), 200_000, "full 4x clearing capacity unlocked after replenishment");
    }

    /// @notice Catastrophic >Cover-1 default triggers Tier 3 Pro-Rata Allocation + Default Fund Wipeout Isolation.
    function test_defaultWaterfall_CatastrophicTier3_ProRata_And_WipeoutIsolation() public {
        // Two debtors each owe $0.2000 ($0.4000 total) against only $0.1000 combined bonds + $0.1500 Default Fund = $0.2500 max recovery
        // Ensure strictly ascending order between deskBroker and auditScan
        ClearlineClearinghouse.LegInput[] memory debtors = new ClearlineClearinghouse.LegInput[](2);
        if (deskBroker < auditScan) {
            debtors[0] = ClearlineClearinghouse.LegInput({account: deskBroker, amount: 200_000});
            debtors[1] = ClearlineClearinghouse.LegInput({account: auditScan, amount: 200_000});
        } else {
            debtors[0] = ClearlineClearinghouse.LegInput({account: auditScan, amount: 200_000});
            debtors[1] = ClearlineClearinghouse.LegInput({account: deskBroker, amount: 200_000});
        }

        ClearlineClearinghouse.LegInput[] memory creditors = new ClearlineClearinghouse.LegInput[](2);
        creditors[0] = ClearlineClearinghouse.LegInput({account: depthSight, amount: 300_000});
        creditors[1] = ClearlineClearinghouse.LegInput({account: chainFeed, amount: 100_000});

        uint256 epochId = _open(ch, coordinator, keccak256("catastrophic"), keccak256("none"), debtors, creditors, uint64(block.timestamp + 60), true);

        vm.warp(block.timestamp + 61);
        uint256 dBefore = token.balanceOf(depthSight);
        uint256 cBefore = token.balanceOf(chainFeed);

        ch.liquidateDefault(epochId, deskBroker);
        ch.liquidateDefault(epochId, auditScan);
        ch.settleEpoch(epochId);
        _claimAll(ch, epochId);

        // Total recovered: 50k + 50k (Tier 1) + 150k (Tier 2) = 250k of 400k (62.5% pro-rata)
        assertEq(token.balanceOf(depthSight) - dBefore, 187_500, "DepthSight receives exact 62.5% pro-rata");
        assertEq(token.balanceOf(chainFeed) - cBefore, 62_500, "ChainFeed receives exact 62.5% pro-rata");
        assertEq(ch.totalDefaultFund(), 0, "Default fund drained to 0");
        assertEq(ch.defaultFundEpoch(), 2, "Wipeout epoch incremented to isolate stale shares");

        // Fresh deposit after wipeout MUST NOT be diluted by old wiped-out shares!
        vm.prank(veriCheck);
        ch.depositDefaultFund(100_000);
        assertEq(ch.defaultFundBalanceOf(veriCheck), 100_000, "fresh depositor owns 100% of new pool");
        assertEq(ch.defaultFundBalanceOf(depthSight), 0, "wiped-out old shares have 0 claim on new pool");
    }

    /// @notice Refusal #1: MARGIN_CAP_EXCEEDED (> 4x bond) AND concurrent overlapping epochs cannot bypass cap.
    function test_refusal_MarginCapExceeded_SingleAndOverlapping() public {
        ClearlineClearinghouse.LegInput[] memory debtors = new ClearlineClearinghouse.LegInput[](1);
        debtors[0] = ClearlineClearinghouse.LegInput({account: deskBroker, amount: 200_001}); // > 4 * 50_000

        ClearlineClearinghouse.LegInput[] memory creditors = new ClearlineClearinghouse.LegInput[](1);
        creditors[0] = ClearlineClearinghouse.LegInput({account: auditScan, amount: 200_001});

        _openExpectRevert(ch, coordinator, abi.encodeWithSelector(ClearlineClearinghouse.MarginCapExceeded.selector, deskBroker, 200_001, 200_000), keccak256("cap"), bytes32(0), debtors, creditors, uint64(block.timestamp + 60), true);

        // Overlapping epoch check: 150k + 60k = 210k > 200k cap
        debtors[0].amount = 150_000;
        creditors[0].amount = 150_000;
        _open(ch, coordinator, keccak256("ep1"), bytes32(0), debtors, creditors, uint64(block.timestamp + 60), true);

        debtors[0].amount = 60_000;
        creditors[0].amount = 60_000;
        _openExpectRevert(ch, coordinator, abi.encodeWithSelector(ClearlineClearinghouse.MarginCapExceeded.selector, deskBroker, 210_000, 200_000), keccak256("ep2"), bytes32(0), debtors, creditors, uint64(block.timestamp + 60), true);
    }

    /// @notice Human Decision #2 ("With whom"): revoking a counterparty blocks epoch admission.
    function test_refusal_CounterpartyNotAllowed() public {
        vm.prank(deskBroker);
        ch.setCounterpartyAllowed(veriCheck, false);

        (ClearlineClearinghouse.LegInput[] memory debtors, ClearlineClearinghouse.LegInput[] memory creditors) =
            _demoLegs();

        _openExpectRevert(ch, coordinator, abi.encodeWithSelector(ClearlineClearinghouse.CounterpartyNotAllowed.selector, deskBroker, veriCheck), keccak256("blocked"), bytes32(0), debtors, creditors, uint64(block.timestamp + 60), true);
    }

    /// @notice Conservation of value & duplicate-account guards + bond withdrawal lock while epoch is open.
    function test_refusal_ConservationAndWithdrawLock() public {
        ClearlineClearinghouse.LegInput[] memory debtors = new ClearlineClearinghouse.LegInput[](1);
        debtors[0] = ClearlineClearinghouse.LegInput({account: deskBroker, amount: 100_000});

        ClearlineClearinghouse.LegInput[] memory creditors = new ClearlineClearinghouse.LegInput[](1);
        creditors[0] = ClearlineClearinghouse.LegInput({account: auditScan, amount: 99_999});

        _openExpectRevert(ch, coordinator, abi.encodeWithSelector(ClearlineClearinghouse.ConservationViolated.selector, 100_000, 99_999), keccak256("unbalanced"), bytes32(0), debtors, creditors, uint64(block.timestamp + 60), true);

        // Open valid epoch -> debtor cannot withdraw bond while open
        creditors[0].amount = 100_000;
        _open(ch, coordinator, keccak256("valid"), bytes32(0), debtors, creditors, uint64(block.timestamp + 60), true);

        vm.prank(deskBroker);
        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.MemberHasOpenEpochs.selector, deskBroker, 1));
        ch.withdrawInitialMargin(10_000);
    }

    /// @notice Direct receiver protection: only factory can sweep ClearlineReceiver.
    function test_receiverOnlyFactoryCanSweep() public {
        address receiver = factory.deployReceiver(address(ch), 1, deskBroker, address(token));
        vm.prank(deskBroker);
        vm.expectRevert(ClearlineReceiver.OnlyFactory.selector);
        ClearlineReceiver(receiver).sweep(address(token));
    }

    /// @notice Security regression: non-participating member CANNOT withdraw Default Fund while ANY epoch is open
    ///         (prevents mid-epoch Cover-1 rug-pull), and voluntary freezeSelf() still allows clean margin exit once settled.
    function test_security_DefaultFundLockedMidEpoch_And_FreezeSelfCanExit() public {
        // Open epoch involving ONLY deskBroker -> auditScan (veriCheck has lockedEpochs == 0)
        ClearlineClearinghouse.LegInput[] memory debtors = new ClearlineClearinghouse.LegInput[](1);
        debtors[0] = ClearlineClearinghouse.LegInput({account: deskBroker, amount: 182_000});
        ClearlineClearinghouse.LegInput[] memory creditors = new ClearlineClearinghouse.LegInput[](1);
        creditors[0] = ClearlineClearinghouse.LegInput({account: auditScan, amount: 182_000});

        uint256 epId = _open(ch, coordinator, keccak256("mid-epoch-lock"), bytes32(0), debtors, creditors, uint64(block.timestamp + 60), true);
        assertEq(ch.openEpochCount(), 1, "openEpochCount tracked");
        assertEq(ch.lockedEpochs(veriCheck), 0, "veriCheck is not in this epoch");

        // Even though veriCheck is not in epId, it MUST NOT drain the Cover-1 Default Fund mid-epoch!
        vm.prank(veriCheck);
        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.DefaultFundLockedWhileEpochsOpen.selector, 1));
        ch.withdrawDefaultFund(DF_SHARE);

        // Premature sweepDebtor with insufficient balance reverts cleanly without losing funds
        address receiver = ch.predictDebtorReceiver(epId, deskBroker);
        vm.prank(deskBroker);
        token.transfer(receiver, 50_000);
        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.InsufficientHSPDeposit.selector, 182_000, 50_000));
        ch.sweepDebtor(epId, deskBroker);
        assertEq(token.balanceOf(receiver), 50_000, "partial deposit safely intact in receiver after failed sweep");

        // Top up remaining 132_000, sweep and settle -> openEpochCount returns to 0 -> veriCheck can withdraw DF & freezeSelf can withdraw bond
        vm.prank(deskBroker);
        token.transfer(receiver, 132_000);
        ch.sweepDebtor(epId, deskBroker);
        ch.settleEpoch(epId);
        _claimAll(ch, epId);
        assertEq(ch.openEpochCount(), 0, "openEpochCount back to 0");

        vm.startPrank(veriCheck);
        ch.freezeSelf();
        ch.withdrawDefaultFund(DF_SHARE);
        ch.withdrawInitialMargin(BOND);
        vm.stopPrank();
        assertEq(ch.initialMargin(veriCheck), 0, "self-frozen member exited cleanly");
        assertEq(ch.defaultFundBalanceOf(veriCheck), 0, "DF share withdrawn cleanly after epoch close");
    }

    /// @notice Fuzz test: Cover-1 default waterfall conservation for any valid debtor net debit within 4x bond.
    function testFuzz_cover1DefaultWaterfall(uint256 netDebit, uint256 partialPaid) public {
        netDebit = (netDebit % (BOND * 4)) + 1; // 1 .. 200_000
        partialPaid = partialPaid % netDebit; // 0 .. netDebit - 1

        ClearlineClearinghouse.LegInput[] memory debtors = new ClearlineClearinghouse.LegInput[](1);
        debtors[0] = ClearlineClearinghouse.LegInput({account: deskBroker, amount: netDebit});
        ClearlineClearinghouse.LegInput[] memory creditors = new ClearlineClearinghouse.LegInput[](1);
        creditors[0] = ClearlineClearinghouse.LegInput({account: auditScan, amount: netDebit});

        uint256 epochId = _open(ch, coordinator, keccak256("fuzz"), bytes32(0), debtors, creditors, uint64(block.timestamp + 60), true);

        if (partialPaid > 0) {
            address receiver = ch.predictDebtorReceiver(epochId, deskBroker);
            vm.prank(deskBroker);
            token.transfer(receiver, partialPaid);
        }

        uint256 credBefore = token.balanceOf(auditScan);
        uint256 dfBefore = ch.totalDefaultFund();

        vm.warp(block.timestamp + 61);
        ch.liquidateDefault(epochId, deskBroker);
        ch.settleEpoch(epochId);
        _claimAll(ch, epochId);

        // Cover-1 guarantee: because DF (150k) >= 3 * BOND (150k), single-debtor default ALWAYS pays 100%!
        assertEq(token.balanceOf(auditScan) - credBefore, netDebit, "Cover-1 guarantees 100% payout");
        assertGe(
            token.balanceOf(address(ch)),
            ch.totalInitialMargin() + ch.totalDefaultFund(),
            "clearinghouse remains solvent"
        );
        uint256 expectedTier1 = (netDebit - partialPaid) < BOND ? (netDebit - partialPaid) : BOND;
        uint256 expectedTier2 = (netDebit - partialPaid) - expectedTier1;
        assertEq(dfBefore - ch.totalDefaultFund(), expectedTier2, "exact Tier 2 draw");
    }

    // -------------------------------------------------------------------------
    // Participant approvals: the coordinator cannot charge or credit a wallet without its signature
    // -------------------------------------------------------------------------

    function test_approval_MissingCreditorSignatureRefused() public {
        (ClearlineClearinghouse.LegInput[] memory debtors, ClearlineClearinghouse.LegInput[] memory creditors) =
            _demoLegs();
        uint64 deadline = uint64(block.timestamp + 300);
        bytes[] memory sigs = _approvalSigs(ch, keccak256("r"), bytes32(0), debtors, creditors, deadline, true);
        sigs[2] = ""; // depthSight never signed

        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.ParticipantSignatureMissing.selector, depthSight));
        ch.openEpoch(keccak256("r"), bytes32(0), debtors, creditors, deadline, true, sigs);

        bytes[] memory short = new bytes[](4);
        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.SignatureCountMismatch.selector, 5, 4));
        ch.openEpoch(keccak256("r"), bytes32(0), debtors, creditors, deadline, true, short);
    }

    function test_approval_CoordinatorCannotAlterSignedAmounts() public {
        (ClearlineClearinghouse.LegInput[] memory debtors, ClearlineClearinghouse.LegInput[] memory creditors) =
            _demoLegs();
        uint64 deadline = uint64(block.timestamp + 300);
        bytes[] memory sigs = _approvalSigs(ch, keccak256("r"), bytes32(0), debtors, creditors, deadline, true);

        // Still balanced, but moves $0.0100 of AuditScan's credit to VeriCheck after everyone signed.
        creditors[0].amount -= 10_000;
        creditors[3].amount += 10_000;

        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.ParticipantSignatureMissing.selector, deskBroker));
        ch.openEpoch(keccak256("r"), bytes32(0), debtors, creditors, deadline, true, sigs);
    }

    function test_approval_SignaturesCannotBeReplayedForNextEpoch() public {
        (ClearlineClearinghouse.LegInput[] memory debtors, ClearlineClearinghouse.LegInput[] memory creditors) =
            _demoLegs();
        uint64 deadline = uint64(block.timestamp + 300);
        bytes[] memory sigs = _approvalSigs(ch, keccak256("r"), bytes32(0), debtors, creditors, deadline, true);

        vm.prank(coordinator);
        ch.openEpoch(keccak256("r"), bytes32(0), debtors, creditors, deadline, true, sigs);

        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.ParticipantSignatureMissing.selector, deskBroker));
        ch.openEpoch(keccak256("r"), bytes32(0), debtors, creditors, deadline, true, sigs);
    }

    /// @notice A sole safety-fund shareholder defaults: its forfeited remainder becomes locked reserve that still
    ///         covers defaults, while the next depositor only owns what it deposited.
    function test_reserve_SoleShareholderDefault_NotCapturedByNextDepositor() public {
        ClearlineClearinghouse fresh = new ClearlineClearinghouse(address(token), factory, coordinator);
        address[2] memory pair = [deskBroker, auditScan];
        for (uint256 i = 0; i < 2; ++i) {
            vm.startPrank(pair[i]);
            token.approve(address(fresh), type(uint256).max);
            fresh.depositInitialMargin(BOND);
            fresh.setCounterpartyAllowed(pair[1 - i], true);
            vm.stopPrank();
        }
        vm.prank(deskBroker);
        fresh.depositDefaultFund(DF_SHARE); // the only shareholder

        ClearlineClearinghouse.LegInput[] memory debtors = new ClearlineClearinghouse.LegInput[](1);
        debtors[0] = ClearlineClearinghouse.LegInput({account: deskBroker, amount: 70_000});
        ClearlineClearinghouse.LegInput[] memory creditors = new ClearlineClearinghouse.LegInput[](1);
        creditors[0] = ClearlineClearinghouse.LegInput({account: auditScan, amount: 70_000});
        uint256 epochId = _open(fresh, coordinator, keccak256("sole"), bytes32(0), debtors, creditors, uint64(block.timestamp + 60), true);

        vm.warp(block.timestamp + 61);
        fresh.liquidateDefault(epochId, deskBroker); // Tier 1: 50_000 bond, Tier 2: 20_000 from fund
        fresh.settleEpoch(epochId);
        _claimAll(fresh, epochId);

        assertEq(fresh.totalDefaultFundShares(), 0, "defaulter forfeited the only shares");
        assertEq(fresh.totalDefaultFund(), 10_000, "10_000 left in the fund");
        assertEq(fresh.reserveDefaultFund(), 10_000, "unowned remainder locked as reserve");

        vm.startPrank(veriCheck);
        token.approve(address(fresh), type(uint256).max);
        fresh.depositDefaultFund(DF_SHARE);
        vm.stopPrank();
        assertEq(fresh.defaultFundBalanceOf(veriCheck), DF_SHARE, "new depositor owns only its own deposit");
        assertEq(fresh.totalDefaultFund(), 40_000, "reserve still counts as cover");
    }

    // -------------------------------------------------------------------------
    // Pull payments, exact receipts, and late/duplicate HSP transfers
    // -------------------------------------------------------------------------

    function _openPaidAndSettled() internal returns (uint256 epochId) {
        (ClearlineClearinghouse.LegInput[] memory debtors, ClearlineClearinghouse.LegInput[] memory creditors) =
            _demoLegs();
        epochId = _open(ch, coordinator, keccak256("paid"), bytes32(0), debtors, creditors, uint64(block.timestamp + 300), true);
        address receiver = ch.predictDebtorReceiver(epochId, deskBroker);
        vm.prank(deskBroker);
        token.transfer(receiver, NET_DEBIT);
        ch.sweepDebtor(epochId, deskBroker);
        ch.settleEpoch(epochId);
    }

    /// @notice One creditor that cannot receive the token never blocks settlement or the other payouts,
    ///         and can still collect to another address.
    function test_claims_BlockedCreditorDoesNotBlockSettlement() public {
        token.setBlocked(depthSight, true);
        uint256 epochId = _openPaidAndSettled();

        assertEq(ch.totalClaimable(), NET_DEBIT, "all four payouts allocated and reserved");
        assertEq(ch.lockedEpochs(depthSight), 0, "creditor unlocked at settlement");

        uint256 auditBefore = token.balanceOf(auditScan);
        ch.claimFor(epochId, auditScan);
        ch.claimFor(epochId, chainFeed);
        ch.claimFor(epochId, veriCheck);
        assertEq(token.balanceOf(auditScan) - auditBefore, 66_000, "AuditScan paid in full");

        vm.expectRevert();
        ch.claimFor(epochId, depthSight);
        assertEq(ch.totalClaimable(), 58_000, "DepthSight's payout stays reserved");

        address rescue = address(0xBEEF);
        vm.prank(depthSight);
        ch.claimTo(epochId, rescue);
        assertEq(token.balanceOf(rescue), 58_000, "DepthSight collects to another address");
        assertEq(ch.totalClaimable(), 0, "nothing left outstanding");

        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.NothingToClaim.selector, epochId, auditScan));
        ch.claimFor(epochId, auditScan);
        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.CreditorNotFound.selector, epochId, deskBroker));
        ch.claimFor(epochId, deskBroker);
    }

    /// @notice A duplicate HSP payment after the leg settled goes back to the debtor, never stuck or to anyone else.
    function test_recoverExcess_DuplicatePaymentReturnedToDebtor() public {
        (ClearlineClearinghouse.LegInput[] memory debtors, ClearlineClearinghouse.LegInput[] memory creditors) =
            _demoLegs();
        uint256 epochId = _open(ch, coordinator, keccak256("dup"), bytes32(0), debtors, creditors, uint64(block.timestamp + 300), true);
        address receiver = ch.predictDebtorReceiver(epochId, deskBroker);

        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.DebtorLegNotSettled.selector, epochId, deskBroker));
        ch.recoverExcess(epochId, deskBroker);

        vm.startPrank(deskBroker);
        token.transfer(receiver, NET_DEBIT);
        vm.stopPrank();
        ch.sweepDebtor(epochId, deskBroker);

        vm.prank(deskBroker);
        token.transfer(receiver, NET_DEBIT); // retry after a timeout pays again
        uint256 before = token.balanceOf(deskBroker);
        vm.prank(address(0xD00D)); // anyone can trigger it
        assertEq(ch.recoverExcess(epochId, deskBroker), NET_DEBIT, "duplicate payment recovered");
        assertEq(token.balanceOf(deskBroker) - before, NET_DEBIT, "returned to the debtor");
        assertEq(token.balanceOf(receiver), 0, "receiver empty");
    }

    /// @notice Deposits credit only what actually arrived; a short (fee-on-transfer) transfer is refused.
    function test_deposit_ExactReceiptRequired() public {
        token.setTransferFee(1);
        vm.prank(auditScan);
        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.UnexpectedTransferAmount.selector, 10_000, 9_999));
        ch.depositInitialMargin(10_000);
        vm.prank(auditScan);
        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.UnexpectedTransferAmount.selector, 10_000, 9_999));
        ch.depositDefaultFund(10_000);

        vm.expectRevert(abi.encodeWithSelector(ClearlineClearinghouse.TokenHasNoCode.selector, address(0x1234)));
        new ClearlineClearinghouse(address(0x1234), factory, coordinator);
    }
}

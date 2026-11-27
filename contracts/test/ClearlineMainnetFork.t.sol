// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./TestBase.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";
import {ClearlineReceiverFactory} from "../src/ClearlineReceiverFactory.sol";
import {ClearlineClearinghouse} from "../src/ClearlineClearinghouse.sol";

/// @notice Fork tests against LIVE HashKey Chain Mainnet (Chain ID 177) tokens:
///         - REAL USDT (`0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029`, OptimismMintableERC20, 6 dec)
///         - REAL USDC.e (`0x054ed45810DbBAb8B27668922D110669c9D88D0a`, FiatTokenV2_2 "Bridged USDC", 6 dec)
///         Run with: `forge test --match-contract ClearlineMainnetForkTest --fork-url https://mainnet.hsk.xyz`
contract ClearlineMainnetForkTest is TestBase {
    address internal constant HSK_MAINNET_USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
    address internal constant HSK_MAINNET_USDC = 0x054ed45810DbBAb8B27668922D110669c9D88D0a;
    // Live HSKSwap WHSK/USDT 0.3% pool holds real mainnet USDT (verified live 2026-11-27)
    address internal constant LIVE_USDT_WHALE = 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC;

    address internal coordinator = address(0xC00D);
    address internal deskBroker = address(0x1000000000000000000000000000000000000001);
    address internal auditScan = address(0x2000000000000000000000000000000000000002);
    address internal depthSight = address(0x3000000000000000000000000000000000000003);
    address internal chainFeed = address(0x4000000000000000000000000000000000000004);
    address internal veriCheck = address(0x5000000000000000000000000000000000000005);

    function testFork_HashKeyMainnet177_RealUSDT_ClearingAndDefaultWaterfall() public {
        // Skip cleanly if run without --fork-url https://mainnet.hsk.xyz
        if (block.chainid != 177) return;

        IERC20Minimal usdt = IERC20Minimal(HSK_MAINNET_USDT);
        assertEq(usdt.decimals(), 6, "HSK Mainnet USDT must be 6 decimals");
        assertTrue(usdt.balanceOf(LIVE_USDT_WHALE) >= 2_000_000, "HSKSwap pool holds real USDT");

        ClearlineReceiverFactory factory = new ClearlineReceiverFactory();
        ClearlineClearinghouse ch = new ClearlineClearinghouse(HSK_MAINNET_USDT, factory, coordinator);

        address[5] memory ops = [deskBroker, auditScan, depthSight, chainFeed, veriCheck];
        for (uint256 i = 0; i < 5; ++i) {
            vm.prank(LIVE_USDT_WHALE);
            assertTrue(usdt.transfer(ops[i], 300_000), "fund test op with real mainnet USDT");

            vm.startPrank(ops[i]);
            usdt.approve(address(ch), type(uint256).max);
            ch.depositInitialMargin(50_000); // $0.0500
            ch.depositDefaultFund(30_000); // $0.0300 -> $0.1500 Cover-1 pool
            for (uint256 j = 0; j < 5; ++j) {
                if (i != j) ch.setCounterpartyAllowed(ops[j], true);
            }
            vm.stopPrank();
        }

        // Epoch 1: Happy-path CREATE2 sweep + atomic payout on real HashKey Mainnet USDT
        ClearlineClearinghouse.LegInput[] memory debtors = new ClearlineClearinghouse.LegInput[](1);
        debtors[0] = ClearlineClearinghouse.LegInput({account: deskBroker, amount: 182_000});
        ClearlineClearinghouse.LegInput[] memory creditors = new ClearlineClearinghouse.LegInput[](4);
        creditors[0] = ClearlineClearinghouse.LegInput({account: auditScan, amount: 66_000});
        creditors[1] = ClearlineClearinghouse.LegInput({account: depthSight, amount: 58_000});
        creditors[2] = ClearlineClearinghouse.LegInput({account: chainFeed, amount: 35_000});
        creditors[3] = ClearlineClearinghouse.LegInput({account: veriCheck, amount: 23_000});

        vm.prank(coordinator);
        uint256 ep1 = ch.openEpoch(
            keccak256("mainnet-fork-ep1"), keccak256("excluded"), debtors, creditors, uint64(block.timestamp + 300), true
        );

        address receiver = ch.predictDebtorReceiver(ep1, deskBroker);
        vm.prank(deskBroker);
        assertTrue(usdt.transfer(receiver, 182_000), "simulate HSP USDT transfer to CREATE2 receiver");

        uint256 aBefore = usdt.balanceOf(auditScan);
        ch.sweepDebtor(ep1, deskBroker);
        ch.settleEpoch(ep1);
        assertEq(usdt.balanceOf(auditScan) - aBefore, 66_000, "AuditScan paid real mainnet USDT");
        assertEq(ch.initialMargin(deskBroker), 50_000, "Bond reusable for Epoch 2");

        // Epoch 2: Live Cover-1 Default Waterfall on real HashKey Mainnet USDT
        vm.prank(coordinator);
        uint256 ep2 = ch.openEpoch(
            keccak256("mainnet-fork-ep2"), keccak256("excluded"), debtors, creditors, uint64(block.timestamp + 60), true
        );

        vm.warp(block.timestamp + 61);
        uint256 dBefore = usdt.balanceOf(depthSight);
        ch.liquidateDefault(ep2, deskBroker);
        ch.settleEpoch(ep2);
        assertEq(usdt.balanceOf(depthSight) - dBefore, 58_000, "DepthSight paid 100% via Cover-1 waterfall");
        assertEq(ch.totalDefaultFund(), 18_000, "Exact $0.0180 left in Cover-1 Default Fund");
    }

    function testFork_HashKeyMainnet177_RealUSDCe_MetadataCheck() public view {
        if (block.chainid != 177) return;
        IERC20Minimal usdc = IERC20Minimal(HSK_MAINNET_USDC);
        assertEq(usdc.decimals(), 6, "HSK Mainnet USDC.e must be 6 decimals");
        assertTrue(HSK_MAINNET_USDC.code.length > 0, "HSK Mainnet USDC.e proxy live");
    }
}

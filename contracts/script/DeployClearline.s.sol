// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "../test/TestBase.sol";
import {ClearlineReceiverFactory} from "../src/ClearlineReceiverFactory.sol";
import {ClearlineClearinghouse} from "../src/ClearlineClearinghouse.sol";

/// @notice Guarded deployment script for HashKey Chain Mainnet (177), HashKey Testnet (133), and Base Sepolia (84532).
/// Usage:
///   DEPLOYER_PRIVATE_KEY=0x... SETTLEMENT_TOKEN=0x... COORDINATOR=0x... \
///   forge script script/DeployClearline.s.sol --rpc-url https://mainnet.hsk.xyz --broadcast --verify --verifier sourcify
contract DeployClearline is TestBase {
    function run() external returns (ClearlineReceiverFactory factory, ClearlineClearinghouse clearinghouse) {
        uint256 deployerPk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address settlementToken = vm.envAddress("SETTLEMENT_TOKEN");
        address coordinator = vm.envAddress("COORDINATOR");

        vm.startBroadcast(deployerPk);
        factory = new ClearlineReceiverFactory();
        clearinghouse = new ClearlineClearinghouse(settlementToken, factory, coordinator);
        vm.stopBroadcast();
    }
}

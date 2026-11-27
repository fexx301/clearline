// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Minimal, SafeTransferLib} from "./interfaces/IERC20Minimal.sol";

/// @title ClearlineReceiver
/// @notice Minimal deterministic CREATE2 deposit receiver for one (clearinghouse, epochId, debtor, token) HSP settlement leg.
///         Only the deploying ClearlineReceiverFactory can sweep funds, and only to the immutable clearinghouse.
contract ClearlineReceiver {
    using SafeTransferLib for address;

    address public immutable factory;
    address public immutable clearinghouse;

    error OnlyFactory();

    constructor(address _clearinghouse) {
        factory = msg.sender;
        clearinghouse = _clearinghouse;
    }

    /// @notice Transfers the entire balance of `token` held by this receiver to `clearinghouse`.
    function sweep(address token) external returns (uint256 swept) {
        if (msg.sender != factory) revert OnlyFactory();
        swept = IERC20Minimal(token).balanceOf(address(this));
        if (swept > 0) {
            token.safeTransfer(clearinghouse, swept);
        }
    }
}

/// @title ClearlineReceiverFactory
/// @notice Computes deterministic counterfactual `pay_to` addresses for HSP orders and sweeps received funds
///         into the owning ClearlineClearinghouse without needing any calldata hook from HSP's relayer.
contract ClearlineReceiverFactory {
    error OnlyClearinghouse();
    error ZeroAddress();

    event ReceiverDeployed(
        address indexed clearinghouse, uint256 indexed epochId, address indexed debtor, address token, address receiver
    );
    event ReceiverSwept(
        address indexed clearinghouse,
        uint256 indexed epochId,
        address indexed debtor,
        address token,
        address receiver,
        uint256 amount
    );

    /// @notice Deterministic salt binding a deposit receiver to a single (clearinghouse, epochId, debtor, token) tuple.
    function computeSalt(address clearinghouse, uint256 epochId, address debtor, address token)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(clearinghouse, epochId, debtor, token));
    }

    /// @notice Predicts the exact counterfactual CREATE2 `pay_to` address before deployment.
    function predictReceiver(address clearinghouse, uint256 epochId, address debtor, address token)
        public
        view
        returns (address)
    {
        bytes32 salt = computeSalt(clearinghouse, epochId, debtor, token);
        bytes32 initCodeHash =
            keccak256(abi.encodePacked(type(ClearlineReceiver).creationCode, abi.encode(clearinghouse)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initCodeHash)))));
    }

    /// @notice Permissionlessly pre-deploys a receiver if a payment rail prefers a deployed address over a zero-code address.
    function deployReceiver(address clearinghouse, uint256 epochId, address debtor, address token)
        public
        returns (address receiver)
    {
        if (clearinghouse == address(0) || debtor == address(0) || token == address(0)) revert ZeroAddress();
        receiver = predictReceiver(clearinghouse, epochId, debtor, token);
        if (receiver.code.length == 0) {
            bytes32 salt = computeSalt(clearinghouse, epochId, debtor, token);
            receiver = address(new ClearlineReceiver{salt: salt}(clearinghouse));
            emit ReceiverDeployed(clearinghouse, epochId, debtor, token, receiver);
        }
    }

    /// @notice Deploys the receiver if needed and sweeps its entire `token` balance to `msg.sender` (the clearinghouse).
    function sweep(uint256 epochId, address debtor, address token) external returns (uint256 swept) {
        address clearinghouse = msg.sender;
        address receiver = deployReceiver(clearinghouse, epochId, debtor, token);
        swept = ClearlineReceiver(receiver).sweep(token);
        emit ReceiverSwept(clearinghouse, epochId, debtor, token, receiver, swept);
    }
}

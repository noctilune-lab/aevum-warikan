// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IERC3009
/// @notice The subset of EIP-3009 ("Transfer With Authorization") that Warikan
/// relies on, plus the ERC-20 surface it needs. tUSD8 on QDay Aevum testnet
/// implements this interface (USDC-style, EIP-712 domain name "tUSD8",
/// version "2", 6 decimals).
interface IERC3009 {
    function transfer(address to, uint256 value) external returns (bool);

    function transferFrom(address from, address to, uint256 value) external returns (bool);

    function balanceOf(address account) external view returns (uint256);

    function decimals() external view returns (uint8);

    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);

    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;

    /// @notice Like transferWithAuthorization, but only the `to` address may
    /// submit it. Warikan uses this so a signed payment can only ever be
    /// pulled by the Warikan contract itself, never front-run into a plain
    /// transfer by a third party.
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;

    function cancelAuthorization(address authorizer, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external;
}

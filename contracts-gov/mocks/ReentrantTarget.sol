// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ReentrantTarget (TEST ONLY)
/// @notice Execution target that tries to re-enter the timelock while
///         a batch is executing. The test asserts the re-entry fails and
///         the outer execution still completes exactly once.
contract ReentrantTarget {
    address public timelock;
    bytes public reenterData;
    bool public reenterSucceeded;
    uint256 public callCount;

    function arm(address _timelock, bytes calldata data) external {
        timelock = _timelock;
        reenterData = data;
    }

    function poke() external {
        callCount++;
        if (timelock != address(0) && reenterData.length > 0) {
            (bool ok, ) = timelock.call(reenterData);
            reenterSucceeded = ok;
        }
    }
}

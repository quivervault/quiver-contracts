// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title MockFactory (TEST ONLY)
/// @notice Stand-in for QuiverVaultFactory's admin surface, used to
///         prove governance execution reaches admin functions and that
///         only the timelock (as admin) can call them. The integration
///         suite additionally runs against the real v6 factory.
contract MockFactory {
    address public admin;
    address public pendingAdmin;
    mapping(address => bool) public supportedAsset;
    mapping(uint8 => uint16) public profileCapBps;
    bool public depositsPaused;
    uint256 public adminCallCount;

    event AdminSet(address admin);
    event AssetSet(address token, bool supported);
    event ProfileCapSet(uint8 profile, uint16 capBps);

    modifier onlyAdmin() {
        require(msg.sender == admin, "not admin");
        _;
    }

    constructor() {
        admin = msg.sender;
    }

    function proposeAdmin(address _admin) external onlyAdmin {
        require(_admin != address(0), "zero address");
        pendingAdmin = _admin;
    }

    function acceptAdmin() external {
        require(msg.sender == pendingAdmin, "not pending admin");
        admin = pendingAdmin;
        delete pendingAdmin;
        emit AdminSet(admin);
    }

    function setAsset(address token, bool supported) external onlyAdmin {
        supportedAsset[token] = supported;
        adminCallCount++;
        emit AssetSet(token, supported);
    }

    function setProfileCap(uint8 profile, uint16 capBps) external onlyAdmin {
        require(profile < 6, "bad profile");
        require(capBps <= 10000, "cap > 100%");
        profileCapBps[profile] = capBps;
        adminCallCount++;
        emit ProfileCapSet(profile, capBps);
    }

    function setDepositsPaused(bool paused) external onlyAdmin {
        depositsPaused = paused;
        adminCallCount++;
    }

    /// Always reverts: used to prove batch atomicity in the timelock.
    function alwaysReverts() external pure {
        revert("mock revert");
    }
}

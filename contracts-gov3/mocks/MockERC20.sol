// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title MockERC20 (TEST ONLY)
/// @notice Minimal ERC-20 for governance tests. Has two adversarial
///         switches used to attack QuivVotes accounting:
///         - feeBps: burns a fee on transferFrom, so the receiver gets
///           less than the sent amount (fee-on-transfer token).
///         - reenterTarget: on transfer (the withdraw payout path),
///           tries to re-enter a configured target call.
contract MockERC20 {
    string public name = "Mock QUIV";
    string public symbol = "MQUIV";
    uint8 public decimals = 18;
    uint256 public totalSupply;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    uint256 public feeBps;
    address public reenterTarget;
    bytes public reenterData;
    bool public reenterArmed;
    bool public lastReenterOk;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function setFeeBps(uint256 _feeBps) external {
        feeBps = _feeBps;
    }

    function armReenter(address target, bytes calldata data) external {
        reenterTarget = target;
        reenterData = data;
        reenterArmed = true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount, false);
        if (reenterArmed) {
            reenterArmed = false;
            (bool ok, ) = reenterTarget.call(reenterData);
            lastReenterOk = ok;
        }
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "allowance");
        allowance[from][msg.sender] = allowed - amount;
        _move(from, to, amount, true);
        return true;
    }

    function _move(address from, address to, uint256 amount, bool applyFee) internal {
        require(balanceOf[from] >= amount, "balance");
        uint256 received = amount;
        if (applyFee && feeBps > 0) {
            uint256 fee = amount * feeBps / 10000;
            received = amount - fee;
            totalSupply -= fee;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += received;
        emit Transfer(from, to, received);
    }
}

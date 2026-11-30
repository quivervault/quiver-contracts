// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title QuivVotes
/// @notice Staking wrapper that gives $QUIV checkpointed voting power.
///         $QUIV itself is a plain ERC-20 with no vote checkpoints, so no
///         contract can read a holder's balance at a past block. This
///         wrapper is the checkpoint source: holders deposit QUIV here
///         (1 staked QUIV = 1 vote) and every balance change writes a
///         per-account checkpoint keyed by block number. The governor
///         reads weights at a proposal's snapshot block, so tokens bought
///         or flash-borrowed after that block carry zero weight for that
///         proposal, and withdrawing after a vote cannot move weight to
///         a second account for the same proposal (the recipient has no
///         checkpoint at the snapshot block).
/// @dev    Deliberately minimal: no owner, no admin, no pause, no upgrade
///         path. Nobody can freeze stakes or rewrite checkpoints. Stake
///         is non-transferable accounting; there is no receipt token.
///         Deposits credit the amount actually received (balance delta),
///         so a fee-on-transfer token could never inflate voting power
///         beyond what the contract really holds. QUIV is a plain ERC-20,
///         but the accounting does not rely on that.
interface IERC20Votes {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract QuivVotes {
    struct Checkpoint {
        uint64 fromBlock;
        uint192 votes;
    }

    IERC20Votes public immutable token;

    /// Staked balance per account (equals the latest checkpoint).
    mapping(address => uint256) public stakedBalance;
    /// Total staked across all accounts.
    uint256 public totalStaked;

    mapping(address => Checkpoint[]) internal _checkpoints;
    Checkpoint[] internal _totalCheckpoints;

    uint256 private _guard = 1;

    event Staked(address indexed account, uint256 amount);
    event Withdrawn(address indexed account, uint256 amount);

    modifier nonReentrant() {
        require(_guard == 1, "reentrant");
        _guard = 2;
        _;
        _guard = 1;
    }

    constructor(address _token) {
        require(_token != address(0), "zero token");
        token = IERC20Votes(_token);
    }

    /// Deposit QUIV and gain voting power from the next block onward.
    /// The credited amount is the balance delta actually received.
    function stake(uint256 amount) external nonReentrant returns (uint256 credited) {
        require(amount > 0, "zero amount");
        uint256 before = token.balanceOf(address(this));
        require(token.transferFrom(msg.sender, address(this), amount), "transfer failed");
        credited = token.balanceOf(address(this)) - before;
        require(credited > 0, "nothing received");
        stakedBalance[msg.sender] += credited;
        totalStaked += credited;
        _writeCheckpoint(_checkpoints[msg.sender], stakedBalance[msg.sender]);
        _writeCheckpoint(_totalCheckpoints, totalStaked);
        emit Staked(msg.sender, credited);
    }

    /// Withdraw staked QUIV. Past checkpoints are never rewritten, so a
    /// withdrawal cannot change weight already snapshotted by a proposal.
    function withdraw(uint256 amount) external nonReentrant {
        require(amount > 0, "zero amount");
        require(stakedBalance[msg.sender] >= amount, "exceeds stake");
        stakedBalance[msg.sender] -= amount;
        totalStaked -= amount;
        _writeCheckpoint(_checkpoints[msg.sender], stakedBalance[msg.sender]);
        _writeCheckpoint(_totalCheckpoints, totalStaked);
        require(token.transfer(msg.sender, amount), "transfer failed");
        emit Withdrawn(msg.sender, amount);
    }

    /// Current voting power (latest checkpoint).
    function getVotes(address account) external view returns (uint256) {
        Checkpoint[] storage cps = _checkpoints[account];
        if (cps.length == 0) return 0;
        return cps[cps.length - 1].votes;
    }

    /// Voting power at the end of a past block. Reverts for the current
    /// or a future block: a weight that is not yet final must never be
    /// read as if it were history.
    function getPastVotes(address account, uint256 blockNumber) external view returns (uint256) {
        require(blockNumber < block.number, "block not yet mined");
        return _lookup(_checkpoints[account], blockNumber);
    }

    /// Total staked supply at the end of a past block.
    function getPastTotalSupply(uint256 blockNumber) external view returns (uint256) {
        require(blockNumber < block.number, "block not yet mined");
        return _lookup(_totalCheckpoints, blockNumber);
    }

    function numCheckpoints(address account) external view returns (uint256) {
        return _checkpoints[account].length;
    }

    function checkpoints(address account, uint256 index) external view returns (uint64 fromBlock, uint192 votes) {
        Checkpoint storage cp = _checkpoints[account][index];
        return (cp.fromBlock, cp.votes);
    }

    /// Append or coalesce a checkpoint. Multiple balance changes inside
    /// one block collapse into a single checkpoint for that block, so the
    /// history stays one entry per block per account.
    function _writeCheckpoint(Checkpoint[] storage cps, uint256 newVotes) internal {
        require(newVotes <= type(uint192).max, "votes overflow");
        uint64 bn = uint64(block.number);
        uint256 len = cps.length;
        if (len > 0 && cps[len - 1].fromBlock == bn) {
            cps[len - 1].votes = uint192(newVotes);
        } else {
            cps.push(Checkpoint({fromBlock: bn, votes: uint192(newVotes)}));
        }
    }

    /// Binary search for the latest checkpoint with fromBlock <= blockNumber.
    function _lookup(Checkpoint[] storage cps, uint256 blockNumber) internal view returns (uint256) {
        uint256 len = cps.length;
        if (len == 0) return 0;
        if (cps[len - 1].fromBlock <= blockNumber) return cps[len - 1].votes;
        if (cps[0].fromBlock > blockNumber) return 0;
        uint256 low = 0;
        uint256 high = len - 1;
        while (low < high) {
            uint256 mid = (low + high + 1) / 2;
            if (cps[mid].fromBlock <= blockNumber) {
                low = mid;
            } else {
                high = mid - 1;
            }
        }
        return cps[low].votes;
    }
}

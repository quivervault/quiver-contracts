// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IQuivVotes {
    function getPastVotes(address account, uint256 blockNumber) external view returns (uint256);
    function getPastTotalSupply(uint256 blockNumber) external view returns (uint256);
}

interface IERC20Supply {
    function totalSupply() external view returns (uint256);
}

interface IQuiverTimelock {
    function schedule(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata calldatas,
        bytes32 salt,
        uint256 eta
    ) external returns (bytes32);
    function executeBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata calldatas,
        bytes32 salt
    ) external returns (bytes32);
    function cancel(bytes32 id) external;
    function hashOperation(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 salt
    ) external pure returns (bytes32);
    function isExecuted(bytes32 id) external view returns (bool);
    function minDelay() external view returns (uint256);
    function gracePeriod() external view returns (uint256);
}

/// @title QuiverGovernor (governance v2)
/// @notice Token-weighted governance for Quiver, driven by staked $QUIV
///         (see QuivVotes). Holders vote on the protocol decisions the
///         factory admin controls today: supported vault assets, risk
///         parameters (profile caps, strategy approvals, executor
///         rotation) and fee policy. Passed proposals execute through
///         the QuiverTimelock, which is designed to become the factory
///         admin. The factory keeps its own internal timelocks (strategy
///         approvals, executor rotation, profile caps): governance sits
///         in front of admin calls, it never bypasses those delays.
///
/// @dev    v2 changes (HeyResearch governance review, 2026-12-03). v1
///         read voting weight at the block before proposal creation and
///         let passed proposals wait forever, so an attacker could buy
///         a quorum of QUIV cheaply, pass proposals while nothing else
///         was staked, exit at once, and execute the parked proposals
///         after wiring. v2 closes that path in layers:
///         1. Snapshot at voting start: weights are read at
///            `block.number + votingDelayBlocks` (a future block at
///            creation), so stake must be in place when voting opens,
///            not merely when the proposal is created.
///         2. QuivVotes unstake cooldown: capital that votes cannot
///            leave for the cooldown period.
///         3. Queue deadline: a succeeded proposal that is not queued
///            within `queueDeadline` of vote end expires. Nothing can
///            be parked for later use.
///         4. Guardian: a single guardian address can veto any
///            non-executed proposal (including queued ones) and pause
///            proposal creation, voting, queueing and execution. The
///            guardian cannot create, pass or execute anything, and
///            can only be rotated by governance itself.
///         5. Floors on every setter: voting windows, quorum, queue
///            deadline and threshold all have hard bounds, so a
///            captured governance cannot zero the delays.
///         6. The proposer may cancel only before voting ends; after a
///            proposal succeeds, only the guardian can stop it.
///         7. Proposal state reflects direct timelock execution, so
///            the governor never shows an executed proposal as
///            expired.
///
///         Note on blocks: on Robinhood Chain `block.number` is the
///         Ethereum L1 block number (~12 seconds per block), so
///         `votingDelayBlocks` of 7200 is roughly one day. It is kept
///         as its own parameter, separate from the seconds-based
///         `votingDelay`; the two should be tuned together.
///
///         Quorum is computed once at creation from the $QUIV token
///         total supply (not the staked supply) and stored on the
///         proposal. All parameters are changeable only by governance
///         itself (calls arriving from the timelock); no EOA, including
///         the deployer, can tune them. The guardian is the single
///         exception and holds only veto/pause powers.
contract QuiverGovernor {
    enum ProposalState {
        Pending,   // created, voting not yet open
        Active,    // voting open
        Canceled,  // cancelled by proposer (pre-vote-end) or guardian veto
        Defeated,  // voting closed, quorum missed or against >= for
        Succeeded, // voting closed, passed, not yet queued
        Queued,    // scheduled in the timelock
        Executed,  // executed through the timelock
        Expired    // queue deadline or grace window passed
    }

    struct Proposal {
        address proposer;
        uint256 snapshotBlock;
        uint256 voteStart;
        uint256 voteEnd;
        uint256 quorumVotes;
        uint256 forVotes;
        uint256 againstVotes;
        uint256 abstainVotes;
        uint256 eta;
        bool executed;
        bool canceled;
        address[] targets;
        uint256[] values;
        bytes[] calldatas;
    }

    uint8 public constant VOTE_AGAINST = 0;
    uint8 public constant VOTE_FOR = 1;
    uint8 public constant VOTE_ABSTAIN = 2;

    /// Hard bounds for governance-settable parameters.
    uint256 public constant VOTING_DELAY_FLOOR = 1 days;
    uint256 public constant VOTING_DELAY_CEIL = 30 days;
    uint256 public constant VOTING_PERIOD_FLOOR = 1 days;
    uint256 public constant VOTING_PERIOD_CEIL = 30 days;
    uint256 public constant QUEUE_DEADLINE_FLOOR = 1 days;
    uint256 public constant QUEUE_DEADLINE_CEIL = 30 days;
    uint256 public constant QUORUM_BPS_FLOOR = 100; // 1% of total supply
    uint256 public constant SNAPSHOT_BLOCKS_FLOOR = 3600; // ~12h at 12s blocks

    IQuivVotes public immutable votes;
    IERC20Supply public immutable quiv;
    IQuiverTimelock public immutable timelock;

    /// Minimum snapshot voting power (in QUIV wei) needed to propose.
    uint256 public proposalThreshold;
    /// Quorum as basis points of $QUIV total supply at proposal creation.
    uint256 public quorumBps;
    /// Seconds between proposal creation and voting opening.
    uint256 public votingDelay;
    /// Blocks between proposal creation and the weight snapshot.
    /// Kept in step with votingDelay (~12s per block on Robinhood).
    uint256 public votingDelayBlocks;
    /// Seconds voting stays open.
    uint256 public votingPeriod;
    /// Seconds after vote end within which a succeeded proposal must
    /// be queued, or it expires.
    uint256 public queueDeadline;

    /// Emergency backstop: veto + pause only. Rotated by governance.
    address public guardian;
    bool public paused;

    mapping(uint256 => Proposal) internal _proposals;
    mapping(uint256 => mapping(address => bool)) public hasVoted;

    event ProposalCreated(
        uint256 indexed proposalId,
        address indexed proposer,
        address[] targets,
        uint256[] values,
        bytes[] calldatas,
        uint256 snapshotBlock,
        uint256 voteStart,
        uint256 voteEnd,
        string description
    );
    event VoteCast(address indexed voter, uint256 indexed proposalId, uint8 support, uint256 weight);
    event ProposalQueued(uint256 indexed proposalId, uint256 eta);
    event ProposalExecuted(uint256 indexed proposalId);
    event ProposalCanceled(uint256 indexed proposalId);
    event ProposalVetoed(uint256 indexed proposalId);
    event Paused(address indexed guardian);
    event Unpaused(address indexed guardian);
    event GuardianChanged(address oldGuardian, address newGuardian);
    event ProposalThresholdChanged(uint256 oldThreshold, uint256 newThreshold);
    event QuorumBpsChanged(uint256 oldBps, uint256 newBps);
    event VotingDelayChanged(uint256 oldDelay, uint256 newDelay);
    event VotingDelayBlocksChanged(uint256 oldBlocks, uint256 newBlocks);
    event VotingPeriodChanged(uint256 oldPeriod, uint256 newPeriod);
    event QueueDeadlineChanged(uint256 oldDeadline, uint256 newDeadline);

    modifier onlyGovernance() {
        require(msg.sender == address(timelock), "not governance");
        _;
    }

    modifier onlyGuardian() {
        require(msg.sender == guardian, "not guardian");
        _;
    }

    modifier whenNotPaused() {
        require(!paused, "paused");
        _;
    }

    constructor(
        address _votes,
        address _quiv,
        address _timelock,
        address _guardian,
        uint256 _proposalThreshold,
        uint256 _quorumBps,
        uint256 _votingDelay,
        uint256 _votingDelayBlocks,
        uint256 _votingPeriod,
        uint256 _queueDeadline
    ) {
        require(_votes != address(0) && _quiv != address(0) && _timelock != address(0), "zero address");
        require(_guardian != address(0), "zero guardian");
        require(_proposalThreshold > 0, "zero threshold");
        require(_quorumBps >= QUORUM_BPS_FLOOR && _quorumBps <= 10000, "quorum out of bounds");
        require(_votingDelay >= VOTING_DELAY_FLOOR && _votingDelay <= VOTING_DELAY_CEIL, "voting delay out of bounds");
        require(_votingDelayBlocks >= 1, "zero snapshot blocks");
        require(_votingPeriod >= VOTING_PERIOD_FLOOR && _votingPeriod <= VOTING_PERIOD_CEIL, "voting period out of bounds");
        require(_queueDeadline >= QUEUE_DEADLINE_FLOOR && _queueDeadline <= QUEUE_DEADLINE_CEIL, "queue deadline out of bounds");
        votes = IQuivVotes(_votes);
        quiv = IERC20Supply(_quiv);
        timelock = IQuiverTimelock(_timelock);
        guardian = _guardian;
        proposalThreshold = _proposalThreshold;
        quorumBps = _quorumBps;
        votingDelay = _votingDelay;
        votingDelayBlocks = _votingDelayBlocks;
        votingPeriod = _votingPeriod;
        queueDeadline = _queueDeadline;
    }

    /// Proposal id from content + description hash (OpenZeppelin style).
    function hashProposal(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) public pure returns (uint256) {
        return uint256(keccak256(abi.encode(targets, values, calldatas, descriptionHash)));
    }

    /// Create a proposal. The weight snapshot is a future block
    /// (block.number + votingDelayBlocks, roughly when voting opens),
    /// so stake must be in place at voting start. The proposer's
    /// threshold power is read at the previous block, so flash-staked
    /// QUIV in the same block cannot open a proposal.
    function propose(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata calldatas,
        string calldata description
    ) external whenNotPaused returns (uint256 proposalId) {
        require(targets.length > 0, "empty proposal");
        require(targets.length == values.length && targets.length == calldatas.length, "length mismatch");
        require(block.number > 1, "chain too young");
        uint256 proposerVotes = votes.getPastVotes(msg.sender, block.number - 1);
        require(proposerVotes >= proposalThreshold, "below proposal threshold");

        proposalId = hashProposal(targets, values, calldatas, keccak256(bytes(description)));
        Proposal storage p = _proposals[proposalId];
        require(p.voteStart == 0, "proposal exists");

        p.proposer = msg.sender;
        p.snapshotBlock = block.number + votingDelayBlocks;
        p.voteStart = block.timestamp + votingDelay;
        p.voteEnd = p.voteStart + votingPeriod;
        // Quorum is fixed at creation from the token total supply. It is
        // stored, never recomputed, so later supply or staking changes
        // cannot move the bar for an open proposal.
        p.quorumVotes = quiv.totalSupply() * quorumBps / 10000;
        require(p.quorumVotes > 0, "zero quorum");
        p.targets = targets;
        p.values = values;
        p.calldatas = calldatas;

        emit ProposalCreated(
            proposalId,
            msg.sender,
            targets,
            values,
            calldatas,
            p.snapshotBlock,
            p.voteStart,
            p.voteEnd,
            description
        );
    }

    /// Cast a vote: 0 = Against, 1 = For, 2 = Abstain. Weight is the
    /// voter's staked balance at the proposal snapshot block (voting
    /// start). One vote per account per proposal; weight cannot be
    /// split or moved.
    function castVote(uint256 proposalId, uint8 support) external whenNotPaused returns (uint256 weight) {
        require(support <= VOTE_ABSTAIN, "bad support");
        require(state(proposalId) == ProposalState.Active, "not active");
        require(!hasVoted[proposalId][msg.sender], "already voted");
        Proposal storage p = _proposals[proposalId];
        weight = votes.getPastVotes(msg.sender, p.snapshotBlock);
        require(weight > 0, "no voting power");
        hasVoted[proposalId][msg.sender] = true;
        if (support == VOTE_FOR) {
            p.forVotes += weight;
        } else if (support == VOTE_AGAINST) {
            p.againstVotes += weight;
        } else {
            p.abstainVotes += weight;
        }
        emit VoteCast(msg.sender, proposalId, support, weight);
    }

    /// Queue a succeeded proposal in the timelock. Callable by anyone:
    /// queueing cannot change the outcome, only start the delay clock.
    /// Must happen within the queue deadline (enforced via state()).
    function queue(uint256 proposalId) external whenNotPaused returns (uint256 eta) {
        require(state(proposalId) == ProposalState.Succeeded, "not succeeded");
        Proposal storage p = _proposals[proposalId];
        eta = block.timestamp + timelock.minDelay();
        timelock.schedule(p.targets, p.values, p.calldatas, _salt(proposalId), eta);
        p.eta = eta;
        emit ProposalQueued(proposalId, eta);
    }

    /// Execute a queued proposal through the timelock. The timelock
    /// enforces the eta and grace window; this contract only forwards.
    function execute(uint256 proposalId) external whenNotPaused {
        require(state(proposalId) == ProposalState.Queued, "not queued");
        Proposal storage p = _proposals[proposalId];
        p.executed = true;
        timelock.executeBatch(p.targets, p.values, p.calldatas, _salt(proposalId));
        emit ProposalExecuted(proposalId);
    }

    /// Cancel a proposal. Proposer only, and only before voting ends:
    /// once a proposal has succeeded, the proposer cannot pull it
    /// back; only the guardian can stop it (veto).
    function cancel(uint256 proposalId) external {
        Proposal storage p = _proposals[proposalId];
        require(p.voteStart != 0, "unknown proposal");
        require(msg.sender == p.proposer, "not proposer");
        ProposalState s = state(proposalId);
        require(s == ProposalState.Pending || s == ProposalState.Active, "voting already ended");
        p.canceled = true;
        emit ProposalCanceled(proposalId);
    }

    /// Guardian veto: stop any non-executed proposal, including a
    /// queued one (its timelock operation is cancelled too). Works
    /// while paused; veto is a safety action, never a creation one.
    function veto(uint256 proposalId) external onlyGuardian {
        Proposal storage p = _proposals[proposalId];
        require(p.voteStart != 0, "unknown proposal");
        require(!p.executed, "already executed");
        require(!p.canceled, "already canceled");
        require(state(proposalId) != ProposalState.Executed, "already executed");
        p.canceled = true;
        if (p.eta != 0) {
            bytes32 opId = timelock.hashOperation(p.targets, p.values, p.calldatas, _salt(proposalId));
            if (!timelock.isExecuted(opId)) {
                timelock.cancel(opId);
            }
        }
        emit ProposalVetoed(proposalId);
        emit ProposalCanceled(proposalId);
    }

    /// Guardian pause: blocks propose, castVote, queue and execute.
    /// Cancel and veto stay available. Withdrawals from QuivVotes are
    /// never affected (that contract has no pause at all).
    function pause() external onlyGuardian {
        require(!paused, "already paused");
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyGuardian {
        require(paused, "not paused");
        paused = false;
        emit Unpaused(msg.sender);
    }

    function state(uint256 proposalId) public view returns (ProposalState) {
        Proposal storage p = _proposals[proposalId];
        require(p.voteStart != 0, "unknown proposal");
        if (p.canceled) return ProposalState.Canceled;
        if (p.executed) return ProposalState.Executed;
        if (block.timestamp < p.voteStart) return ProposalState.Pending;
        if (block.timestamp <= p.voteEnd) return ProposalState.Active;
        if (!_quorumReached(p) || p.forVotes <= p.againstVotes) return ProposalState.Defeated;
        if (p.eta == 0) {
            // Succeeded but never queued: expires at the queue deadline.
            if (block.timestamp > p.voteEnd + queueDeadline) return ProposalState.Expired;
            return ProposalState.Succeeded;
        }
        // Executed directly on the timelock (anyone may execute there):
        // reflect it here instead of reporting Expired.
        bytes32 opId = timelock.hashOperation(p.targets, p.values, p.calldatas, _salt(proposalId));
        if (timelock.isExecuted(opId)) return ProposalState.Executed;
        if (block.timestamp > p.eta + timelock.gracePeriod()) return ProposalState.Expired;
        return ProposalState.Queued;
    }

    /// Quorum counts For + Abstain (standard governor semantics): an
    /// abstention signals participation without supporting execution.
    function _quorumReached(Proposal storage p) internal view returns (bool) {
        return p.forVotes + p.abstainVotes >= p.quorumVotes;
    }

    /// Timelock salt: the proposal id itself, so every proposal maps to
    /// a unique timelock operation even for identical call batches.
    function _salt(uint256 proposalId) internal pure returns (bytes32) {
        return bytes32(proposalId);
    }

    // --- Views for clients and tests ---

    function getProposal(uint256 proposalId)
        external
        view
        returns (
            address proposer,
            uint256 snapshotBlock,
            uint256 voteStart,
            uint256 voteEnd,
            uint256 quorumVotes,
            uint256 forVotes,
            uint256 againstVotes,
            uint256 abstainVotes,
            uint256 eta,
            bool executed,
            bool canceled
        )
    {
        Proposal storage p = _proposals[proposalId];
        return (
            p.proposer,
            p.snapshotBlock,
            p.voteStart,
            p.voteEnd,
            p.quorumVotes,
            p.forVotes,
            p.againstVotes,
            p.abstainVotes,
            p.eta,
            p.executed,
            p.canceled
        );
    }

    function getProposalActions(uint256 proposalId)
        external
        view
        returns (address[] memory targets, uint256[] memory values, bytes[] memory calldatas)
    {
        Proposal storage p = _proposals[proposalId];
        return (p.targets, p.values, p.calldatas);
    }

    // --- Parameter changes: governance only (calls from the timelock),
    //     all bounded by the hard floors/ceilings above ---

    function setProposalThreshold(uint256 newThreshold) external onlyGovernance {
        require(newThreshold > 0, "zero threshold");
        require(newThreshold <= quiv.totalSupply() / 20, "threshold too high");
        emit ProposalThresholdChanged(proposalThreshold, newThreshold);
        proposalThreshold = newThreshold;
    }

    function setQuorumBps(uint256 newBps) external onlyGovernance {
        require(newBps >= QUORUM_BPS_FLOOR && newBps <= 10000, "quorum out of bounds");
        emit QuorumBpsChanged(quorumBps, newBps);
        quorumBps = newBps;
    }

    function setVotingDelay(uint256 newDelay) external onlyGovernance {
        require(newDelay >= VOTING_DELAY_FLOOR && newDelay <= VOTING_DELAY_CEIL, "voting delay out of bounds");
        emit VotingDelayChanged(votingDelay, newDelay);
        votingDelay = newDelay;
    }

    function setVotingDelayBlocks(uint256 newBlocks) external onlyGovernance {
        require(newBlocks >= SNAPSHOT_BLOCKS_FLOOR, "snapshot blocks too low");
        emit VotingDelayBlocksChanged(votingDelayBlocks, newBlocks);
        votingDelayBlocks = newBlocks;
    }

    function setVotingPeriod(uint256 newPeriod) external onlyGovernance {
        require(newPeriod >= VOTING_PERIOD_FLOOR && newPeriod <= VOTING_PERIOD_CEIL, "voting period out of bounds");
        emit VotingPeriodChanged(votingPeriod, newPeriod);
        votingPeriod = newPeriod;
    }

    function setQueueDeadline(uint256 newDeadline) external onlyGovernance {
        require(newDeadline >= QUEUE_DEADLINE_FLOOR && newDeadline <= QUEUE_DEADLINE_CEIL, "queue deadline out of bounds");
        emit QueueDeadlineChanged(queueDeadline, newDeadline);
        queueDeadline = newDeadline;
    }

    /// Rotate the guardian. Governance only: the guardian cannot
    /// replace itself, and no EOA can install a new one.
    function setGuardian(address newGuardian) external onlyGovernance {
        require(newGuardian != address(0), "zero guardian");
        emit GuardianChanged(guardian, newGuardian);
        guardian = newGuardian;
    }
}

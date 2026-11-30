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
    function minDelay() external view returns (uint256);
    function gracePeriod() external view returns (uint256);
}

/// @title QuiverGovernor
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
/// @dev    Snapshot safety: a proposal's snapshot block is the block
///         BEFORE creation (block.number - 1). Stakes made in the same
///         block as the proposal, or any block after it, have zero
///         weight for that proposal. Flash loans cannot help an
///         attacker: borrowed QUIV staked today writes a checkpoint at
///         today's block, which is after every existing snapshot, and
///         the proposal threshold is also read at the snapshot block,
///         so borrowed stake cannot even open a proposal. Quorum is
///         computed once at creation from the $QUIV token total supply
///         (not the staked supply) and stored on the proposal, so
///         staking games cannot shrink the quorum bar after the fact.
///         All parameters are changeable only by governance itself
///         (calls arriving from the timelock); no EOA, including the
///         deployer, can tune them.
contract QuiverGovernor {
    enum ProposalState {
        Pending,   // created, voting not yet open
        Active,    // voting open
        Canceled,  // cancelled by proposer
        Defeated,  // voting closed, quorum missed or against >= for
        Succeeded, // voting closed, passed, not yet queued
        Queued,    // scheduled in the timelock
        Executed,  // executed through the timelock
        Expired    // queued but the grace window passed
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

    IQuivVotes public immutable votes;
    IERC20Supply public immutable quiv;
    IQuiverTimelock public immutable timelock;

    /// Minimum snapshot voting power (in QUIV wei) needed to propose.
    uint256 public proposalThreshold;
    /// Quorum as basis points of $QUIV total supply at proposal creation.
    uint256 public quorumBps;
    /// Seconds between proposal creation and voting opening.
    uint256 public votingDelay;
    /// Seconds voting stays open.
    uint256 public votingPeriod;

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
    event ProposalThresholdChanged(uint256 oldThreshold, uint256 newThreshold);
    event QuorumBpsChanged(uint256 oldBps, uint256 newBps);
    event VotingDelayChanged(uint256 oldDelay, uint256 newDelay);
    event VotingPeriodChanged(uint256 oldPeriod, uint256 newPeriod);

    modifier onlyGovernance() {
        require(msg.sender == address(timelock), "not governance");
        _;
    }

    constructor(
        address _votes,
        address _quiv,
        address _timelock,
        uint256 _proposalThreshold,
        uint256 _quorumBps,
        uint256 _votingDelay,
        uint256 _votingPeriod
    ) {
        require(_votes != address(0) && _quiv != address(0) && _timelock != address(0), "zero address");
        require(_quorumBps > 0 && _quorumBps <= 10000, "bad quorum");
        require(_votingPeriod > 0, "zero voting period");
        votes = IQuivVotes(_votes);
        quiv = IERC20Supply(_quiv);
        timelock = IQuiverTimelock(_timelock);
        proposalThreshold = _proposalThreshold;
        quorumBps = _quorumBps;
        votingDelay = _votingDelay;
        votingPeriod = _votingPeriod;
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

    /// Create a proposal. The snapshot block is block.number - 1, so the
    /// proposer's threshold power and every future vote weight are read
    /// from history that same-block transactions cannot rewrite.
    function propose(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata calldatas,
        string calldata description
    ) external returns (uint256 proposalId) {
        require(targets.length > 0, "empty proposal");
        require(targets.length == values.length && targets.length == calldatas.length, "length mismatch");
        require(block.number > 1, "chain too young");
        uint256 snapshotBlock = block.number - 1;
        uint256 proposerVotes = votes.getPastVotes(msg.sender, snapshotBlock);
        require(proposerVotes >= proposalThreshold, "below proposal threshold");

        proposalId = hashProposal(targets, values, calldatas, keccak256(bytes(description)));
        Proposal storage p = _proposals[proposalId];
        require(p.voteStart == 0, "proposal exists");

        p.proposer = msg.sender;
        p.snapshotBlock = snapshotBlock;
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
            snapshotBlock,
            p.voteStart,
            p.voteEnd,
            description
        );
    }

    /// Cast a vote: 0 = Against, 1 = For, 2 = Abstain. Weight is the
    /// voter's staked balance at the proposal snapshot block. One vote
    /// per account per proposal; weight cannot be split or moved.
    function castVote(uint256 proposalId, uint8 support) external returns (uint256 weight) {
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
    function queue(uint256 proposalId) external returns (uint256 eta) {
        require(state(proposalId) == ProposalState.Succeeded, "not succeeded");
        Proposal storage p = _proposals[proposalId];
        eta = block.timestamp + timelock.minDelay();
        timelock.schedule(p.targets, p.values, p.calldatas, _salt(proposalId), eta);
        p.eta = eta;
        emit ProposalQueued(proposalId, eta);
    }

    /// Execute a queued proposal through the timelock. The timelock
    /// enforces the eta and grace window; this contract only forwards.
    function execute(uint256 proposalId) external {
        require(state(proposalId) == ProposalState.Queued, "not queued");
        Proposal storage p = _proposals[proposalId];
        p.executed = true;
        timelock.executeBatch(p.targets, p.values, p.calldatas, _salt(proposalId));
        emit ProposalExecuted(proposalId);
    }

    /// Cancel a proposal. Proposer only, and never after execution. A
    /// queued operation is removed from the timelock as well.
    function cancel(uint256 proposalId) external {
        Proposal storage p = _proposals[proposalId];
        require(p.voteStart != 0, "unknown proposal");
        require(msg.sender == p.proposer, "not proposer");
        require(!p.executed, "already executed");
        require(!p.canceled, "already canceled");
        p.canceled = true;
        if (p.eta != 0) {
            bytes32 opId = timelock.hashOperation(p.targets, p.values, p.calldatas, _salt(proposalId));
            timelock.cancel(opId);
        }
        emit ProposalCanceled(proposalId);
    }

    function state(uint256 proposalId) public view returns (ProposalState) {
        Proposal storage p = _proposals[proposalId];
        require(p.voteStart != 0, "unknown proposal");
        if (p.canceled) return ProposalState.Canceled;
        if (p.executed) return ProposalState.Executed;
        if (block.timestamp < p.voteStart) return ProposalState.Pending;
        if (block.timestamp <= p.voteEnd) return ProposalState.Active;
        if (!_quorumReached(p) || p.forVotes <= p.againstVotes) return ProposalState.Defeated;
        if (p.eta == 0) return ProposalState.Succeeded;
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

    // --- Parameter changes: governance only (calls from the timelock) ---

    function setProposalThreshold(uint256 newThreshold) external onlyGovernance {
        emit ProposalThresholdChanged(proposalThreshold, newThreshold);
        proposalThreshold = newThreshold;
    }

    function setQuorumBps(uint256 newBps) external onlyGovernance {
        require(newBps > 0 && newBps <= 10000, "bad quorum");
        emit QuorumBpsChanged(quorumBps, newBps);
        quorumBps = newBps;
    }

    function setVotingDelay(uint256 newDelay) external onlyGovernance {
        emit VotingDelayChanged(votingDelay, newDelay);
        votingDelay = newDelay;
    }

    function setVotingPeriod(uint256 newPeriod) external onlyGovernance {
        require(newPeriod > 0, "zero voting period");
        emit VotingPeriodChanged(votingPeriod, newPeriod);
        votingPeriod = newPeriod;
    }
}

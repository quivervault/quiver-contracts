// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title QuiverTimelock (governance v4)
/// @notice Minimal timelock that sits between the QuiverGovernor and
///         the contracts governance controls (the QuiverVaultFactory
///         admin role). Only the governor may schedule or cancel
///         operations. Anyone may execute a scheduled operation once
///         its eta has passed: the operation content is fixed at
///         schedule time, so the executor cannot change what runs,
///         only when inside the allowed window it runs. The governor
///         reads this contract's executed flag, so a direct execution
///         here is reflected in the governor's proposal state.
///
///         v2 change (HeyResearch governance review, 2026-12-03): the
///         delay and grace setters had no bounds, so a captured
///         governance could set the delay to 0 and execute instantly.
///         Both values now have hard floors and ceilings enforced in
///         the constructor and in the setters: the delay can never go
///         below MIN_DELAY_FLOOR, whatever governance votes for.
///
/// @dev    v3 change (HeyResearch v2 read, 2026-12-03): the governor's
///         pause did not reach this contract, so anyone could still
///         executeBatch a queued proposal during a pause. executeBatch
///         now checks the proposer's (governor's) effective pause
///         state and refuses while paused. If the proposer does not
///         implement isPaused() (for example after a governance
///         rotation of the proposer), execution is not pause-gated.
///
///         Bootstrap is one-time: the deployer calls bootstrap(governor)
///         exactly once, which sets the proposer and makes the timelock
///         its own admin. After that the deployer has no power here at
///         all: delay and proposer changes are only possible through a
///         governance proposal that targets this contract (the call then
///         comes from the timelock itself). Operations are marked
///         executed before any external call and execution is
///         non-reentrant, so a target cannot re-enter to run an
///         operation twice or schedule new work mid-execution.
interface IPausable {
    function isPaused() external view returns (bool);
}

contract QuiverTimelock {
    /// Hard bounds. Governance can tune inside them, never outside.
    uint256 public constant MIN_DELAY_FLOOR = 2 days;
    uint256 public constant MIN_DELAY_CEIL = 30 days;
    uint256 public constant GRACE_FLOOR = 1 days;
    uint256 public constant GRACE_CEIL = 60 days;

    /// Minimum seconds between scheduling and execution.
    uint256 public minDelay;
    /// Seconds after eta during which execution is still allowed.
    uint256 public gracePeriod;

    /// The only address allowed to schedule and cancel (the governor).
    address public proposer;
    /// Admin: the deployer until bootstrap, then this contract itself.
    address public admin;
    bool public bootstrapped;

    /// Operation id => eta (0 = unknown or cancelled, 1 = executed).
    mapping(bytes32 => uint256) public operations;

    uint256 private _guard = 1;

    uint256 internal constant DONE = 1;

    event Scheduled(bytes32 indexed id, uint256 eta);
    event Executed(bytes32 indexed id);
    event Cancelled(bytes32 indexed id);
    event MinDelayChanged(uint256 oldDelay, uint256 newDelay);
    event GracePeriodChanged(uint256 oldGrace, uint256 newGrace);
    event ProposerChanged(address oldProposer, address newProposer);
    event Bootstrapped(address governor);

    modifier nonReentrant() {
        require(_guard == 1, "reentrant");
        _guard = 2;
        _;
        _guard = 1;
    }

    modifier onlyProposer() {
        require(msg.sender == proposer, "not proposer");
        _;
    }

    modifier onlySelf() {
        require(msg.sender == address(this), "not self");
        _;
    }

    constructor(uint256 _minDelay, uint256 _gracePeriod) {
        require(_minDelay >= MIN_DELAY_FLOOR && _minDelay <= MIN_DELAY_CEIL, "delay out of bounds");
        require(_gracePeriod >= GRACE_FLOOR && _gracePeriod <= GRACE_CEIL, "grace out of bounds");
        minDelay = _minDelay;
        gracePeriod = _gracePeriod;
        admin = msg.sender;
    }

    /// One-time wiring: set the governor as proposer and hand admin to
    /// this contract itself. Callable once, only by the deployer, and
    /// only before bootstrap. After this call the deployer is powerless.
    function bootstrap(address governor) external {
        require(!bootstrapped, "already bootstrapped");
        require(msg.sender == admin, "not admin");
        require(governor != address(0), "zero governor");
        bootstrapped = true;
        proposer = governor;
        admin = address(this);
        emit Bootstrapped(governor);
        emit ProposerChanged(address(0), governor);
    }

    /// Operation id for a batch. The salt (the governor passes the
    /// proposal id) keeps identical call batches with different
    /// intents distinct.
    function hashOperation(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 salt
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(targets, values, calldatas, salt));
    }

    function isScheduled(bytes32 id) public view returns (bool) {
        return operations[id] > DONE;
    }

    function isExecuted(bytes32 id) public view returns (bool) {
        return operations[id] == DONE;
    }

    function getEta(bytes32 id) public view returns (uint256) {
        uint256 eta = operations[id];
        return eta > DONE ? eta : 0;
    }

    /// Schedule a batch for execution at eta. Governor only.
    function schedule(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata calldatas,
        bytes32 salt,
        uint256 eta
    ) external onlyProposer returns (bytes32 id) {
        require(targets.length > 0, "empty batch");
        require(targets.length == values.length && targets.length == calldatas.length, "length mismatch");
        require(eta >= block.timestamp + minDelay, "eta too soon");
        id = hashOperation(targets, values, calldatas, salt);
        require(operations[id] == 0, "already scheduled");
        operations[id] = eta;
        emit Scheduled(id, eta);
    }

    /// Cancel a scheduled, not yet executed operation. Governor only.
    function cancel(bytes32 id) external onlyProposer {
        require(isScheduled(id), "not scheduled");
        delete operations[id];
        emit Cancelled(id);
    }

    /// Execute a scheduled batch inside [eta, eta + gracePeriod].
    /// The operation is marked executed before any call, and the whole
    /// batch is atomic: one failing call reverts everything.
    function executeBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata calldatas,
        bytes32 salt
    ) external nonReentrant returns (bytes32 id) {
        // Pause check: while the governor is effectively paused, no
        // queued operation may execute through the open execute path.
        try IPausable(proposer).isPaused() returns (bool p_) {
            require(!p_, "governor paused");
        } catch {}
        id = hashOperation(targets, values, calldatas, salt);
        uint256 eta = operations[id];
        require(eta > DONE, "not scheduled");
        require(block.timestamp >= eta, "timelock not elapsed");
        require(block.timestamp <= eta + gracePeriod, "operation expired");
        operations[id] = DONE;
        for (uint256 i = 0; i < targets.length; i++) {
            (bool ok, ) = targets[i].call{value: values[i]}(calldatas[i]);
            require(ok, "call failed");
        }
        emit Executed(id);
    }

    /// Change the minimum delay. Only via governance (self-call), and
    /// never outside the hard bounds.
    function updateDelay(uint256 newDelay) external onlySelf {
        require(newDelay >= MIN_DELAY_FLOOR && newDelay <= MIN_DELAY_CEIL, "delay out of bounds");
        emit MinDelayChanged(minDelay, newDelay);
        minDelay = newDelay;
    }

    /// Change the grace period. Only via governance (self-call), and
    /// never outside the hard bounds.
    function updateGracePeriod(uint256 newGrace) external onlySelf {
        require(newGrace >= GRACE_FLOOR && newGrace <= GRACE_CEIL, "grace out of bounds");
        emit GracePeriodChanged(gracePeriod, newGrace);
        gracePeriod = newGrace;
    }

    /// Change the proposer (governor). Only via governance (self-call).
    function setProposer(address newProposer) external onlySelf {
        require(newProposer != address(0), "zero proposer");
        // A proposer without code can never schedule or execute, so
        // pointing the timelock at an EOA would stop it for good.
        require(newProposer.code.length > 0, "proposer not a contract");
        emit ProposerChanged(proposer, newProposer);
        proposer = newProposer;
    }

    /// Governance proposals with value need the timelock pre-funded.
    /// Factory admin calls carry no value; this exists for completeness.
    receive() external payable {}
}

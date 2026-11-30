# Quiver Governance Design ($QUIV)

Status: deployed on Robinhood Chain (QuivVotes
0x319A60114e0c722e4917f41AFBBfd2209bE1fFb3, QuiverTimelock
0xFFC65Add27C4cE6fF2e6a9543e9a5285042C86fb, QuiverGovernor
0xf01B04278a392c8A5C1Fe048457DbF80f28e4dBB), bootstrapped. NOT wired
to the live v6 factory: the factory admin remains the control wallet
until the wiring steps below complete (see Wiring).

Scope note: governance is for $QUIV only. Nothing in this package
touches $PICKLE or the Pickle contracts.

Review note: this package was built to the standard of HeyResearch's
Quiver reviews (exact accounting, fail-closed guards, privilege-path
tests). HeyResearch has NOT reviewed this code and is not involved in
it. The attack-to-test mapping at the end exists so the package can be
handed to a reviewer later if the maintainer chooses.

## What governance controls

Per the project decision (2026-11-29), $QUIV holders vote on the decisions
the factory admin controls today:

1. Vault assets: which tokens vaults may hold
   (factory `setAsset`).
2. Risk parameters: strategy approvals and revocations, executor
   rotation, per-profile deployment caps
   (factory `proposeStrategy` / `executeStrategyApproval` /
   `cancelStrategyProposal` / `revokeStrategy`, `proposeExecutor` /
   `executeExecutor` / `cancelExecutorProposal`, `proposeProfileCap` /
   `executeProfileCap`).
3. Fee policy: any future fee-related admin surface the factory gains
   is reachable the same way, as ordinary proposal calls.
4. Operational admin calls: deposit pauses per vault
   (`setVaultDepositsPaused`), executor sync (`syncVaultExecutor`),
   and admin rotation itself (`proposeAdmin` / `cancelAdminProposal`).

Governance also controls its own parameters (threshold, quorum,
voting windows, timelock delay and grace) through proposals that
target the governor or timelock contracts. No EOA can change them.

## How it works

Three contracts, no external dependencies (nothing is vendored in this
repo, so the governor is a compact custom implementation in the
OpenZeppelin Governor shape):

- `QuivVotes` is a staking wrapper. $QUIV is a plain ERC-20 with no
  vote checkpoints, so balances at past blocks cannot be read from the
  token. Holders stake QUIV here (1 staked QUIV = 1 vote) and every
  balance change writes a per-account checkpoint keyed by block
  number. Deposits credit the amount actually received (balance
  delta), so voting power can never exceed what the contract holds.
  The wrapper has no owner, no pause, and no upgrade path.
- `QuiverGovernor` runs proposals. A proposal's snapshot block is the
  block BEFORE creation (`block.number - 1`): stake placed in the
  same block as the proposal, or any block after it, has zero weight
  for that proposal. The proposal threshold is also read at the
  snapshot block, so flash-borrowed stake cannot even open a
  proposal. Votes are For / Against / Abstain, weighted by snapshot
  stake, one vote per account per proposal. A proposal passes when
  For strictly exceeds Against AND For + Abstain reaches quorum.
  Quorum is computed once at creation from the $QUIV token total
  supply and stored on the proposal, so later staking or supply
  changes cannot move the bar for an open proposal.
- `QuiverTimelock` executes passed proposals. Only the governor can
  schedule or cancel; anyone can execute a matured operation (its
  content is fixed at schedule time). Operations are marked executed
  before any external call, execution is non-reentrant, and batches
  are atomic. After a one-time `bootstrap(governor)` by the deployer,
  the timelock is its own admin and the deployer has no power left:
  delay, grace, and proposer changes are only possible through
  governance proposals targeting the timelock itself.

Lifecycle: propose, wait out the voting delay, vote, queue into the
timelock, wait out the timelock delay, execute inside the grace
window. The proposer can cancel any time before execution (a queued
operation is removed from the timelock too). There is no guardian.

## Parameters: defaults chosen, decisions the maintainer still owns

Every value below is a constructor argument or a governance-settable
parameter. The defaults are starting points only; the maintainer owns each
decision before deployment.

| Parameter | Default in this build | What it means | Decision the maintainer owns |
| --- | --- | --- | --- |
| Proposal threshold | 1,000,000 QUIV (0.1% of supply) | Snapshot stake needed to open a proposal | Higher means less spam, fewer proposers. Lower means more open, more noise. |
| Quorum | 400 bps of $QUIV total supply (40,000,000 QUIV) | For + Abstain needed to pass | Denominator is total token supply, NOT staked supply (see below). If staked QUIV ever sits below quorum, nothing can pass until more is staked. |
| Voting delay | 1 day | Time between creation and voting opening | Longer gives holders time to stake before the snapshot... note the snapshot is at creation, so delay is for reading, not for staking into this proposal. |
| Voting period | 3 days | How long voting stays open | Longer is more inclusive, slower to react. |
| Timelock delay | 2 days | Wait between queue and execute | Matches the factory's own 2-day timelocks. Shorter reacts faster, gives users less exit time. |
| Grace period | 14 days | Window after eta where execution is allowed | After it, the proposal expires and must be re-proposed. |

Two structural choices the maintainer should review explicitly:

1. **Quorum denominator is total $QUIV supply, not staked supply.**
   This is the safer choice against tiny-turnout capture: a handful
   of stakers cannot pass proposals with a trivial absolute vote.
   The cost is liveness: governance only works once at least a
   quorum's worth of QUIV is staked and voting. If the maintainer prefers
   quorum as a share of staked supply instead, that is a one-line
   change in `propose`, but it re-opens the tiny-turnout attack.
2. **After wiring, emergency admin actions take a full governance
   cycle.** Today the control wallet can pause deposits or revoke a
   strategy in one transaction. Once the timelock is factory admin,
   those same actions need propose + delay + vote + queue + timelock
   delay (about 6 days with the defaults above). The factory has no
   guardian role to keep an instant emergency path. The maintainer must decide
   whether that trade is acceptable, or whether wiring waits until a
   guardian design exists. This is the single biggest operational
   consequence of wiring.

Other defaults worth a look: anyone may queue and execute (content is
fixed at schedule time, so this is safe and avoids liveness
dependence on the proposer); cancel is proposer-only (no guardian
veto); unstaked QUIV has no voice (holders must stake in QuivVotes).

## Wiring steps at deploy time (each needs the maintainer's confirmation)

Nothing here is automated. Every step is its own transaction with its
own preview and confirmation, per the standing on-chain rules.

1. Deploy `QuivVotes` with the $QUIV token address
   (0xaca79ade982d8e90117ff072dd7e016c115cf130).
2. Deploy `QuiverTimelock` with the chosen minDelay and gracePeriod.
3. Deploy `QuiverGovernor` with the votes, token, and timelock
   addresses and the chosen threshold, quorum, and voting windows.
4. Deployer calls `timelock.bootstrap(governor)` once. After this,
   the deployer cannot schedule, cancel, or retune anything.
5. Holders stake QUIV in QuivVotes. At least a quorum's worth must be
   staked and willing to vote before step 7 can succeed.
6. Current factory admin calls `factory.proposeAdmin(timelock)`.
   (Abort path before acceptance: `cancelAdminProposal`.)
7. Governance proposal: `factory.acceptAdmin()`. Full cycle:
   propose, voting delay, vote, queue, timelock delay, execute.
   After execution the timelock is the factory admin.
8. Verify on-chain: `factory.admin()` equals the timelock address,
   and direct admin calls from the old control wallet revert.

Until step 7 executes, governance controls nothing on the live
protocol; the factory admin remains the control wallet and every
existing runbook keeps working unchanged.

## What governance deliberately does NOT control

- **User vault principal.** Vault withdrawals and yield claims are
  owner-only inside QuiverVault. The factory admin (and therefore
  governance) has no withdrawal path, and deposits can be paused
  without ever pausing withdrawals. Proven against the real v6
  contracts in `test-gov/integration.test.js`.
- **The executor agent's own policy.** The agent's caps (for example
  maxDeployBps) live in its off-chain config. Governance can rotate
  the executor address through the factory timelock; it cannot edit
  agent policy or force a deploy.
- **Existing vaults' caps.** Factory profile-cap changes apply to
  vaults created afterwards; live vaults keep the cap they were
  created with (factory design).
- **Strategy internals.** Governance can approve or revoke strategy
  contracts through the factory. It cannot change strategy logic,
  TWAP guards, or share accounting.
- **The $QUIV token.** No mint, burn, pause, or transfer controls.
- **Pickle.** Governance is $QUIV-only by project decision; no Pickle
  contract is reachable from these contracts.

## Attack categories and the tests that cover them

Built against the finding categories from HeyResearch's Quiver
reviews (GHSA-mgpc-wcqx-fc7x rounds, including L-1 pooled accounting,
L-2 spot-price manipulation, L-3 privilege paths to frozen funds).
This is a self-check list, not a review claim.

| Attack category | Defense in this build | Test |
| --- | --- | --- |
| Flash-loan / same-block snapshot manipulation | Snapshot block is `block.number - 1`; threshold also read at snapshot; past-block reads revert for non-final blocks | governor.test.js: same-block stake+propose reverts; votes.test.js: current-block reads revert |
| Post-snapshot buys swinging an open proposal | Weights frozen at snapshot checkpoints | governor.test.js: stake after snapshot has zero weight |
| Vote buying via transfer-after-vote, double voting | One vote per account; recipient has no snapshot checkpoint; hasVoted persists across withdraw/re-stake | governor.test.js: transfer-after-vote cannot move or duplicate weight; tally exact |
| Pooled accounting without per-account claims (L-1 analog) | Per-account checkpoints; deposits credit balance delta only | votes.test.js: checkpoint history exactness, fee-on-transfer crediting, holdings equal total staked |
| Same-block price-style manipulation (L-2 analog) | Weights only from finalized past blocks; quorum fixed at creation from token supply | votes.test.js: non-final block reads revert; governor.test.js: quorum stored at creation |
| Quorum gaming with tiny turnouts | Quorum is bps of total token supply, stored per proposal; For must strictly exceed Against | governor.test.js: 35k fails, exactly 40k passes, abstain counts to quorum, 50k/50k tie defeated, 51k beats 50k |
| Timelock bypass or queue manipulation | Governor-only schedule/cancel; eta floor; grace expiry; duplicate operations rejected | timelock.test.js: eta floor, duplicates, expiry; governor.test.js: early execute reverts, expired proposals cannot execute |
| Execution calling unexpected targets or re-entering | Executed flag set before calls; non-reentrant; atomic batches | timelock.test.js: re-entrant target cannot double-run; failing call reverts whole batch with no partial state |
| Proposal spam / griefing | Snapshot-stake threshold to propose | governor.test.js: 999 QUIV fails, 1,000 QUIV passes (test scale) |
| Admin-key residual powers after wiring | One-time bootstrap; timelock self-administered; governor setters only from timelock | timelock.test.js: deployer powerless after bootstrap; governor.test.js: EOA parameter changes revert; integration.test.js: old factory admin powerless after acceptAdmin |
| Governance touching user principal (L-3 analog) | No code path exists: vault withdraw/claim are owner-only; factory admin cannot withdraw | integration.test.js: governance withdraw attempt reverts atomically, principal untouched, owner exit always open |
| Bypassing the factory's own timelocks via governance | Governance sits in front of admin calls; factory propose/execute pairs still enforce 2 days | integration.test.js: executor rotation, profile cap, and strategy approval all refuse early execution through governance |

## Test suites

- `test-gov/votes.test.js`: QuivVotes accounting, checkpoints,
  adversarial token behavior.
- `test-gov/timelock.test.js`: scheduling, windows, atomicity,
  reentrancy, bootstrap.
- `test-gov/governor.test.js`: threshold, snapshots, quorum math,
  lifecycle, cancel paths, parameter governance.
- `test-gov/integration.test.js`: the real v6 factory and vault,
  end-to-end wiring and principal safety.

Compile with `node compile-gov.js` (solc 0.8.39, viaIR, same
settings family as compile-v7.js). Run suites with
`node test-gov/<suite>.test.js`.

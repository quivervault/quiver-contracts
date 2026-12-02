# Quiver Governance Design v2 ($QUIV)

Status: built and tested locally (test-gov2/gov2.test.js, 20 checks
passing). NOT deployed yet. This package supersedes the v1
governance deployment (QuivVotes
0x319A60114e0c722e4917f41AFBBfd2209bE1fFb3, QuiverTimelock
0xFFC65Add27C4cE6fF2e6a9543e9a5285042C86fb, QuiverGovernor
0xf01B04278a392c8A5C1Fe048457DbF80f28e4dBB), which must NOT be
wired: HEY Research Lab reviewed it on 2026-12-03 and found a
serious issue (below). Nothing was at risk: v1 was never wired,
nothing was staked, no proposal existed. v1 stays on chain
inert; v2 replaces it before any wiring.

Scope note: governance is for $QUIV only. Nothing in this package
touches $PICKLE or the Pickle contracts.

## Why v2 exists: the v1 finding

HEY Research Lab's review of the v1 package (commit 1800371 and
the three deployed contracts) confirmed the accounting, settings
and bootstrap were correct, then found one serious issue: voting
weight was read at the block before proposal creation, and stake
could be withdrawn immediately after. On their fork they bought
40M QUIV from the live pool for 0.17 ETH, staked, opened
proposals, withdrew and sold back for a total cost of 0.01 ETH.
Passed proposals never expired and only the proposer could
cancel, so an attacker could pass proposals while nothing else
was staked, park them, and execute after wiring (set timelock
delay to 0, rotate the executor, approve their own contract).
Three Lows were also reported: direct timelock execution desynced
governor state, the proposer could cancel a passed proposal up
to execution, and the parameter setters had no bounds.

## What changed in v2

1. **Unstake cooldown (QuivVotes).** Withdrawal is two-step:
   `requestWithdraw` removes voting power immediately (checkpoint
   written at once) and starts an immutable cooldown (7 days in
   the production parameters); `withdraw` releases the tokens
   only after it elapses. Capital that votes cannot exit quickly,
   so vote-and-sell attacks carry real price risk.
2. **Snapshot at voting start (QuiverGovernor).** Vote weight is
   read at `block.number + votingDelayBlocks` (a future block at
   creation, roughly when voting opens), not at creation. Stake
   must be in place when voting opens; stake placed later, or
   withdrawal requested before the snapshot, carries zero weight.
   On Robinhood Chain `block.number` is the Ethereum L1 block
   number (~12 seconds), so 7200 blocks is about one day.
   `votingDelayBlocks` is its own parameter, tuned alongside the
   seconds-based `votingDelay`.
3. **Queue deadline.** A succeeded proposal that is not queued
   within `queueDeadline` (7 days) of vote end expires. Passed
   proposals cannot be parked for later use.
4. **Guardian.** One guardian address can veto any non-executed
   proposal (including queued ones; the timelock operation is
   cancelled too) and pause proposal creation, voting, queueing
   and execution. The guardian cannot create, pass or execute
   anything, cannot touch stakes, and can only be rotated by
   governance itself. This is the emergency path v1 lacked: after
   wiring, a malicious or captured proposal can be stopped
   without a full governance cycle.
5. **Floors on every setter.** Timelock delay can never go below
   2 days (or above 30), grace stays within 1 to 60 days, voting
   delay and period within 1 to 30 days, quorum at or above 1% of
   supply, queue deadline within 1 to 30 days, snapshot blocks at
   or above 3600 via the setter, proposal threshold positive and
   at most 5% of supply. A captured governance cannot zero the
   delays.
6. **Proposer cancel window.** The proposer may cancel only
   while voting has not ended. After a proposal succeeds, only
   the guardian can stop it.
7. **State sync.** The governor reads the timelock's executed
   flag, so a proposal executed directly on the timelock reports
   Executed, not Expired.

Unchanged from v1: quorum is basis points of total $QUIV supply
(not staked supply), fixed per proposal at creation; 1 staked
QUIV = 1 vote with per-account block checkpoints; deposits credit
the balance delta actually received; the timelock is its own
admin after a one-time bootstrap and the deployer keeps no power;
governance cannot touch user vault principal (vault withdraw and
claim stay owner-only; the factory admin has no withdrawal path).

## Production parameters (maintainer confirms before deploy)

| Parameter | Value | Notes |
| --- | --- | --- |
| Unstake cooldown | 7 days | Immutable in QuivVotes |
| Proposal threshold | 1,000,000 QUIV | Same as v1 |
| Quorum | 400 bps of supply (40,000,000 QUIV) | Same as v1 |
| Voting delay | 1 day | Same as v1 |
| Voting delay blocks | 7200 | ~1 day at 12s blocks |
| Voting period | 3 days | Same as v1 |
| Queue deadline | 7 days | New in v2 |
| Timelock delay | 2 days | Floor is also 2 days |
| Grace period | 14 days | Same as v1 |
| Guardian | maintainer's wallet | Veto + pause only |

## Wiring steps at deploy time (each needs the maintainer's confirmation)

Nothing here is automated. Every step is its own transaction with
its own preview and confirmation, per the standing on-chain rules.

1. Deploy `QuivVotes` with the $QUIV token address
   (0xaca79ade982d8e90117ff072dd7e016c115cf130) and the cooldown.
2. Deploy `QuiverTimelock` with the chosen minDelay and gracePeriod.
3. Deploy `QuiverGovernor` with the votes, token, timelock and
   guardian addresses and the chosen parameters.
4. Deployer calls `timelock.bootstrap(governor)` once. After this,
   the deployer cannot schedule, cancel, or retune anything.
5. Verify on-chain: settings match this document, timelock admin
   is itself, governor is the only proposer, guardian is correct,
   deployer has no role.
6. Holders stake QUIV in the new QuivVotes. At least a quorum's
   worth must be staked and willing to vote before step 8 can
   succeed. Do not wire while staking is thin: the v1 attack
   needed an empty staking set, and the cooldown plus guardian
   are backstops, not substitutes for real participation.
7. Current factory admin calls `factory.proposeAdmin(timelock)`.
   (Abort path before acceptance: `cancelAdminProposal`.)
8. Governance proposal: `factory.acceptAdmin()`. Full cycle:
   propose, voting delay, vote, queue, timelock delay, execute.
   After execution the timelock is the factory admin.
9. Verify on-chain: `factory.admin()` equals the timelock address,
   and direct admin calls from the old control wallet revert.

Until step 8 executes, governance controls nothing on the live
protocol; the factory admin remains the control wallet and every
existing runbook keeps working unchanged. The v1 contracts are
never wired and hold no stake; they need no migration.

## Attack categories and the tests that cover them

| Attack category | Defense in this build | Test |
| --- | --- | --- |
| Buy quorum, vote, exit at once (v1 serious finding) | 7-day unstake cooldown; power drops at request, tokens locked | gov2.test.js: cooldown gates release; attack simulation capital locked |
| Pass proposals while nothing is staked, park them for post-wiring execution | Queue deadline (7 days) expires unqueued successes; guardian veto | gov2.test.js: attack simulation veto + queue-deadline expiry |
| Stake after snapshot swinging a vote; exit before snapshot keeping weight | Snapshot at voting start (future block) | gov2.test.js: late stake and pre-snapshot exit carry zero weight |
| Captured governance zeroing the timelock delay | Hard floor 2 days in constructor and setter | gov2.test.js: constructor bounds; governance proposal to zero delay fails at execution |
| Proposer cancelling a passed proposal | Cancel only before vote end; guardian veto after | gov2.test.js: cancel rules |
| Direct timelock execution desyncing governor state | Governor reads timelock executed flag | gov2.test.js: direct execute reports Executed |
| Emergency after wiring (malicious proposal, captured vote) | Guardian veto + pause; guardian cannot create or execute | gov2.test.js: pause blocks all phases; veto cancels queued ops |
| Flash-loan / same-block stake | Threshold read at previous block; snapshot is a future block; past-block reads revert for non-final blocks | gov2.test.js: below-threshold propose reverts; snapshot tests |
| Quorum gaming with tiny turnouts | Quorum is bps of total token supply, stored per proposal; For must strictly exceed Against | gov2.test.js: attack simulation under-quorum defeat |
| Governance touching user principal | No code path exists: vault withdraw/claim are owner-only | Carried from v1 integration suite (contracts-v6 unchanged); re-run against v2 before wiring |

## Test suites

- `test-gov2/gov2.test.js`: cooldown, snapshots, lifecycle,
  cancel/veto/pause, floors, state sync, threshold/quorum,
  bootstrap, and the HeyResearch attack simulation. 20 checks.
- Compile with `node compile-gov2.js` (solc 0.8.39, viaIR).
  Run with `node test-gov2/gov2.test.js`.

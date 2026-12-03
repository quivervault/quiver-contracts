# Quiver Governance Design v3 ($QUIV)

Status: built locally (contracts-gov3/), tests in
test-gov3/gov3.test.js. NOT deployed yet. This package supersedes
both earlier governance deployments, which must NOT be wired:

- v1 (QuivVotes 0x319A60114e0c722e4917f41AFBBfd2209bE1fFb3,
  QuiverTimelock 0xFFC65Add27C4cE6fF2e6a9543e9a5285042C86fb,
  QuiverGovernor 0xf01B04278a392c8A5C1Fe048457DbF80f28e4dBB):
  HEY Research Lab found a serious vote-weight flaw on 2026-12-03.
- v2 (QuivVotes 0xc2048463aaA1E3E082C22C95777ecAC527Ee1E7E,
  QuiverTimelock 0x2D86A8A24AC7cd1493C6a043F87617309b39AcAf,
  QuiverGovernor 0x87Aa43Dafde2a11B1B661942a0A5aE1d2d6CF17f):
  deployed 2026-12-03 with the v1 fixes; HEY Research Lab read it
  the same day, confirmed the v1 attack no longer works, and asked
  for three more changes before wiring (below). v2 stays on chain
  inert and unwired; v3 replaces it before any wiring.

Scope note: governance is for $QUIV only. Nothing in this package
touches $PICKLE or the Pickle contracts.

## Why v3 exists: the v2 read

HEY Research Lab read v2 (commit caa0629 and the three deployed
contracts) on 2026-12-03. Confirmed: deployed code matches the repo
byte for byte, on-chain settings match the v2 DESIGN.md, the v1
(H-1) attack no longer works, proposals to zero the delays revert
at execution, direct timelock execution reads Executed, the
deployer has no role, nothing is staked, no proposal exists, the
factory admin is still the control wallet. The 7200-block snapshot
delay measured 24h03 to 24h07 over the prior four days.

Three changes requested before wiring, plus two setter risks:

1. A quorum still costs little (about 0.09 ETH for 40M QUIV at the
   time), though it is now locked for a week. While nothing is
   staked nobody can vote against, so the guardian is the only
   defence; on their fork one proposal (timelock.setProposer to an
   attacker) went through in 6 days, after which veto and pause no
   longer reach the timelock. One veto stops it. Code fix: refuse
   propose while less than about 2x quorum is staked. Interim:
   alert on ProposalCreated, and re-read timelock.proposer() and
   governor.guardian() right before proposeAdmin.
2. Pause stops castVote but the voting clock keeps running. Whoever
   holds the guardian key can let one side vote, pause for the rest
   of the period, unpause after voteEnd and veto every answer. On
   their fork 40M For passed while 340M could not vote. Fix: leave
   castVote out of the pause.
3. Pause does not stop a queued proposal, because anyone can still
   call executeBatch on the timelock; only the veto stops it. The
   guardian is also a single wallet that can veto its own
   replacement, and a pause never ends. A multisig and a maximum
   pause length would cover that.

Two setters can still freeze governance with one passed proposal:
quorum up to 100%, and snapshot blocks with no ceiling.

## What changed in v3

1. **Minimum stake to propose.** `propose()` refuses while total
   staked QUIV is below `MIN_STAKE_MULTIPLE` (2) times the quorum.
   Proposals cannot open in an empty or near-empty staking system,
   so a lone quorum cannot pass proposals nobody is staked to vote
   against. (HeyResearch point 1, code fix.)
2. **castVote is not pause-gated.** Voting stays open during a
   pause; propose, queue and execute still stop. The guardian
   cannot freeze one side out of a running vote.
   (HeyResearch point 2.)
3. **Maximum pause length.** A pause records `pausedAt` and stops
   being effective `MAX_PAUSE` (7 days) later, whether or not
   `unpause()` is called. The guardian may unpause at any time;
   after expiry anyone may clear the flag. `isPaused()` reports the
   effective state. (HeyResearch point 3, second half.)
4. **Timelock honours the pause.** `executeBatch` checks the
   proposer's (governor's) effective pause state and refuses while
   paused, so a queued proposal cannot slip past a pause through
   the timelock's open execute path. If the proposer does not
   implement `isPaused()` (for example after a governance rotation
   of the proposer), execution is not pause-gated.
   (HeyResearch point 3, first half.)
5. **Guardian cannot veto its own replacement.** `veto()` reverts
   on any proposal that calls `setGuardian` on the governor, so
   governance can always rotate the guardian, including to a
   multisig, even against the sitting guardian's will. The
   guardian at deploy time remains the maintainer's wallet; moving
   it to a multisig is a governance decision that no longer needs
   the sitting guardian's cooperation. (HeyResearch point 3.)
6. **Setter ceilings.** `quorumBps` is bounded to [100, 1000] and
   `votingDelayBlocks` to [3600, 216000] in both the constructor
   and the setters. One passed proposal can no longer push quorum
   to 100% or the snapshot delay to infinity. (Setter risks.)

Unchanged from v2: unstake cooldown (7 days, power drops at
request), snapshot at voting start, queue deadline, guardian
veto/pause scope (minus the changes above), floors on every
setter, proposer cancel only before vote end, state sync with
direct timelock execution, quorum as bps of total supply fixed per
proposal, timelock self-admin after one-time bootstrap, deployer
powerless after bootstrap, governance cannot touch user vault
principal.

Interim operational measures from the v2 read, independent of this
package: an alert watches the governor for ProposalCreated (and
the timelock proposer / governor guardian / paused / totalStaked
values) starting 2026-12-03, and timelock.proposer() plus
governor.guardian() are re-read immediately before any
proposeAdmin step.

## Production parameters (maintainer confirms before deploy)

| Parameter | Value | Notes |
| --- | --- | --- |
| Unstake cooldown | 7 days | Immutable in QuivVotes |
| Proposal threshold | 1,000,000 QUIV | Same as v1/v2 |
| Quorum | 400 bps of supply (40,000,000 QUIV) | Ceiling now 1000 bps |
| Minimum stake to propose | 2x quorum (80,000,000 QUIV staked) | New in v3 |
| Voting delay | 1 day | Same as v1/v2 |
| Voting delay blocks | 7200 | ~1 day at 12s blocks; bounds [3600, 216000] |
| Voting period | 3 days | Same as v1/v2 |
| Queue deadline | 7 days | Same as v2 |
| Max pause | 7 days | New in v3; pause auto-expires |
| Timelock delay | 2 days | Floor is also 2 days |
| Grace period | 14 days | Same as v1/v2 |
| Guardian | maintainer's wallet | Veto + pause only; rotatable to a multisig by governance, veto-proof |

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
6. Holders stake QUIV in the new QuivVotes. At least 2x quorum
   (80,000,000 QUIV) must be staked before any proposal can open,
   and enough of it must be willing to vote before step 8 can
   succeed. Do not wire while staking is thin.
7. Current factory admin calls `factory.proposeAdmin(timelock)`.
   Immediately before this step, re-read `timelock.proposer()` and
   `governor.guardian()` and confirm both are the expected values.
   (Abort path before acceptance: `cancelAdminProposal`.)
8. Governance proposal: `factory.acceptAdmin()`. Full cycle:
   propose, voting delay, vote, queue, timelock delay, execute.
   After execution the timelock is the factory admin.
9. Verify on-chain: `factory.admin()` equals the timelock address,
   and direct admin calls from the old control wallet revert.

Until step 8 executes, governance controls nothing on the live
protocol; the factory admin remains the control wallet and every
existing runbook keeps working unchanged. The v1 and v2 contracts
are never wired and hold no stake; they need no migration.

## Attack categories and the tests that cover them

| Attack category | Defense in this build | Test |
| --- | --- | --- |
| Buy quorum, vote, exit at once (v1 serious finding) | 7-day unstake cooldown; power drops at request, tokens locked | gov3.test.js: cooldown gates release; attack simulation capital locked |
| Pass proposals while nothing is staked, park them for post-wiring execution | Queue deadline (7 days) expires unqueued successes; guardian veto | gov3.test.js: attack simulation veto + queue-deadline expiry |
| Lone quorum opens proposals in an empty staking system (v2 read point 1) | propose() requires total staked >= 2x quorum | gov3.test.js: lone quorum cannot propose; thin restake cannot reopen |
| Stake after snapshot swinging a vote; exit before snapshot keeping weight | Snapshot at voting start (future block) | gov3.test.js: late stake and pre-snapshot exit carry zero weight |
| Captured governance zeroing the timelock delay | Hard floor 2 days in constructor and setter | gov3.test.js: constructor bounds; governance proposal to zero delay fails at execution |
| Proposer cancelling a passed proposal | Cancel only before vote end; guardian veto after | gov3.test.js: cancel rules |
| Direct timelock execution desyncing governor state | Governor reads timelock executed flag | gov3.test.js: direct execute reports Executed |
| Guardian freezes one side out of a running vote (v2 read point 2) | castVote is not pause-gated | gov3.test.js: castVote stays open while paused |
| Queued proposal executes during a pause via the timelock (v2 read point 3) | Timelock executeBatch checks governor effective pause | gov3.test.js: queued execution cannot slip past a pause |
| Indefinite pause (v2 read point 3) | MAX_PAUSE 7 days, auto-expiry, anyone may clear after | gov3.test.js: pause expires after MAX_PAUSE |
| Guardian vetoes its own replacement (v2 read point 3) | veto() reverts on setGuardian proposals | gov3.test.js: guardian cannot veto its own replacement; rotation executes |
| Governance freeze via setters (quorum 100%, infinite snapshot delay) | Ceilings: quorumBps <= 1000, votingDelayBlocks <= 216000 | gov3.test.js: setter ceilings stop governance-freeze proposals |
| Emergency after wiring (malicious proposal, captured vote) | Guardian veto + pause; guardian cannot create or execute | gov3.test.js: pause blocks propose/queue/execute; veto cancels queued ops |
| Flash-loan / same-block stake | Threshold read at previous block; snapshot is a future block | gov3.test.js: below-threshold propose reverts; snapshot tests |
| Quorum gaming with tiny turnouts | Quorum is bps of total token supply, stored per proposal; For must strictly exceed Against | gov3.test.js: attack simulation |
| Governance touching user principal | No code path exists: vault withdraw/claim are owner-only | Carried from v1 integration suite (contracts-v6 unchanged); re-run against v3 before wiring |

## Test suites

- `test-gov3/gov3.test.js`: cooldown, snapshots, lifecycle,
  cancel/veto/pause, floors and ceilings, state sync,
  threshold/quorum, bootstrap, the HeyResearch attack simulation,
  and the v3 fixes (propose gate, castVote during pause, pause
  expiry, timelock pause gate, veto-proof guardian rotation).
- Compile with `node compile-gov3.js` (solc 0.8.39, viaIR).
  Run with `node test-gov3/gov3.test.js`.

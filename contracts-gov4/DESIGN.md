# Quiver Governance Design v4 ($QUIV)

Status: built locally (contracts-gov4/), tests in
test-gov4/gov4.test.js. NOT deployed yet. This package supersedes
all three earlier governance deployments, which must NOT be wired:

- v1 (QuivVotes 0x319A60114e0c722e4917f41AFBBfd2209bE1fFb3,
  QuiverTimelock 0xFFC65Add27C4cE6fF2e6a9543e9a5285042C86fb,
  QuiverGovernor 0xf01B04278a392c8A5C1Fe048457DbF80f28e4dBB):
  HEY Research Lab found a serious vote-weight flaw on 2026-12-03.
- v2 (QuivVotes 0xc2048463aaA1E3E082C22C95777ecAC527Ee1E7E,
  QuiverTimelock 0x2D86A8A24AC7cd1493C6a043F87617309b39AcAf,
  QuiverGovernor 0x87Aa43Dafde2a11B1B661942a0A5aE1d2d6CF17f):
  deployed 2026-12-03 with the v1 fixes; HEY Research Lab read it
  the same day, confirmed the v1 attack no longer works, and asked
  for three more changes before wiring.
- v3 (QuivVotes 0x7Aab1177f7C64f92F87ad173dD5Fb2837cC24202,
  QuiverTimelock 0x61b0Da33a00d26Eabb0CA2516502601cefdF6303,
  QuiverGovernor 0x84251b5839950381B2E4d6220B3A088bB2069ae8):
  deployed 2026-12-03 with the v2-read fixes; HEY Research Lab read
  it on 2026-12-04, confirmed the fixes hold, and found the veto
  exemption itself could be turned into a shield (below). v3 stays
  on chain inert and unwired; v4 replaces it before any wiring.

Scope note: governance is for $QUIV only. Nothing in this package
touches $PICKLE or the Pickle contracts.

## Why v4 exists: the v3 read

HEY Research Lab read v3 (commit 965ffd9 and the three deployed
contracts) on 2026-12-04. Confirmed: deployed code matches the repo
byte for byte, settings match the v3 DESIGN.md, votes go through
during a pause (340M Against counted on their fork with the
governor paused for the whole period), a pause stops executeBatch
on the timelock, the quorum setter has its ceiling, a pause left
alone ends after 7 days, and the v2 attack sequences no longer go
through as written. Nothing staked, no proposal, factory admin
still the control wallet.

Three changes requested before wiring, the first one new in v3:

1. `veto()` refuses any proposal that contains a `setGuardian`
   call, and that selector is all it looks for. A proposer can add
   `governor.setGuardian(current guardian)` to any batch; the call
   changes nothing, and the guardian can no longer veto the
   proposal. On their fork the veto reverted in every state and two
   full pauses did not stop it. In v2 one veto did. Their fix: take
   the exemption out again and make the guardian a multisig.
2. The 2x gate counts the proposer's own stake at the moment of
   propose. With nothing else staked, 80M QUIV (0.229 ETH on the
   pool at the time) opens it, and half can be requested back in
   the same block. Their v2 note had said the gate would remove
   that case; it only doubles the price. The v3 attack simulation
   answers this with the veto, which is why point 1 matters.
3. The guardian cannot veto its replacement in v3, but it can
   pause through the 7-day queue window and renew the pause in the
   same block, so it still stays if it wants to. Separately,
   `setVotingDelayBlocks` still ends voting for any value from
   about 28,700 up to the 216,000 ceiling (the snapshot lands after
   voteEnd, so every castVote reverts).

Two smaller ones: a `setProposer` to an address without code stops
the timelock for good, and stake dropping below 80M switches
proposing off for everyone.

## What changed in v4

1. **Veto exemption removed.** `veto()` again covers every
   non-executed proposal, including guardian rotations. The
   guardian is expected to be a multisig (see production
   parameters), so no single key can abuse the veto, and
   governance can still rotate the guardian by vote whenever the
   guardian does not veto. (v3's exemption existed to stop a
   guardian entrenching itself; the selector-only check made it a
   shield for any proposer instead. Removing it restores the v2
   behaviour their fork tests relied on.)
2. **Gate counts other accounts' stake.** `propose()` requires
   `totalStaked - proposer's own stake >= 2 x quorum`. A lone
   staker can no longer open the gate with their own 80M QUIV; at
   least 80M QUIV must be staked by accounts other than the
   proposer, i.e. by people who could vote against. The
   proposer's own stake still has to meet the proposal threshold
   (read at the previous block, as before). Note the gate is still
   a stake gate: if others' stake drops below 80M QUIV, proposing
   switches off for everyone until staking recovers. That is the
   intended security property (no proposals in an empty system),
   unchanged from v3.
3. **Pause cooldown.** After a pause ends (by expiry or unpause),
   the guardian must wait `PAUSE_COOLDOWN` (7 days) before pausing
   again. Pauses can no longer be chained across a queue window to
   block a guardian rotation or any other queued proposal
   indefinitely: a queued operation with a 14-day grace window
   always gets an unpaused window to execute in. `lastPauseEnd`
   records when the most recent pause stopped being effective
   (expiry time if it ran its course, unpause time otherwise).
4. **Snapshot inside the voting window.**
   `votingDelayBlocks * SECONDS_PER_BLOCK (12) <= votingPeriod`,
   enforced in the constructor and in both `setVotingDelayBlocks`
   and `setVotingPeriod`. With the production voting period of
   3 days, the snapshot delay is capped at 21,600 blocks; the old
   216,000 ceiling remains as an outer bound but can no longer be
   reached while the period is 3 days.
5. **Timelock `setProposer` requires a contract.** The new
   proposer must have code (`newProposer.code.length > 0`); an EOA
   proposer could never schedule or execute and would stop the
   timelock permanently.

Everything else is unchanged from v3: snapshot at voting start,
7-day unstake cooldown, queue deadline, castVote open during
pause, pause maximum length with auto-expiry, timelock execution
blocked while paused, setter floors and ceilings, proposer cancel
only before vote end, direct-timelock-execute state sync.

## Production parameters (maintainer confirms before deploy)

Same as v3 unless noted:

- proposalThreshold: 1,000,000 QUIV
- quorumBps: 400 (4% of total supply = 40M QUIV; gate = 80M QUIV
  staked by non-proposers)
- votingDelay: 86,400 s (1 day)
- votingDelayBlocks: 7,200 (~1 day at 12 s blocks; 7,200 x 12 =
  86,400 s <= 259,200 s period, inside the new bound)
- votingPeriod: 259,200 s (3 days)
- queueDeadline: 604,800 s (7 days)
- timelock minDelay: 172,800 s (2 days); gracePeriod: 1,209,600 s
  (14 days)
- unstakeCooldown: 604,800 s (7 days)
- guardian: a multisig (HEY Research Lab's recommendation). The
  deploy must name the guardian address explicitly; a single EOA
  guardian is a known residual risk, not an oversight.

## Wiring steps at deploy time (each needs the maintainer's confirmation)

Unchanged from v3: deploy the three contracts, bootstrap the
timelock with the governor as proposer, verify every parameter
on-chain against this file, repoint QuivAgent and the
ProposalCreated alert to the new governor, and keep the factory
admin with the control wallet. Wiring (proposeAdmin on the factory
naming the timelock) stays a separate, later decision, taken only
when staking is real (the gate needs 80M QUIV staked by
non-proposers before any proposal can open anyway). Re-read
`timelock.proposer()` and `governor.guardian()` immediately before
any proposeAdmin.

## Attack categories and the tests that cover them

- Lone-quorum propose in an empty system: section D (gate reverts
  at 40M and at 80M of the attacker's own stake; opens only when
  80M is staked by others; closes again when others exit).
- Veto shield via no-op setGuardian call: section J4 (veto works
  on a rotation proposal; an unvetoed rotation executes).
- Pause chaining across a queue window: section F (immediate
  re-pause reverts 'pause cooldown'; pauses succeed only after the
  cooldown, and queued execution still lands inside its grace
  window).
- Snapshot pushed past vote end: section K1 (constructor and
  setter both reject).
- Timelock stopped by an EOA proposer: section K2 (governance
  execution of setProposer to a codeless address fails).
- Everything from v3: sections A-C, E, G-I, J1-J3 (cooldown,
  snapshot, lifecycle, cancel rules, setter floors/ceilings,
  threshold, bootstrap, pause expiry, timelock pause gate).

## Test suites

- test-gov4/gov4.test.js: full suite above, run against ganache.
  Run with: node test-gov4/gov4.test.js

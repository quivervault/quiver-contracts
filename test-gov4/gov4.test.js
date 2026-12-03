// Governance v4 tests: the HeyResearch 2026-12-04 v3 read and fixes.
// Covers everything v3 covered (unstake cooldown, snapshot at voting
// start, queue deadline, guardian veto/pause, setter floors,
// proposer-cancel limits, direct-timelock-execute state sync, attack
// simulation, minimum-stake propose gate, castVote open during
// pause, pause maximum length with auto-expiry, timelock execution
// blocked while paused, setter ceilings) plus the v4 changes: veto
// exemption removed (a no-op setGuardian call no longer shields a
// proposal), the propose gate counts only OTHER accounts' stake,
// pause cooldown (pauses cannot be chained), the weight snapshot
// must land inside the voting window, and timelock setProposer
// requires a contract.
//
// Run with: node test-gov4/gov4.test.js

const assert = require('node:assert');
const { ethers } = require('ethers');
const { compileGov3, expectRevert, startChain, deployGovernance, PARAMS } = require('./harness');

const E = (n) => ethers.parseEther(String(n));
const DAY = 86400;
// ProposalState: Pending 0, Active 1, Canceled 2, Defeated 3,
// Succeeded 4, Queued 5, Executed 6, Expired 7
const S = { Pending: 0, Active: 1, Canceled: 2, Defeated: 3, Succeeded: 4, Queued: 5, Executed: 6, Expired: 7 };

async function main() {
  const artifacts = compileGov3(false);
  console.log('ok - governance v4 contracts + mocks compile');
  const chain = await startChain();
  const { provider, signers, addrs, mine, increaseTime, deploy } = chain;
  const gov = await deployGovernance(chain, artifacts);
  const { token, votes, votesAddr, timelock, timelockAddr, governor, guardian } = gov;
  const deployer = signers[0];
  const alice = signers[1]; // 50,000
  const bob = signers[2];   // 30,000
  const carol = signers[3]; // 30,000
  const dave = signers[4];  // 5,000
  const eve = signers[5];   // 100
  const aliceAddr = addrs[1];
  const bobAddr = addrs[2];
  const carolAddr = addrs[3];

  const factory = await deploy(artifacts, 'MockFactory', deployer);
  const factoryAddr = await factory.getAddress();

  const pid = (targets, values, calldatas, desc) =>
    governor.hashProposal(targets, values, calldatas, ethers.keccak256(ethers.toUtf8Bytes(desc)));
  const capCall = (profile, bps) => factory.interface.encodeFunctionData('setProfileCap', [profile, bps]);
  const openVoting = async () => { await mine(PARAMS.votingDelayBlocks + 1); await increaseTime(Number(await governor.votingDelay()) + 1); };
  const closeVoting = async () => { await increaseTime(PARAMS.votingPeriod + 1); };

  // ================= A. unstake cooldown =================
  const stakeRc = await gov.stake(1, '10000');
  assert.strictEqual(await votes.getVotes(aliceAddr), E(10000));
  const blockBeforeReq = stakeRc.blockNumber;
  await (await votes.connect(alice).requestWithdraw(E(4000))).wait();
  assert.strictEqual(await votes.getVotes(aliceAddr), E(6000), 'power drops at request time');
  assert.strictEqual(await token.balanceOf(votesAddr), E(10000), 'tokens stay locked during cooldown');
  const pw = await votes.pendingWithdrawals(aliceAddr);
  assert.strictEqual(pw.amount, E(4000));
  assert.ok(pw.unlockTime > 0n);
  await expectRevert(() => votes.connect(alice).withdraw(), 'cooldown not elapsed');
  console.log('ok - requestWithdraw drops voting power at once, tokens stay locked');

  // past checkpoints are untouched by the request
  assert.strictEqual(await votes.getPastVotes(aliceAddr, blockBeforeReq), E(10000));
  console.log('ok - past checkpoints survive a withdrawal request');

  await expectRevert(() => votes.connect(alice).requestWithdraw(E(6001)), 'exceeds stake');
  await expectRevert(() => votes.connect(bob).withdraw(), 'nothing pending');
  // second request accumulates and restarts the cooldown
  await (await votes.connect(alice).requestWithdraw(E(1000))).wait();
  assert.strictEqual((await votes.pendingWithdrawals(aliceAddr)).amount, E(5000));
  await increaseTime(PARAMS.unstakeCooldown - 100);
  await expectRevert(() => votes.connect(alice).withdraw(), 'cooldown not elapsed');
  await increaseTime(101);
  const aliceBalBefore = await token.balanceOf(aliceAddr);
  await (await votes.connect(alice).withdraw()).wait();
  assert.strictEqual(await token.balanceOf(aliceAddr), aliceBalBefore + E(5000));
  assert.strictEqual(await votes.stakedBalance(aliceAddr), E(5000));
  console.log('ok - cooldown gates release; requests accumulate and restart the clock');

  // ================= B. snapshot at voting start =================
  await gov.stake(1, '45000'); // alice total staked now 50,000
  await gov.stake(0, '80000'); // deployer stakes 80,000 so alice's proposes pass the v4 others-stake gate
  await gov.stake(3, '30000'); // carol stakes before snapshot
  const p1targets = [factoryAddr], p1values = [0n], p1calls = [capCall(1, 900)];
  const p1 = await pid(p1targets, p1values, p1calls, 'snapshot test');
  await (await governor.connect(alice).propose(p1targets, p1values, p1calls, 'snapshot test')).wait();
  // carol requests withdrawal BEFORE the snapshot block
  await (await votes.connect(carol).requestWithdraw(E(30000))).wait();
  // bob stakes AFTER the snapshot block
  await mine(PARAMS.votingDelayBlocks + 1);
  await gov.stake(2, '30000');
  await increaseTime(PARAMS.votingDelay + 1);
  assert.strictEqual(Number(await governor.state(p1)), S.Active);
  await expectRevert(() => governor.connect(carol).castVote(p1, 1), 'no voting power');
  await expectRevert(() => governor.connect(bob).castVote(p1, 1), 'no voting power');
  const wAlice = await governor.connect(alice).castVote.staticCall(p1, 1);
  assert.strictEqual(wAlice, E(50000));
  await (await governor.connect(alice).castVote(p1, 1)).wait();
  console.log('ok - snapshot at voting start: late stake and pre-snapshot exit carry zero weight');

  // proposer cancel while Active works; after that the proposal is dead
  await (await governor.connect(alice).cancel(p1)).wait();
  assert.strictEqual(Number(await governor.state(p1)), S.Canceled);
  console.log('ok - proposer can cancel while voting is open');

  // ================= C. happy path + wiring =================
  // wire MockFactory admin to the timelock through governance itself
  await (await factory.proposeAdmin(timelockAddr)).wait();
  const acceptCall = factory.interface.encodeFunctionData('acceptAdmin', []);
  const p2 = await pid([factoryAddr], [0n], [acceptCall], 'wire admin');
  await (await governor.connect(alice).propose([factoryAddr], [0n], [acceptCall], 'wire admin')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(p2, 1)).wait(); // 50,000 For >= 40,000 quorum
  await closeVoting();
  assert.strictEqual(Number(await governor.state(p2)), S.Succeeded);
  await (await governor.queue(p2)).wait();
  assert.strictEqual(Number(await governor.state(p2)), S.Queued);
  await expectRevert(() => governor.execute(p2), 'timelock not elapsed');
  await increaseTime(PARAMS.minDelay + 1);
  await (await governor.execute(p2)).wait();
  assert.strictEqual(Number(await governor.state(p2)), S.Executed);
  assert.strictEqual(await factory.admin(), timelockAddr);
  console.log('ok - full lifecycle: propose, vote, queue, timelock delay, execute wires the admin');

  // a normal admin action through governance
  const p3 = await pid([factoryAddr], [0n], [capCall(2, 1500)], 'cap profile 2');
  await (await governor.connect(alice).propose([factoryAddr], [0n], [capCall(2, 1500)], 'cap profile 2')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(p3, 1)).wait();
  await closeVoting();
  await (await governor.queue(p3)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  await (await governor.execute(p3)).wait();
  assert.strictEqual(Number(await factory.profileCapBps(2)), 1500);
  console.log('ok - governance executes factory admin calls after wiring');

  // ================= E. cancel rules + guardian veto =================
  const p4 = await pid([factoryAddr], [0n], [capCall(3, 100)], 'cancel rules');
  await (await governor.connect(alice).propose([factoryAddr], [0n], [capCall(3, 100)], 'cancel rules')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(p4, 1)).wait();
  await closeVoting();
  assert.strictEqual(Number(await governor.state(p4)), S.Succeeded);
  await expectRevert(() => governor.connect(alice).cancel(p4), 'voting already ended');
  await expectRevert(() => governor.connect(bob).veto(p4), 'not guardian');
  await (await governor.connect(guardian).veto(p4)).wait();
  assert.strictEqual(Number(await governor.state(p4)), S.Canceled);
  await expectRevert(() => governor.queue(p4), 'not succeeded');
  console.log('ok - proposer cannot cancel after success; guardian veto can');

  // veto of a QUEUED proposal removes the timelock operation
  const p5 = await pid([factoryAddr], [0n], [capCall(3, 200)], 'veto queued');
  await (await governor.connect(alice).propose([factoryAddr], [0n], [capCall(3, 200)], 'veto queued')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(p5, 1)).wait();
  await closeVoting();
  await (await governor.queue(p5)).wait();
  const opId5 = await timelock.hashOperation([factoryAddr], [0n], [capCall(3, 200)], ethers.zeroPadValue(ethers.toBeHex(p5), 32));
  assert.strictEqual(await timelock.isScheduled(opId5), true);
  await (await governor.connect(guardian).veto(p5)).wait();
  assert.strictEqual(await timelock.isScheduled(opId5), false);
  await increaseTime(PARAMS.minDelay + 1);
  await expectRevert(() => governor.execute(p5), 'not queued');
  console.log('ok - guardian veto cancels queued timelock operations');

  // ================= F. guardian pause =================
  await expectRevert(() => governor.connect(alice).pause(), 'not guardian');
  const p6 = await pid([factoryAddr], [0n], [capCall(0, 300)], 'pause test');
  await (await governor.connect(alice).propose([factoryAddr], [0n], [capCall(0, 300)], 'pause test')).wait();
  await openVoting();
  await (await governor.connect(guardian).pause()).wait();
  await expectRevert(() => governor.connect(alice).propose([factoryAddr], [0n], [capCall(0, 1)], 'paused propose'), 'paused');
  // castVote is NOT pause-gated (the voting clock keeps running,
  // so freezing votes would let the guardian pick a side)
  await (await governor.connect(alice).castVote(p6, 1)).wait();
  console.log('ok - castVote stays open while paused');
  await (await governor.connect(guardian).unpause()).wait();
  // v4: an immediate re-pause hits the pause cooldown
  await expectRevert(() => governor.connect(guardian).pause(), 'pause cooldown');
  console.log('ok - pauses cannot be chained (cooldown after unpause)');
  await closeVoting();
  await increaseTime(4 * DAY + 1); // reach unpause + PAUSE_COOLDOWN (still inside the queue deadline)
  await (await governor.connect(guardian).pause()).wait();
  await expectRevert(() => governor.queue(p6), 'paused');
  await (await governor.connect(guardian).unpause()).wait();
  await (await governor.queue(p6)).wait();
  await increaseTime(7 * DAY + 1); // cooldown again; eta + grace (14d) still ahead
  await (await governor.connect(guardian).pause()).wait();
  await expectRevert(() => governor.execute(p6), 'paused');
  await (await governor.connect(guardian).unpause()).wait();
  await (await governor.execute(p6)).wait();
  assert.strictEqual(Number(await factory.profileCapBps(0)), 300);
  console.log('ok - guardian pause blocks propose/queue/execute (not castVote), unpause restores');

  // ================= H. direct timelock execute state sync =================
  const p7 = await pid([factoryAddr], [0n], [capCall(4, 400)], 'direct execute');
  await (await governor.connect(alice).propose([factoryAddr], [0n], [capCall(4, 400)], 'direct execute')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(p7, 1)).wait();
  await closeVoting();
  await (await governor.queue(p7)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  // execute directly on the timelock, bypassing the governor
  await (await timelock.connect(eve).executeBatch([factoryAddr], [0n], [capCall(4, 400)], ethers.zeroPadValue(ethers.toBeHex(p7), 32))).wait();
  assert.strictEqual(Number(await governor.state(p7)), S.Executed, 'governor must report Executed, not Expired');
  assert.strictEqual(Number(await factory.profileCapBps(4)), 400);
  console.log('ok - direct timelock execution is reflected in governor state');

  // ================= G. setter floors =================
  // constructor bounds on the timelock: out-of-bounds deploys must
  // revert (reason strings do not survive deploy txs, so assert the
  // revert itself; the setter-path bounds are needle-checked below)
  await expectRevert(() => deploy(artifacts, 'QuiverTimelock', deployer, 100, PARAMS.gracePeriod));
  await expectRevert(() => deploy(artifacts, 'QuiverTimelock', deployer, PARAMS.minDelay, 100));
  await expectRevert(() => deploy(artifacts, 'QuiverTimelock', deployer, PARAMS.minDelay, 61 * DAY));
  console.log('ok - timelock constructor enforces delay/grace bounds');

  // EOA cannot touch setters
  await expectRevert(() => governor.connect(alice).setVotingDelay(2 * DAY), 'not governance');
  await expectRevert(() => timelock.connect(alice).updateDelay(2 * DAY), 'not self');
  console.log('ok - parameter setters reject EOAs');

  // governance proposal to zero the timelock delay must fail at execution
  const zeroDelayCall = timelock.interface.encodeFunctionData('updateDelay', [0]);
  const p8 = await pid([timelockAddr], [0n], [zeroDelayCall], 'zero the delay');
  await (await governor.connect(alice).propose([timelockAddr], [0n], [zeroDelayCall], 'zero the delay')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(p8, 1)).wait();
  await closeVoting();
  await (await governor.queue(p8)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  await expectRevert(() => governor.execute(p8), 'call failed');
  assert.strictEqual(await timelock.minDelay(), BigInt(PARAMS.minDelay));
  console.log('ok - governance cannot set the timelock delay below the floor');

  // governance proposal to shrink voting delay below floor fails; a legal one works
  const badDelayCall = governor.interface.encodeFunctionData('setVotingDelay', [100]);
  const p9 = await pid([await governor.getAddress()], [0n], [badDelayCall], 'shrink voting delay');
  await (await governor.connect(alice).propose([await governor.getAddress()], [0n], [badDelayCall], 'shrink voting delay')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(p9, 1)).wait();
  await closeVoting();
  await (await governor.queue(p9)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  await expectRevert(() => governor.execute(p9), 'call failed');
  const goodDelayCall = governor.interface.encodeFunctionData('setVotingDelay', [2 * DAY]);
  const p10 = await pid([await governor.getAddress()], [0n], [goodDelayCall], 'voting delay 2d');
  await (await governor.connect(alice).propose([await governor.getAddress()], [0n], [goodDelayCall], 'voting delay 2d')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(p10, 1)).wait();
  await closeVoting();
  await (await governor.queue(p10)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  await (await governor.execute(p10)).wait();
  assert.strictEqual(await governor.votingDelay(), BigInt(2 * DAY));
  console.log('ok - governor setters enforce floors through governance execution');

  // ================= I. threshold / quorum / bootstrap =================
  await gov.stake(5, '100'); // eve below threshold
  await expectRevert(
    () => governor.connect(eve).propose([factoryAddr], [0n], [capCall(5, 1)], 'eve spam'),
    'below proposal threshold'
  );
  console.log('ok - below-threshold accounts cannot propose');

  const govAddr2 = await governor.getAddress();
  await expectRevert(() => timelock.bootstrap(govAddr2), 'already bootstrapped');
  await expectRevert(() => timelock.connect(deployer).schedule([factoryAddr], [0n], [capCall(5, 1)], ethers.ZeroHash, 9999999999), 'not proposer');
  console.log('ok - deployer is powerless after bootstrap');

  // ================= J. v3 fixes (HeyResearch v2 read) =================
  // J1: pause expires by itself after MAX_PAUSE; anyone may clear it
  await increaseTime(7 * DAY + 1); // v4 pause cooldown from section F's last unpause
  await (await governor.connect(guardian).pause()).wait();
  assert.strictEqual(await governor.isPaused(), true);
  await expectRevert(() => governor.connect(alice).propose([factoryAddr], [0n], [capCall(1, 111)], 'during pause'), 'paused');
  await increaseTime(7 * DAY + 1); // MAX_PAUSE = 7 days
  assert.strictEqual(await governor.isPaused(), false, 'pause auto-expires');
  await (await governor.connect(eve).unpause()).wait(); // anyone may clear an expired pause
  assert.strictEqual(await governor.paused(), false);
  console.log('ok - pause expires after MAX_PAUSE; anyone may clear it');

  // J2: timelock executeBatch is blocked while the governor is paused
  const pJ = await pid([factoryAddr], [0n], [capCall(1, 222)], 'timelock pause gate');
  await (await governor.connect(alice).propose([factoryAddr], [0n], [capCall(1, 222)], 'timelock pause gate')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(pJ, 1)).wait();
  await closeVoting();
  await (await governor.queue(pJ)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  await increaseTime(2 * DAY); // v4 pause cooldown from J1's expiry
  await (await governor.connect(guardian).pause()).wait();
  await expectRevert(
    () => timelock.connect(eve).executeBatch([factoryAddr], [0n], [capCall(1, 222)], ethers.zeroPadValue(ethers.toBeHex(pJ), 32)),
    'governor paused'
  );
  await (await governor.connect(guardian).unpause()).wait();
  await (await timelock.connect(eve).executeBatch([factoryAddr], [0n], [capCall(1, 222)], ethers.zeroPadValue(ethers.toBeHex(pJ), 32))).wait();
  assert.strictEqual(Number(await factory.profileCapBps(1)), 222);
  console.log('ok - queued execution cannot slip past a pause through the timelock');

  // J3: setter ceilings (quorumBps 1000, votingDelayBlocks 216000)
  const badQuorumCall = governor.interface.encodeFunctionData('setQuorumBps', [1001]);
  const pJ2 = await pid([govAddr2], [0n], [badQuorumCall], 'quorum 1001');
  await (await governor.connect(alice).propose([govAddr2], [0n], [badQuorumCall], 'quorum 1001')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(pJ2, 1)).wait();
  await closeVoting();
  await (await governor.queue(pJ2)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  await expectRevert(() => governor.execute(pJ2), 'call failed');
  assert.strictEqual(await governor.quorumBps(), 400n);
  const badBlocksCall = governor.interface.encodeFunctionData('setVotingDelayBlocks', [216001]);
  const pJ3 = await pid([govAddr2], [0n], [badBlocksCall], 'snapshot blocks 216001');
  await (await governor.connect(alice).propose([govAddr2], [0n], [badBlocksCall], 'snapshot blocks 216001')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(pJ3, 1)).wait();
  await closeVoting();
  await (await governor.queue(pJ3)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  await expectRevert(() => governor.execute(pJ3), 'call failed');
  assert.strictEqual(await governor.votingDelayBlocks(), BigInt(PARAMS.votingDelayBlocks));
  console.log('ok - setter ceilings stop governance-freeze proposals');

  // J4 (v4): veto exemption removed. A proposal containing a
  // setGuardian call can be vetoed again (in v3 a no-op setGuardian
  // call shielded any proposal from veto). A rotation the guardian
  // does not veto still executes.
  const eveAddr = addrs[5];
  const rotateCall = governor.interface.encodeFunctionData('setGuardian', [eveAddr]);
  const pJ4 = await pid([govAddr2], [0n], [rotateCall], 'rotate guardian');
  await (await governor.connect(alice).propose([govAddr2], [0n], [rotateCall], 'rotate guardian')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(pJ4, 1)).wait();
  await closeVoting();
  assert.strictEqual(Number(await governor.state(pJ4)), S.Succeeded);
  await (await governor.connect(guardian).veto(pJ4)).wait(); // v4: veto works on rotations again
  assert.strictEqual(Number(await governor.state(pJ4)), S.Canceled);
  const pJ4b = await pid([govAddr2], [0n], [rotateCall], 'rotate guardian 2');
  await (await governor.connect(alice).propose([govAddr2], [0n], [rotateCall], 'rotate guardian 2')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(pJ4b, 1)).wait();
  await closeVoting();
  await (await governor.queue(pJ4b)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  await (await governor.execute(pJ4b)).wait();
  assert.strictEqual(await governor.guardian(), eveAddr);
  console.log('ok - veto covers guardian rotations again; unvetoed rotation executes');

  // ================= K. v4 fixes (HeyResearch v3 read) =================
  // K1: snapshot must land inside the voting window. Constructor:
  // 30,000 blocks x 12s = 360,000s > 259,200s voting period -> revert.
  await expectRevert(() => deploy(
    artifacts, 'QuiverGovernor', deployer,
    votesAddr, tokenAddr, timelockAddr, eveAddr,
    PARAMS.proposalThreshold, PARAMS.quorumBps, PARAMS.votingDelay,
    30000, PARAMS.votingPeriod, PARAMS.queueDeadline
  ));
  console.log('ok - constructor rejects a snapshot after vote end');
  // Setter path: 21,601 blocks x 12s = 259,212s > 259,200s period.
  const badSnapCall = governor.interface.encodeFunctionData('setVotingDelayBlocks', [21601]);
  const pK1 = await pid([govAddr2], [0n], [badSnapCall], 'snapshot 21601');
  await (await governor.connect(alice).propose([govAddr2], [0n], [badSnapCall], 'snapshot 21601')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(pK1, 1)).wait();
  await closeVoting();
  await (await governor.queue(pK1)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  await expectRevert(() => governor.execute(pK1), 'call failed');
  assert.strictEqual(await governor.votingDelayBlocks(), BigInt(PARAMS.votingDelayBlocks));
  console.log('ok - setVotingDelayBlocks cannot push the snapshot past vote end');

  // K2: timelock setProposer to an EOA (no code) must fail at execution
  const badProposerCall = timelock.interface.encodeFunctionData('setProposer', [eveAddr]);
  const pK2 = await pid([timelockAddr], [0n], [badProposerCall], 'proposer to EOA');
  await (await governor.connect(alice).propose([timelockAddr], [0n], [badProposerCall], 'proposer to EOA')).wait();
  await openVoting();
  await (await governor.connect(alice).castVote(pK2, 1)).wait();
  await closeVoting();
  await (await governor.queue(pK2)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  await expectRevert(() => governor.execute(pK2), 'call failed');
  assert.strictEqual(await timelock.proposer(), govAddr2);
  console.log('ok - setProposer to a codeless address is rejected');

  // ================= D. HeyResearch attack simulation =================
  // Fresh deployment: ONLY the attacker stakes (a full quorum).
  const chain2 = await startChain();
  const g2 = await deployGovernance(chain2, artifacts, { funding: { 1: '100000', 2: '80000', 3: '20000', 4: '5000', 5: '100' } });
  const atk = chain2.signers[1]; // alice, 50,000
  const atkAddr = chain2.addrs[1];
  const factory2 = await chain2.deploy(artifacts, 'MockFactory', chain2.signers[0]);
  const factory2Addr = await factory2.getAddress();
  const pid2 = (t, v, c, d) => g2.governor.hashProposal(t, v, c, ethers.keccak256(ethers.toUtf8Bytes(d)));
  const evilCall = factory2.interface.encodeFunctionData('setDepositsPaused', [true]);

  await g2.stake(1, '40000'); // exactly quorum, nobody else staked
  // v3 gate: a lone quorum can no longer even open a proposal
  await expectRevert(
    () => g2.governor.connect(atk).propose([factory2Addr], [0n], [evilCall], 'attack proposal'),
    'others stake below 2x quorum'
  );
  console.log('ok - attack: lone quorum cannot propose (2x quorum stake gate)');
  await g2.stake(1, '40000'); // attacker doubles up: 80,000 of his OWN stake
  // v4 gate: his own stake does not count, so the gate stays shut
  await expectRevert(
    () => g2.governor.connect(atk).propose([factory2Addr], [0n], [evilCall], 'attack proposal'),
    'others stake below 2x quorum'
  );
  console.log('ok - attack: 2x quorum of the proposer\'s own stake cannot open the gate (v4)');
  await g2.stake(2, '80000'); // bob stakes 80,000: now others >= 2x quorum for the attacker
  const pa = await pid2([factory2Addr], [0n], [evilCall], 'attack proposal');
  await (await g2.governor.connect(atk).propose([factory2Addr], [0n], [evilCall], 'attack proposal')).wait();
  await chain2.mine(PARAMS.votingDelayBlocks + 1);
  await chain2.increaseTime(PARAMS.votingDelay + 1);
  await (await g2.governor.connect(atk).castVote(pa, 1)).wait();
  // attacker tries the v1 exit: withdraw everything and sell
  await (await g2.votes.connect(atk).requestWithdraw(E(80000))).wait();
  await expectRevert(() => g2.votes.connect(atk).withdraw(), 'cooldown not elapsed');
  assert.strictEqual(await g2.token.balanceOf(atkAddr), E(20000), 'attacker capital stays locked');
  await chain2.increaseTime(PARAMS.votingPeriod + 1);
  assert.strictEqual(Number(await g2.governor.state(pa)), S.Succeeded, 'attack proposal passes while nobody else is staked');
  // defense 1: guardian veto kills it
  await (await g2.governor.connect(g2.guardian).veto(pa)).wait();
  assert.strictEqual(Number(await g2.governor.state(pa)), S.Canceled);
  await expectRevert(() => g2.governor.queue(pa), 'not succeeded');
  console.log('ok - attack: capital locked by cooldown, guardian veto kills the parked proposal');

  // defense 2: when the other stakers leave, the gate closes again.
  // Bob requests his whole stake back; the attacker's fresh 10,000
  // cannot reopen proposals on its own.
  await (await g2.votes.connect(chain2.signers[2]).requestWithdraw(E(80000))).wait();
  await g2.stake(1, '10000');
  await expectRevert(
    () => g2.governor.connect(atk).propose([factory2Addr], [0n], [evilCall], 'attack proposal 2'),
    'others stake below 2x quorum'
  );
  console.log('ok - attack: gate closes again when other stakers exit');

  // queue deadline on an honest pass: succeed, never queue, expire.
  // The deployer stakes 80,000 so the others-gate opens for the attacker.
  await g2.stake(0, '80000');
  const pc = await pid2([factory2Addr], [0n], [evilCall], 'parked proposal');
  await (await g2.governor.connect(atk).propose([factory2Addr], [0n], [evilCall], 'parked proposal')).wait();
  await chain2.mine(PARAMS.votingDelayBlocks + 1);
  await chain2.increaseTime(PARAMS.votingDelay + 1);
  await (await g2.governor.connect(atk).castVote(pc, 1)).wait();
  await (await g2.governor.connect(chain2.signers[0]).castVote(pc, 1)).wait(); // deployer's 80,000 carries quorum
  await chain2.increaseTime(PARAMS.votingPeriod + 1);
  assert.strictEqual(Number(await g2.governor.state(pc)), S.Succeeded);
  await chain2.increaseTime(PARAMS.queueDeadline + 1);
  assert.strictEqual(Number(await g2.governor.state(pc)), S.Expired, 'unqueued success expires');
  await expectRevert(() => g2.governor.queue(pc), 'not succeeded');
  console.log('ok - queue deadline: succeeded proposals cannot be parked indefinitely');

  await chain.server.close();
  await chain2.server.close();
  console.log('\nALL GOV4 TESTS PASSED');
}

main().catch((e) => { console.error(e); process.exit(1); });

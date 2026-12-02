// Governance v2 tests: the HeyResearch 2026-12-03 findings and fixes.
// Covers the unstake cooldown, snapshot at voting start, queue
// deadline, guardian veto/pause, setter floors, proposer-cancel
// limits, direct-timelock-execute state sync, and a simulation of
// the reviewed attack (buy a quorum, pass proposals while nothing
// else is staked, exit, park them for later).
//
// Run with: node test-gov2/gov2.test.js

const assert = require('node:assert');
const { ethers } = require('ethers');
const { compileGov2, expectRevert, startChain, deployGovernance, PARAMS } = require('./harness');

const E = (n) => ethers.parseEther(String(n));
const DAY = 86400;
// ProposalState: Pending 0, Active 1, Canceled 2, Defeated 3,
// Succeeded 4, Queued 5, Executed 6, Expired 7
const S = { Pending: 0, Active: 1, Canceled: 2, Defeated: 3, Succeeded: 4, Queued: 5, Executed: 6, Expired: 7 };

async function main() {
  const artifacts = compileGov2(false);
  console.log('ok - governance v2 contracts + mocks compile');
  const chain = await startChain();
  const { provider, signers, addrs, mine, increaseTime, deploy } = chain;
  const gov = await deployGovernance(chain, artifacts);
  const { token, votes, votesAddr, timelock, timelockAddr, governor, guardian } = gov;
  const deployer = signers[0];
  const alice = signers[1]; // 50,000
  const bob = signers[2];   // 30,000
  const carol = signers[3]; // 20,000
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
  const openVoting = async () => { await mine(6); await increaseTime(PARAMS.votingDelay + 1); };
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
  await gov.stake(3, '20000'); // carol stakes before snapshot
  const p1targets = [factoryAddr], p1values = [0n], p1calls = [capCall(1, 900)];
  const p1 = await pid(p1targets, p1values, p1calls, 'snapshot test');
  await (await governor.connect(alice).propose(p1targets, p1values, p1calls, 'snapshot test')).wait();
  // carol requests withdrawal BEFORE the snapshot block (creation + 5)
  await (await votes.connect(carol).requestWithdraw(E(20000))).wait();
  // bob stakes AFTER the snapshot block
  await mine(6);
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
  await (await governor.connect(guardian).pause()).wait();
  await expectRevert(() => governor.connect(alice).propose([factoryAddr], [0n], [capCall(0, 1)], 'paused propose'), 'paused');
  const p6 = await pid([factoryAddr], [0n], [capCall(0, 300)], 'pause test');
  await (await governor.connect(guardian).unpause()).wait();
  await (await governor.connect(alice).propose([factoryAddr], [0n], [capCall(0, 300)], 'pause test')).wait();
  await openVoting();
  await (await governor.connect(guardian).pause()).wait();
  await expectRevert(() => governor.connect(alice).castVote(p6, 1), 'paused');
  await (await governor.connect(guardian).unpause()).wait();
  await (await governor.connect(alice).castVote(p6, 1)).wait();
  await closeVoting();
  await (await governor.connect(guardian).pause()).wait();
  await expectRevert(() => governor.queue(p6), 'paused');
  await (await governor.connect(guardian).unpause()).wait();
  await (await governor.queue(p6)).wait();
  await increaseTime(PARAMS.minDelay + 1);
  await (await governor.connect(guardian).pause()).wait();
  await expectRevert(() => governor.execute(p6), 'paused');
  await (await governor.connect(guardian).unpause()).wait();
  await (await governor.execute(p6)).wait();
  assert.strictEqual(Number(await factory.profileCapBps(0)), 300);
  console.log('ok - guardian pause blocks propose/vote/queue/execute, unpause restores');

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

  // ================= D. HeyResearch attack simulation =================
  // Fresh deployment: ONLY the attacker stakes (a full quorum).
  const chain2 = await startChain();
  const g2 = await deployGovernance(chain2, artifacts);
  const atk = chain2.signers[1]; // alice, 50,000
  const atkAddr = chain2.addrs[1];
  const factory2 = await chain2.deploy(artifacts, 'MockFactory', chain2.signers[0]);
  const factory2Addr = await factory2.getAddress();
  const pid2 = (t, v, c, d) => g2.governor.hashProposal(t, v, c, ethers.keccak256(ethers.toUtf8Bytes(d)));
  const evilCall = factory2.interface.encodeFunctionData('setDepositsPaused', [true]);

  await g2.stake(1, '40000'); // exactly quorum, nobody else staked
  const pa = await pid2([factory2Addr], [0n], [evilCall], 'attack proposal');
  await (await g2.governor.connect(atk).propose([factory2Addr], [0n], [evilCall], 'attack proposal')).wait();
  await chain2.mine(6);
  await chain2.increaseTime(PARAMS.votingDelay + 1);
  await (await g2.governor.connect(atk).castVote(pa, 1)).wait();
  // attacker tries the v1 exit: withdraw everything and sell
  await (await g2.votes.connect(atk).requestWithdraw(E(40000))).wait();
  await expectRevert(() => g2.votes.connect(atk).withdraw(), 'cooldown not elapsed');
  assert.strictEqual(await g2.token.balanceOf(atkAddr), E(10000), 'attacker capital stays locked');
  await chain2.increaseTime(PARAMS.votingPeriod + 1);
  assert.strictEqual(Number(await g2.governor.state(pa)), S.Succeeded, 'attack proposal passes while nobody else is staked');
  // defense 1: guardian veto kills it
  await (await g2.governor.connect(g2.guardian).veto(pa)).wait();
  assert.strictEqual(Number(await g2.governor.state(pa)), S.Canceled);
  await expectRevert(() => g2.governor.queue(pa), 'not succeeded');
  console.log('ok - attack: capital locked by cooldown, guardian veto kills the parked proposal');

  // defense 2: without a veto, an unqueued success expires at the deadline
  const pb = await pid2([factory2Addr], [0n], [evilCall], 'attack proposal 2');
  // attacker must re-stake to propose again (power was withdrawn)
  await g2.stake(1, '10000');
  await (await g2.governor.connect(atk).propose([factory2Addr], [0n], [evilCall], 'attack proposal 2')).wait();
  await chain2.mine(6);
  await chain2.increaseTime(PARAMS.votingDelay + 1);
  // only 10,000 staked now: below the 40,000 quorum, so this one is defeated.
  // Re-stake the pending amount is impossible (locked), so instead verify
  // the queue-deadline path on a fresh pass with a second staker.
  await (await g2.governor.connect(atk).castVote(pb, 1)).wait();
  await chain2.increaseTime(PARAMS.votingPeriod + 1);
  assert.strictEqual(Number(await g2.governor.state(pb)), S.Defeated, 'under-quorum attack fails');

  // queue deadline on an honest pass: succeed, never queue, expire
  await g2.stake(2, '30000'); // bob joins: 10k + 30k = quorum
  const pc = await pid2([factory2Addr], [0n], [evilCall], 'parked proposal');
  await (await g2.governor.connect(atk).propose([factory2Addr], [0n], [evilCall], 'parked proposal')).wait();
  await chain2.mine(6);
  await chain2.increaseTime(PARAMS.votingDelay + 1);
  await (await g2.governor.connect(atk).castVote(pc, 1)).wait();
  await (await g2.governor.connect(chain2.signers[2]).castVote(pc, 1)).wait();
  await chain2.increaseTime(PARAMS.votingPeriod + 1);
  assert.strictEqual(Number(await g2.governor.state(pc)), S.Succeeded);
  await chain2.increaseTime(PARAMS.queueDeadline + 1);
  assert.strictEqual(Number(await g2.governor.state(pc)), S.Expired, 'unqueued success expires');
  await expectRevert(() => g2.governor.queue(pc), 'not succeeded');
  console.log('ok - queue deadline: succeeded proposals cannot be parked indefinitely');

  await chain.server.close();
  await chain2.server.close();
  console.log('\nALL GOV2 TESTS PASSED');
}

main().catch((e) => { console.error(e); process.exit(1); });

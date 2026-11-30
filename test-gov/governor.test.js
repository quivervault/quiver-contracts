// QuiverGovernor tests: proposal threshold, snapshot integrity
// (same-block and post-snapshot staking, flash-loan shape, vote
// transfer after voting), exact quorum math, voting windows, queue /
// execute / cancel paths, duplicate proposals, and governance-only
// parameter changes. Execution targets a MockFactory wired through
// the real two-step admin handover.
//
// Run with: node test-gov/governor.test.js

const assert = require('node:assert');
const { ethers } = require('ethers');
const { compileGov, expectRevert, expectRevertReason, startChain, deployGovernance, PARAMS } = require('./harness');

const E = (n) => ethers.parseEther(String(n));
const ST = { Pending: 0n, Active: 1n, Canceled: 2n, Defeated: 3n, Succeeded: 4n, Queued: 5n, Executed: 6n, Expired: 7n };
const FOR = 1, AGAINST = 0, ABSTAIN = 2;

async function main() {
  const artifacts = compileGov(false);
  console.log('ok - governance contracts + mocks compile');
  const chain = await startChain();
  const { provider, signers, addrs, deploy, increaseTime } = chain;
  const g = await deployGovernance(chain, artifacts);
  const { token, votes, timelock, timelockAddr, governor, governorAddr, stake } = g;
  const [deployer, alice, bob, carol, dave, eve, frank] = signers;
  const aliceAddr = addrs[1];

  const mockFactory = await deploy(artifacts, 'MockFactory', deployer);
  const mockAddr = await mockFactory.getAddress();

  // Stakes: alice 50k, bob 30k, carol 20k, dave 5k, eve 100.
  await stake(1, '50000');
  await stake(2, '30000');
  await stake(3, '20000');
  await stake(4, '5000');
  await stake(5, '100');
  console.log('ok - stakes placed (quorum bar is 40,000 of 1,000,000 supply)');

  let descSeq = 0;
  const call = (contract, method, args) => contract.interface.encodeFunctionData(method, args);
  async function propose(signer, targets, calldatas, values) {
    const desc = 'proposal-' + (++descSeq);
    const vals = values || targets.map(() => 0n);
    const tx = await governor.connect(signer).propose(targets, vals, calldatas, desc);
    await tx.wait();
    return governor.hashProposal(targets, vals, calldatas, ethers.keccak256(ethers.toUtf8Bytes(desc)));
  }
  async function openVoting() { await increaseTime(PARAMS.votingDelay + 1); }
  async function closeVoting() { await increaseTime(PARAMS.votingPeriod + 1); }
  async function passAndExecute(id) {
    await openVoting();
    await (await governor.connect(alice).castVote(id, FOR)).wait();
    await closeVoting();
    assert.strictEqual(await governor.state(id), ST.Succeeded, 'expected Succeeded');
    await (await governor.queue(id)).wait();
    await increaseTime(PARAMS.minDelay + 1);
    await (await governor.execute(id)).wait();
    assert.strictEqual(await governor.state(id), ST.Executed, 'expected Executed');
  }

  // --- proposal threshold: exact boundary ---
  const harmless = () => [[mockAddr], [call(mockFactory, 'setAsset', [addrs[7], true])]];
  await expectRevert(() => propose(eve, ...harmless()), 'below proposal threshold');
  // eve: 100 staked. Top up to 999: still below. Then to 1000: passes.
  await (await token.connect(deployer).transfer(addrs[5], E(899))).wait();
  await stake(5, '899');
  await expectRevert(() => propose(eve, ...harmless()), 'below proposal threshold');
  await (await token.connect(deployer).transfer(addrs[5], E(1))).wait();
  await stake(5, '1');
  const eveProposal = await propose(eve, ...harmless());
  assert.strictEqual(await governor.state(eveProposal), ST.Pending);
  console.log('ok - proposal threshold enforced exactly (999 fails, 1000 passes)');

  // --- same-block stake + propose cannot meet the threshold ---
  await (await token.connect(deployer).transfer(addrs[6], E(5000))).wait();
  await (await token.connect(frank).approve(await votes.getAddress(), E(5000))).wait();
  await provider.send('miner_stop', []);
  // Explicit gas limits skip ethers' estimateGas, which would simulate
  // against pre-stake state and throw before the tx ever queues.
  const stakeTx = await votes.connect(frank).stake(E(5000), { gasLimit: 300000 });
  const [tgt, cd] = harmless();
  const proposeTx = await governor.connect(frank).propose(tgt, [0n], cd, 'same-block attack', { gasLimit: 800000 });
  await provider.send('evm_mine', []);
  await provider.send('miner_start', []);
  const stakeRc = await stakeTx.wait();
  const proposeRc = await provider.getTransactionReceipt(proposeTx.hash);
  assert.strictEqual(stakeRc.status, 1, 'stake itself should succeed');
  assert.strictEqual(proposeRc.status, 0, 'same-block propose must revert: snapshot is the previous block');
  // One block later the same stake does count (held across a boundary).
  const frankProposal = await propose(frank, ...harmless());
  assert.ok(frankProposal > 0n);
  console.log('ok - same-block stake cannot open a proposal (flash-loan shape blocked)');

  // --- post-snapshot stake has zero weight (buy-after-open attack) ---
  const p1 = await propose(alice, ...harmless());
  await openVoting();
  // frank already staked 5k BEFORE p1 snapshot? No: frank staked before
  // p1 was created, so his 5k counts. Use a fresh buyer instead:
  await (await token.connect(deployer).transfer(addrs[7], E(200000))).wait();
  const whale = signers[7];
  await (await token.connect(whale).approve(await votes.getAddress(), E(200000))).wait();
  await (await votes.connect(whale).stake(E(200000))).wait();
  await expectRevert(() => governor.connect(whale).castVote(p1, FOR), 'no voting power');
  console.log('ok - stake placed after the snapshot carries zero weight');

  // --- double vote and vote-transfer attacks on p1 ---
  await (await governor.connect(alice).castVote(p1, FOR)).wait();
  await expectRevertReason(chain.rpcUrl, governor, aliceAddr, 'castVote', [p1, FOR], 'already voted');
  // Alice withdraws everything, sends it to frank, frank stakes more:
  // frank's snapshot weight is still only his original 5k, and alice
  // cannot vote a second time after re-staking.
  await (await votes.connect(alice).withdraw(E(50000))).wait();
  await (await token.connect(alice).transfer(addrs[6], E(50000))).wait();
  await (await token.connect(frank).approve(await votes.getAddress(), E(50000))).wait();
  await (await votes.connect(frank).stake(E(50000))).wait();
  const frankWeight = await governor.connect(frank).castVote.staticCall(p1, FOR);
  assert.strictEqual(frankWeight, E(5000), 'frank weight must be his snapshot stake only');
  await (await governor.connect(frank).castVote(p1, FOR)).wait();
  await (await votes.connect(frank).withdraw(E(50000))).wait();
  await (await token.connect(frank).transfer(aliceAddr, E(50000))).wait();
  await stake(1, '50000');
  await expectRevertReason(chain.rpcUrl, governor, aliceAddr, 'castVote', [p1, AGAINST], 'already voted');
  const p1Info = await governor.getProposal(p1);
  assert.strictEqual(p1Info.forVotes, E(55000), 'tally must be alice 50k + frank 5k, nothing moved');
  console.log('ok - double vote blocked; transfer-after-vote cannot move or duplicate weight');
  await closeVoting();

  // --- voting window edges ---
  const p2 = await propose(alice, ...harmless());
  await expectRevertReason(chain.rpcUrl, governor, addrs[2], 'castVote', [p2, FOR], 'not active');
  await openVoting();
  await expectRevertReason(chain.rpcUrl, governor, addrs[2], 'castVote', [p2, 3], 'bad support');
  await (await governor.connect(bob).castVote(p2, FOR)).wait();
  await closeVoting();
  await expectRevertReason(chain.rpcUrl, governor, addrs[3], 'castVote', [p2, FOR], 'not active');
  console.log('ok - votes only inside the window, support values checked');

  // --- quorum math, exact boundaries ---
  async function quorumCase(votesCast, expectedState, label) {
    const id = await propose(alice, ...harmless());
    await openVoting();
    for (const [signer, support] of votesCast) {
      await (await governor.connect(signer).castVote(id, support)).wait();
    }
    await closeVoting();
    assert.strictEqual(await governor.state(id), expectedState, label);
    console.log('ok - quorum case:', label);
    return id;
  }
  // 35,000 for < 40,000 quorum: defeated.
  await quorumCase([[bob, FOR], [dave, FOR]], ST.Defeated, 'for=35k below quorum 40k');
  // Exactly 40,000: carol trims stake to 4,000 for this snapshot.
  await (await votes.connect(carol).withdraw(E(16000))).wait();
  await quorumCase([[bob, FOR], [dave, FOR], [carol, FOR], [eve, FOR]], ST.Succeeded, 'for=40k exactly at quorum');
  await stake(3, '16000');
  // Abstain counts toward quorum: 30k for + 20k abstain.
  await quorumCase([[bob, FOR], [carol, ABSTAIN]], ST.Succeeded, 'abstain carries quorum');
  // Tie 50k vs 50k: defeated (for must strictly exceed against).
  await quorumCase([[bob, FOR], [carol, FOR], [alice, AGAINST]], ST.Defeated, 'tie 50k/50k defeated');
  // 51k vs 50k: succeeded.
  await quorumCase([[alice, FOR], [eve, FOR], [bob, AGAINST], [carol, AGAINST]], ST.Succeeded, '51k beats 50k');

  // --- duplicate and malformed proposals ---
  const [dt, dcd] = harmless();
  const dupId = await governor.hashProposal(dt, [0n], dcd, ethers.keccak256(ethers.toUtf8Bytes('dup')));
  await (await governor.connect(alice).propose(dt, [0n], dcd, 'dup')).wait();
  await expectRevertReason(chain.rpcUrl, governor, aliceAddr, 'propose', [dt, [0n], dcd, 'dup'], 'proposal exists');
  await expectRevertReason(chain.rpcUrl, governor, aliceAddr, 'propose', [[], [], [], 'empty'], 'empty proposal');
  await expectRevertReason(chain.rpcUrl, governor, aliceAddr, 'propose', [dt, [], dcd, 'mismatch'], 'length mismatch');
  console.log('ok - duplicate, empty, and mismatched proposals revert');

  // --- cancel paths ---
  const pCancel = await propose(alice, ...harmless());
  await expectRevertReason(chain.rpcUrl, governor, addrs[2], 'cancel', [pCancel], 'not proposer');
  await (await governor.connect(alice).cancel(pCancel)).wait();
  assert.strictEqual(await governor.state(pCancel), ST.Canceled);
  await expectRevertReason(chain.rpcUrl, governor, aliceAddr, 'cancel', [pCancel], 'already canceled');
  await openVoting();
  await expectRevertReason(chain.rpcUrl, governor, addrs[2], 'castVote', [pCancel, FOR], 'not active');
  console.log('ok - proposer cancel works, stranger cancel reverts, cancelled is final');

  // --- wiring: timelock becomes MockFactory admin via governance ---
  await (await mockFactory.proposeAdmin(timelockAddr)).wait();
  const acceptId = await propose(alice, [mockAddr], [call(mockFactory, 'acceptAdmin', [])]);
  await passAndExecute(acceptId);
  assert.strictEqual(await mockFactory.admin(), timelockAddr);
  await expectRevertReason(chain.rpcUrl, mockFactory, addrs[0], 'setAsset', [addrs[7], true], 'not admin');
  console.log('ok - admin handover executed through governance; deployer is powerless');

  // --- execution reaches admin functions; early execute blocked ---
  const capId = await propose(alice, [mockAddr], [call(mockFactory, 'setProfileCap', [2, 1234])]);
  await openVoting();
  await (await governor.connect(alice).castVote(capId, FOR)).wait();
  await closeVoting();
  await expectRevertReason(chain.rpcUrl, governor, addrs[0], 'execute', [capId], 'not queued');
  await (await governor.queue(capId)).wait();
  await expectRevertReason(chain.rpcUrl, governor, addrs[0], 'execute', [capId], 'timelock not elapsed');
  await increaseTime(PARAMS.minDelay + 1);
  await (await governor.execute(capId)).wait();
  assert.strictEqual(await mockFactory.profileCapBps(2), 1234n);
  await expectRevertReason(chain.rpcUrl, governor, addrs[0], 'execute', [capId], 'not queued');
  await expectRevertReason(chain.rpcUrl, governor, aliceAddr, 'cancel', [capId], 'already executed');
  console.log('ok - queued execution enforces the delay, lands once, then is final');

  // --- queued cancel removes the timelock operation ---
  const qCancelId = await propose(alice, [mockAddr], [call(mockFactory, 'setProfileCap', [3, 4321])]);
  await openVoting();
  await (await governor.connect(alice).castVote(qCancelId, FOR)).wait();
  await closeVoting();
  await (await governor.queue(qCancelId)).wait();
  const opId = await timelock.hashOperation([mockAddr], [0n], [call(mockFactory, 'setProfileCap', [3, 4321])], ethers.zeroPadValue(ethers.toBeHex(qCancelId), 32));
  assert.strictEqual(await timelock.isScheduled(opId), true);
  await (await governor.connect(alice).cancel(qCancelId)).wait();
  assert.strictEqual(await timelock.isScheduled(opId), false);
  await increaseTime(PARAMS.minDelay + 1);
  await expectRevertReason(chain.rpcUrl, governor, addrs[0], 'execute', [qCancelId], 'not queued');
  assert.strictEqual(await mockFactory.profileCapBps(3), 0n);
  console.log('ok - cancelling a queued proposal removes its timelock operation');

  // --- expiry: queued but never executed inside the grace window ---
  const expId = await propose(alice, [mockAddr], [call(mockFactory, 'setProfileCap', [4, 999])]);
  await openVoting();
  await (await governor.connect(alice).castVote(expId, FOR)).wait();
  await closeVoting();
  await (await governor.queue(expId)).wait();
  await increaseTime(PARAMS.minDelay + PARAMS.gracePeriod + 1);
  assert.strictEqual(await governor.state(expId), ST.Expired);
  await expectRevertReason(chain.rpcUrl, governor, addrs[0], 'execute', [expId], 'not queued');
  console.log('ok - proposals expire after the grace window and cannot execute');

  // --- parameters change only through governance ---
  await expectRevertReason(chain.rpcUrl, governor, addrs[0], 'setQuorumBps', [500], 'not governance');
  await expectRevertReason(chain.rpcUrl, governor, aliceAddr, 'setProposalThreshold', [1], 'not governance');
  const paramId = await propose(alice, [governorAddr], [call(governor, 'setQuorumBps', [500])]);
  await passAndExecute(paramId);
  assert.strictEqual(await governor.quorumBps(), 500n);
  const afterParam = await propose(alice, ...harmless());
  const info = await governor.getProposal(afterParam);
  assert.strictEqual(info.quorumVotes, E(50000), 'new proposals must use the new quorum (5% of 1M)');
  assert.strictEqual(info.snapshotBlock > 0n, true);
  console.log('ok - parameter setters reject EOAs and work via governance; quorum applies forward only');

  console.log('\nALL GOVERNOR TESTS PASSED');
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });

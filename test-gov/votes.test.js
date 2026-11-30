// QuivVotes unit tests: staking accounting, checkpoint history and
// binary search, same-block coalescing, and the adversarial cases a
// reviewer would probe (fee-on-transfer crediting, reentrant payout,
// reading weights from blocks that are not final yet).
//
// Run with: node test-gov/votes.test.js

const assert = require('node:assert');
const { ethers } = require('ethers');
const { compileGov, expectRevert, startChain, deployGovernance } = require('./harness');

const E = (n) => ethers.parseEther(String(n));

async function main() {
  const artifacts = compileGov(false);
  console.log('ok - governance contracts + mocks compile');
  const chain = await startChain();
  const { provider, signers, addrs, mine } = chain;
  const { token, votes, votesAddr, stake } = await deployGovernance(chain, artifacts);
  const alice = signers[1];
  const bob = signers[2];
  const aliceAddr = addrs[1];
  const bobAddr = addrs[2];

  // --- basic stake / withdraw accounting ---
  await stake(1, '10000');
  assert.strictEqual(await votes.stakedBalance(aliceAddr), E(10000));
  assert.strictEqual(await votes.getVotes(aliceAddr), E(10000));
  assert.strictEqual(await votes.totalStaked(), E(10000));
  assert.strictEqual(await token.balanceOf(votesAddr), E(10000));
  console.log('ok - stake credits 1:1 and moves tokens into the wrapper');

  await expectRevert(() => votes.connect(alice).stake(0), 'zero amount');
  await expectRevert(() => votes.connect(alice).withdraw(0), 'zero amount');
  await expectRevert(() => votes.connect(alice).withdraw(E(10001)), 'exceeds stake');
  console.log('ok - zero amounts and over-withdrawal revert');

  await (await votes.connect(alice).withdraw(E(4000))).wait();
  assert.strictEqual(await votes.stakedBalance(aliceAddr), E(6000));
  assert.strictEqual(await token.balanceOf(aliceAddr), E(44000));
  console.log('ok - partial withdraw returns tokens and reduces stake');

  // --- checkpoint history + binary search ---
  // Build a multi-checkpoint history for bob, remembering block numbers.
  const marks = [];
  const stakeAndMark = async (amount) => {
    const rc = await stake(2, amount);
    marks.push({ block: rc.blockNumber, total: await votes.stakedBalance(bobAddr) });
  };
  await stakeAndMark('1000'); // bob: 1000
  await stakeAndMark('2000'); // bob: 3000
  await mine(); await mine(); // empty blocks in between
  await stakeAndMark('3000'); // bob: 6000
  const wd = await (await votes.connect(bob).withdraw(E(2500))).wait(); // bob: 3500
  marks.push({ block: wd.blockNumber, total: E(3500) });
  await mine();
  for (const m of marks) {
    assert.strictEqual(await votes.getPastVotes(bobAddr, m.block), m.total, 'past votes at block ' + m.block);
  }
  // Between checkpoints, the earlier value holds.
  assert.strictEqual(await votes.getPastVotes(bobAddr, marks[1].block + 1), E(3000));
  // Before the first checkpoint, zero.
  assert.strictEqual(await votes.getPastVotes(bobAddr, marks[0].block - 1), 0n);
  // Total supply checkpoints track alice 6000 + bob history.
  assert.strictEqual(await votes.getPastTotalSupply(marks[3].block), E(6000) + E(3500));
  console.log('ok - checkpoint history, gaps, and totals read back exactly');

  // --- non-final blocks cannot be read as history ---
  const nowBlock = await provider.getBlockNumber();
  await expectRevert(() => votes.getPastVotes(bobAddr, nowBlock), 'block not yet mined');
  await expectRevert(() => votes.getPastVotes(bobAddr, nowBlock + 5), 'block not yet mined');
  await expectRevert(() => votes.getPastTotalSupply(nowBlock), 'block not yet mined');
  console.log('ok - current/future block reads revert');

  // --- same-block changes coalesce into one checkpoint ---
  const before = await votes.numCheckpoints(aliceAddr);
  await (await token.connect(alice).approve(votesAddr, E(100000))).wait();
  await provider.send('miner_stop', []);
  const t1 = await votes.connect(alice).stake(E(100));
  const t2 = await votes.connect(alice).stake(E(200));
  await provider.send('evm_mine', []);
  await provider.send('miner_start', []);
  await t1.wait(); await t2.wait();
  const after = await votes.numCheckpoints(aliceAddr);
  assert.strictEqual(after - before, 1n, 'two same-block stakes must coalesce into one checkpoint');
  assert.strictEqual(await votes.stakedBalance(aliceAddr), E(6300));
  console.log('ok - same-block stakes coalesce into a single checkpoint');

  // --- fee-on-transfer: credited amount is the balance delta ---
  await (await token.setFeeBps(1000)).wait(); // 10% fee on transferFrom
  const aliceStakeBefore = await votes.stakedBalance(aliceAddr);
  const rc = await stake(1, '1000');
  assert.strictEqual(await votes.stakedBalance(aliceAddr), aliceStakeBefore + E(900), 'fee token must credit only what arrived');
  assert.strictEqual(await token.balanceOf(votesAddr), await votes.totalStaked(), 'wrapper holdings must equal total staked');
  await (await token.setFeeBps(0)).wait();
  console.log('ok - fee-on-transfer token credits only the received delta');

  // --- reentrant payout cannot double-pay ---
  const withdrawData = votes.interface.encodeFunctionData('withdraw', [E(1)]);
  await (await token.armReenter(votesAddr, withdrawData)).wait();
  const balBefore = await token.balanceOf(aliceAddr);
  await (await votes.connect(alice).withdraw(E(500))).wait();
  assert.strictEqual(await token.lastReenterOk(), false, 're-entrant withdraw must fail');
  assert.strictEqual(await token.balanceOf(aliceAddr), balBefore + E(500), 'exactly one payout');
  console.log('ok - reentrant withdraw during payout fails, single payout only');

  // --- no admin surface exists to seize stakes ---
  assert.strictEqual(votes.interface.getFunction('pause'), null);
  assert.strictEqual(votes.interface.getFunction('setToken'), null);
  assert.strictEqual(await votes.token(), await token.getAddress());
  console.log('ok - wrapper has no pause/admin/token-swap surface');

  console.log('\nALL VOTES TESTS PASSED');
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });

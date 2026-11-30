// QuiverTimelock unit tests, using a standalone timelock whose
// proposer is an EOA so schedule/cancel paths can be exercised
// directly. Covers: bootstrap one-time semantics and deployer
// powerlessness afterwards, eta floor, execution window, batch
// atomicity, re-entrant execution targets, and self-only config.
//
// Run with: node test-gov/timelock.test.js

const assert = require('node:assert');
const { ethers } = require('ethers');
const { compileGov, expectRevert, expectRevertReason, startChain, PARAMS } = require('./harness');

const SALT = ethers.id('test-salt');

async function main() {
  const artifacts = compileGov(false);
  console.log('ok - governance contracts + mocks compile');
  const chain = await startChain();
  const { signers, addrs, deploy, increaseTime } = chain;
  const [deployer, proposer, stranger] = signers;

  const timelock = await deploy(artifacts, 'QuiverTimelock', deployer, PARAMS.minDelay, PARAMS.gracePeriod);
  const timelockAddr = await timelock.getAddress();
  const mockFactory = await deploy(artifacts, 'MockFactory', deployer);
  const mockAddr = await mockFactory.getAddress();
  // Make the timelock the mock admin so scheduled calls can succeed.
  await (await mockFactory.proposeAdmin(timelockAddr)).wait();
  // acceptAdmin must be called by the timelock; route it through a
  // scheduled operation after bootstrap below.

  // --- bootstrap semantics ---
  await expectRevert(() => timelock.connect(stranger).bootstrap(addrs[1]), 'not admin');
  await expectRevert(() => timelock.bootstrap(ethers.ZeroAddress), 'zero governor');
  await (await timelock.bootstrap(addrs[1])).wait(); // proposer = signers[1]
  assert.strictEqual(await timelock.proposer(), addrs[1]);
  assert.strictEqual(await timelock.admin(), timelockAddr, 'admin must become the timelock itself');
  await expectRevert(() => timelock.bootstrap(addrs[2]), 'already bootstrapped');
  console.log('ok - bootstrap is one-time and hands admin to the timelock itself');

  // Deployer has no residual power after bootstrap.
  const setAsset = mockFactory.interface.encodeFunctionData('setAsset', [addrs[7], true]);
  await expectRevert(
    () => timelock.connect(deployer).schedule([mockAddr], [0n], [setAsset], SALT, 9999999999),
    'not proposer'
  );
  await expectRevert(() => timelock.connect(deployer).updateDelay(1), 'not self');
  await expectRevert(() => timelock.connect(deployer).setProposer(addrs[0]), 'not self');
  console.log('ok - deployer cannot schedule, retune, or replace the proposer after bootstrap');

  // Raw RPC read: ethers may serve a cached latest block, which would
  // make eta math stale after evm_increaseTime jumps.
  const now = async () => {
    const blk = await chain.provider.send('eth_getBlockByNumber', ['latest', false]);
    return parseInt(blk.timestamp, 16);
  };
  const schedule = async (targets, calldatas, salt, eta) =>
    timelock.connect(proposer).schedule(targets, targets.map(() => 0n), calldatas, salt, eta);

  // --- eta floor and duplicate scheduling ---
  const tooSoon = (await now()) + PARAMS.minDelay - 10;
  await expectRevert(() => schedule([mockAddr], [setAsset], SALT, tooSoon), 'eta too soon');
  const acceptData = mockFactory.interface.encodeFunctionData('acceptAdmin', []);
  const eta1 = (await now()) + PARAMS.minDelay + 5;
  await (await schedule([mockAddr], [acceptData], SALT, eta1)).wait();
  const op1 = await timelock.hashOperation([mockAddr], [0n], [acceptData], SALT);
  assert.strictEqual(await timelock.isScheduled(op1), true);
  await expectRevert(() => schedule([mockAddr], [acceptData], SALT, eta1 + 100), 'already scheduled');
  console.log('ok - eta floor enforced; duplicate operations rejected');

  // --- execution window: too early, then on time ---
  await expectRevert(() => timelock.executeBatch([mockAddr], [0n], [acceptData], SALT), 'timelock not elapsed');
  await increaseTime(PARAMS.minDelay + 10);
  await (await timelock.connect(stranger).executeBatch([mockAddr], [0n], [acceptData], SALT)).wait();
  assert.strictEqual(await mockFactory.admin(), timelockAddr);
  assert.strictEqual(await timelock.isExecuted(op1), true);
  await expectRevert(() => timelock.executeBatch([mockAddr], [0n], [acceptData], SALT), 'not scheduled');
  console.log('ok - anyone may execute a matured operation; it runs exactly once');

  // --- batch atomicity: one failing call reverts everything ---
  const callsBefore = await mockFactory.adminCallCount();
  const revertData = mockFactory.interface.encodeFunctionData('alwaysReverts', []);
  const eta2 = (await now()) + PARAMS.minDelay + 5;
  await (await schedule([mockAddr, mockAddr], [setAsset, revertData], ethers.id('atomic'), eta2)).wait();
  const op2 = await timelock.hashOperation([mockAddr, mockAddr], [0n, 0n], [setAsset, revertData], ethers.id('atomic'));
  await increaseTime(PARAMS.minDelay + 10);
  await expectRevert(
    () => timelock.executeBatch([mockAddr, mockAddr], [0n, 0n], [setAsset, revertData], ethers.id('atomic')),
    'call failed'
  );
  assert.strictEqual(await mockFactory.adminCallCount(), callsBefore, 'no partial execution');
  assert.strictEqual(await timelock.isScheduled(op2), true, 'failed batch stays scheduled, not half-done');
  console.log('ok - batches are atomic; a failing call leaves no partial state');

  // --- cancel paths ---
  await expectRevert(() => timelock.connect(stranger).cancel(op2), 'not proposer');
  await (await timelock.connect(proposer).cancel(op2)).wait();
  assert.strictEqual(await timelock.isScheduled(op2), false);
  await expectRevertReason(chain.rpcUrl, timelock, addrs[0], 'executeBatch',
    [[mockAddr, mockAddr], [0n, 0n], [setAsset, revertData], ethers.id('atomic')], 'not scheduled');
  await expectRevertReason(chain.rpcUrl, timelock, addrs[1], 'cancel', [op2], 'not scheduled');
  console.log('ok - proposer cancel removes the operation; strangers cannot cancel');

  // --- expiry: execute after eta + grace reverts ---
  const eta3 = (await now()) + PARAMS.minDelay + 5;
  await (await schedule([mockAddr], [setAsset], ethers.id('expire'), eta3)).wait();
  await increaseTime(PARAMS.minDelay + PARAMS.gracePeriod + 60);
  await expectRevertReason(chain.rpcUrl, timelock, addrs[0], 'executeBatch',
    [[mockAddr], [0n], [setAsset], ethers.id('expire')], 'operation expired');
  console.log('ok - operations expire after the grace window');

  // --- re-entrant target cannot re-execute or schedule mid-flight ---
  const reentrant = await deploy(artifacts, 'ReentrantTarget', deployer);
  const reAddr = await reentrant.getAddress();
  const pokeData = reentrant.interface.encodeFunctionData('poke', []);
  const eta4 = (await now()) + PARAMS.minDelay + 5;
  await (await schedule([reAddr], [pokeData], ethers.id('reenter'), eta4)).wait();
  const reenterCall = timelock.interface.encodeFunctionData('executeBatch', [[reAddr], [0n], [pokeData], ethers.id('reenter')]);
  await (await reentrant.arm(timelockAddr, reenterCall)).wait();
  await increaseTime(PARAMS.minDelay + 10);
  await (await timelock.executeBatch([reAddr], [0n], [pokeData], ethers.id('reenter'))).wait();
  assert.strictEqual(await reentrant.callCount(), 1n, 'target called exactly once');
  assert.strictEqual(await reentrant.reenterSucceeded(), false, 're-entrant execute must fail');
  console.log('ok - re-entrant execution target cannot double-run an operation');

  // --- config changes only from the timelock itself (via an operation) ---
  const delayData = timelock.interface.encodeFunctionData('updateDelay', [1234]);
  const eta5 = (await now()) + PARAMS.minDelay + 5;
  await (await schedule([timelockAddr], [delayData], ethers.id('delay'), eta5)).wait();
  await increaseTime(PARAMS.minDelay + 10);
  await (await timelock.executeBatch([timelockAddr], [0n], [delayData], ethers.id('delay'))).wait();
  assert.strictEqual(await timelock.minDelay(), 1234n);
  console.log('ok - minDelay changes only through a scheduled self-call');

  console.log('\nALL TIMELOCK TESTS PASSED');
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });

// Integration tests: governance wired to the REAL v6 QuiverVaultFactory
// and a live QuiverVault with user principal inside. Proves the three
// properties that matter most for the wiring decision:
//   1. The timelock can become factory admin through governance itself
//      (two-step proposeAdmin / acceptAdmin), after which the old
//      admin EOA has no factory power left.
//   2. Governance can use admin powers (pause deposits, propose and
//      execute profile caps, rotate the executor) but can NEVER touch
//      user vault principal: vault withdrawals are owner-only and a
//      governance attempt to withdraw reverts atomically.
//   3. The factory's own 2-day timelocks still bind governance:
//      proposeExecutor via governance does not make executeExecutor
//      instant.
//
// Run with: node test-gov/integration.test.js

const assert = require('node:assert');
const { ethers } = require('ethers');
const { compileGov, expectRevert, expectRevertReason, startChain, deployGovernance, PARAMS } = require('./harness');

const E = (n) => ethers.parseEther(String(n));
const ETH = ethers.ZeroAddress;
const DAY = 24 * 3600;

async function main() {
  const artifacts = compileGov(true);
  console.log('ok - governance + real v6 factory/vault compile together');
  const chain = await startChain();
  const { provider, signers, addrs, deploy, increaseTime } = chain;
  const [deployer, alice, bob, user, newExecutor] = signers;
  const userAddr = addrs[3];

  // Real v6 factory: admin = deployer, executor = signers[6].
  const factory = await deploy(artifacts, 'QuiverVaultFactory', deployer, addrs[6], ETH, ETH, ETH);
  const factoryAddr = await factory.getAddress();
  assert.strictEqual(await factory.admin(), addrs[0]);

  // A user vault with 1 ETH of principal.
  await (await factory.connect(user).createVault(1)).wait();
  const vaultAddr = await factory.vaultsOf(userAddr, 0);
  const vault = new ethers.Contract(vaultAddr, artifacts.QuiverVault.abi, user);
  await (await vault.depositETH({ value: E(1) })).wait();
  assert.strictEqual(await provider.getBalance(vaultAddr), E(1));
  console.log('ok - real v6 factory live, user vault holds 1 ETH');

  // Governance stack + stakes (alice alone clears the 40k quorum).
  const g = await deployGovernance(chain, artifacts);
  const { timelock, timelockAddr, governor, stake } = g;
  await stake(1, '50000');
  await stake(2, '30000');

  let seq = 0;
  const call = (contract, method, args) => contract.interface.encodeFunctionData(method, args);
  async function govern(targets, calldatas) {
    const desc = 'integration-' + (++seq);
    const vals = targets.map(() => 0n);
    await (await governor.connect(alice).propose(targets, vals, calldatas, desc)).wait();
    const id = await governor.hashProposal(targets, vals, calldatas, ethers.keccak256(ethers.toUtf8Bytes(desc)));
    await increaseTime(PARAMS.votingDelay + 1);
    await (await governor.connect(alice).castVote(id, 1)).wait();
    await increaseTime(PARAMS.votingPeriod + 1);
    await (await governor.queue(id)).wait();
    await increaseTime(PARAMS.minDelay + 1);
    return id;
  }
  async function governAndExecute(targets, calldatas) {
    const id = await govern(targets, calldatas);
    await (await governor.execute(id)).wait();
    return id;
  }

  // --- 1. Wiring: timelock becomes factory admin through governance ---
  await (await factory.proposeAdmin(timelockAddr)).wait();
  await governAndExecute([factoryAddr], [call(factory, 'acceptAdmin', [])]);
  assert.strictEqual(await factory.admin(), timelockAddr, 'timelock must be factory admin now');
  await expectRevertReason(chain.rpcUrl, factory, addrs[0], 'setAsset', [addrs[7], true], 'not admin');
  await expectRevertReason(chain.rpcUrl, factory, addrs[0], 'proposeAdmin', [addrs[0]], 'not admin');
  console.log('ok - timelock is factory admin; old admin EOA has no factory power');

  // --- 2a. Governance admin power works: pause deposits on the vault ---
  await governAndExecute([factoryAddr], [call(factory, 'setVaultDepositsPaused', [vaultAddr, true])]);
  await expectRevert(() => vault.depositETH({ value: E('0.1') }));
  // Withdrawals never pause: the owner still exits freely.
  await (await vault.withdraw(ETH, E('0.4'))).wait();
  assert.strictEqual(await provider.getBalance(vaultAddr), E('0.6'));
  console.log('ok - governance can pause deposits; owner withdrawal stays open');

  // --- 2b. Governance cannot touch user principal ---
  const stealId = await govern([vaultAddr], [call(vault, 'withdraw', [ETH, E('0.6')])]);
  await expectRevertReason(chain.rpcUrl, governor, addrs[0], 'execute', [stealId], 'call failed');
  assert.strictEqual(await provider.getBalance(vaultAddr), E('0.6'), 'principal must be untouched');
  // Direct attempt from the timelock address itself also fails: the
  // vault only obeys its owner.
  await expectRevertReason(chain.rpcUrl, vault, timelockAddr, 'withdraw', [ETH, E('0.6')], 'not owner');
  await expectRevertReason(chain.rpcUrl, vault, timelockAddr, 'claimYield', [ETH], 'not owner');
  console.log('ok - governance has no path to user vault principal (owner-only by construction)');

  // --- 3. Factory timelocks still bind governance ---
  await governAndExecute([factoryAddr], [call(factory, 'proposeExecutor', [addrs[4]])]);
  assert.strictEqual(await factory.pendingExecutor(), addrs[4]);
  // Immediate rotation attempt through governance must hit the factory
  // timelock: propose and execute are separate governance proposals,
  // and the factory refuses until its own 2 days pass.
  const earlyId = await govern([factoryAddr], [call(factory, 'executeExecutor', [])]);
  await expectRevertReason(chain.rpcUrl, governor, addrs[0], 'execute', [earlyId], 'call failed');
  assert.strictEqual(await factory.executor(), addrs[6], 'executor must not rotate early');
  await increaseTime(2 * DAY + 1);
  const rotateId = await govern([factoryAddr], [call(factory, 'executeExecutor', [])]);
  await (await governor.execute(rotateId)).wait();
  assert.strictEqual(await factory.executor(), addrs[4]);
  console.log('ok - executor rotation through governance still waits out the factory 2-day timelock');

  // --- Profile cap change through governance (mirrors the live cap) ---
  await governAndExecute([factoryAddr], [call(factory, 'proposeProfileCap', [1, 2000])]);
  assert.strictEqual(await factory.pendingProfileCapBps(1), 2000n);
  const earlyCapId = await govern([factoryAddr], [call(factory, 'executeProfileCap', [1])]);
  await expectRevertReason(chain.rpcUrl, governor, addrs[0], 'execute', [earlyCapId], 'call failed');
  await increaseTime(2 * DAY + 1);
  const capId = await govern([factoryAddr], [call(factory, 'executeProfileCap', [1])]);
  await (await governor.execute(capId)).wait();
  assert.strictEqual(await factory.profileCapBps(1), 2000n);
  console.log('ok - profile cap change through governance respects the factory timelock end to end');

  // --- Strategy approval surface: governance proposes, factory gates ---
  const strategy = await deploy(artifacts, 'MockFactory', deployer); // any contract as stand-in
  const strategyAddr = await strategy.getAddress();
  await governAndExecute([factoryAddr], [call(factory, 'proposeStrategy', [strategyAddr])]);
  const earlyStratId = await govern([factoryAddr], [call(factory, 'executeStrategyApproval', [strategyAddr])]);
  await expectRevertReason(chain.rpcUrl, governor, addrs[0], 'execute', [earlyStratId], 'call failed');
  assert.strictEqual(await factory.approvedStrategy(strategyAddr), false);
  await increaseTime(2 * DAY + 1);
  const stratId = await govern([factoryAddr], [call(factory, 'executeStrategyApproval', [strategyAddr])]);
  await (await governor.execute(stratId)).wait();
  assert.strictEqual(await factory.approvedStrategy(strategyAddr), true);
  // Revocation is instant by factory design and governance can use it.
  await governAndExecute([factoryAddr], [call(factory, 'revokeStrategy', [strategyAddr])]);
  assert.strictEqual(await factory.approvedStrategy(strategyAddr), false);
  console.log('ok - strategy approval/revocation through governance keep factory semantics');

  // --- The user vault is still whole and owner-controlled ---
  await (await vault.withdraw(ETH, E('0.6'))).wait();
  assert.strictEqual(await provider.getBalance(vaultAddr), 0n);
  console.log('ok - owner withdrew the full remaining principal at the end');

  console.log('\nALL INTEGRATION TESTS PASSED');
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });

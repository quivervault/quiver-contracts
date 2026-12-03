// Shared harness for the governance v4 suites: compiles contracts-gov4
// (plus mocks, and optionally the live v6 sources) with the same solc
// settings as compile-v7.js, then serves ganache over HTTP so revert
// reasons survive the round trip, mirroring test-gov.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const solc = require('solc');
const ganache = require('ganache');
const { ethers } = require('ethers');

const GOV_FILES = ['QuivVotes.sol', 'QuiverTimelock.sol', 'QuiverGovernor.sol'];
const MOCK_FILES = ['mocks/MockERC20.sol', 'mocks/MockFactory.sol', 'mocks/ReentrantTarget.sol'];

function compileGov3(extraV6) {
  const sources = {};
  for (const f of [...GOV_FILES, ...MOCK_FILES]) {
    sources[f] = { content: fs.readFileSync(path.join(__dirname, '..', 'contracts-gov4', f), 'utf8') };
  }
  if (extraV6) {
    for (const f of ['QuiverVault.sol', 'QuiverVaultFactory.sol']) {
      sources[f] = { content: fs.readFileSync(path.join(__dirname, '..', 'contracts-v6', f), 'utf8') };
    }
  }
  const input = {
    language: 'Solidity',
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
      evmVersion: 'shanghai',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  assert.strictEqual(errors.length, 0, 'compile errors: ' + JSON.stringify(errors));
  const artifacts = {};
  for (const contracts of Object.values(out.contracts)) {
    for (const [name, c] of Object.entries(contracts)) {
      artifacts[name] = { abi: c.abi, bytecode: c.evm.bytecode.object };
    }
  }
  return artifacts;
}

// Last contract call sent through a wrapped signer, for revert-reason
// replay. Ganache's eth_estimateGas gets poisoned after a time-gated
// revert (later estimates keep reverting even after time advances),
// and on-chain revert errors from ethers do not always carry the
// reason string. eth_call replay is not affected, so expectRevert
// falls back to it when the reason is missing from the error.
const lastTx = { current: null, rpcUrl: null };

async function expectRevert(thunk, needle) {
  try {
    const r = await thunk();
    if (r && typeof r.wait === 'function') await r.wait();
  } catch (e) {
    let extra = '';
    try { extra = JSON.stringify(e); } catch (_) { /* circular error objects */ }
    let text = [e && e.message, e && e.reason, e && e.shortMessage, extra].join(' ');
    if (needle && !text.includes(needle) && lastTx.current && lastTx.rpcUrl) {
      try {
        const res = await fetch(lastTx.rpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [lastTx.current, 'latest'] }),
        });
        const j = await res.json();
        if (j.error) text += ' ' + JSON.stringify(j.error);
      } catch (_) { /* replay is best-effort */ }
    }
    if (needle) assert.ok(text.includes(needle), 'revert should mention "' + needle + '", got: ' + text.slice(0, 300));
    return;
  }
  assert.fail('expected revert' + (needle ? ' ("' + needle + '")' : '') + ' but the call succeeded');
}

async function startChain() {
  const server = ganache.server({ logging: { quiet: true } });
  await server.listen(0);
  const rpcUrl = 'http://127.0.0.1:' + server.address().port;
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const signers = [];
  for (let i = 0; i < 8; i++) signers.push(await provider.getSigner(i));
  // Send every tx with a fixed generous gas limit and record it for
  // revert-reason replay. estimateGas is unusable here: it under-
  // estimates fresh-block checkpoint pushes (out-of-gas at exactly
  // the estimate) and gets poisoned after time-gated reverts.
  lastTx.rpcUrl = rpcUrl;
  for (const s of signers) {
    const orig = s.sendTransaction.bind(s);
    const from = await s.getAddress();
    s.sendTransaction = async (tx) => {
      if (!tx.gasLimit) tx.gasLimit = 8000000n;
      if (tx.to && tx.data) lastTx.current = { from, to: tx.to, data: tx.data };
      return orig(tx);
    };
  }
  const addrs = [];
  for (const s of signers) addrs.push(await s.getAddress());
  const deploy = async (artifacts, name, signer, ...args) => {
    const f = new ethers.ContractFactory(artifacts[name].abi, artifacts[name].bytecode, signer);
    const c = await f.deploy(...args);
    await c.waitForDeployment();
    return c;
  };
  const increaseTime = async (seconds) => {
    await provider.send('evm_increaseTime', [seconds]);
    await provider.send('evm_mine', []);
  };
  const mine = async (n = 1) => {
    // Sequential: concurrent evm_mine calls collapse on ganache
    // (3601 parallel calls mined only ~20 blocks in testing).
    for (let i = 0; i < n; i++) await provider.send('evm_mine', []);
  };
  return { server, rpcUrl, provider, signers, addrs, deploy, increaseTime, mine };
}

// Governance v3 parameters. Seconds-based values are production-scale
// (the contracts enforce floors); ganache time travel keeps suites
// fast. votingDelayBlocks is small so tests only mine a few blocks;
// production uses 7200 (~1 day at 12s blocks).
const PARAMS = {
  proposalThreshold: ethers.parseEther('1000'), // 1,000 QUIV
  quorumBps: 400, // 4% of token total supply
  votingDelay: 86400, // 1 day
  votingDelayBlocks: 3600, // v3 constructor floor; production 7200
  votingPeriod: 259200, // 3 days
  queueDeadline: 604800, // 7 days
  minDelay: 172800, // 2 days
  gracePeriod: 1209600, // 14 days
  unstakeCooldown: 604800, // 7 days
};

// Deploy token + votes + timelock + governor, bootstrap the timelock,
// and fund accounts. Token total supply: 1,000,000 QUIV, so the quorum
// bar at 400 bps is exactly 40,000 QUIV. Guardian = signers[7].
async function deployGovernance(chain, artifacts, opts = {}) {
  const { signers, addrs, deploy } = chain;
  const deployer = signers[0];
  const guardian = signers[7];
  const guardianAddr = addrs[7];
  const token = await deploy(artifacts, 'MockERC20', deployer);
  const tokenAddr = await token.getAddress();
  const votes = await deploy(artifacts, 'QuivVotes', deployer, tokenAddr, PARAMS.unstakeCooldown);
  const votesAddr = await votes.getAddress();
  const timelock = await deploy(artifacts, 'QuiverTimelock', deployer, PARAMS.minDelay, PARAMS.gracePeriod);
  const timelockAddr = await timelock.getAddress();
  const governor = await deploy(
    artifacts, 'QuiverGovernor', deployer,
    votesAddr, tokenAddr, timelockAddr, guardianAddr,
    PARAMS.proposalThreshold, PARAMS.quorumBps, PARAMS.votingDelay,
    PARAMS.votingDelayBlocks, PARAMS.votingPeriod, PARAMS.queueDeadline
  );
  const governorAddr = await governor.getAddress();
  await (await timelock.bootstrap(governorAddr)).wait();

  const funding = opts.funding || {
    1: '50000', // alice
    2: '30000', // bob
    3: '30000', // carol (30k so alice+carol = 80k = 2x quorum at propose time)
    4: '5000', // dave
    5: '100', // eve (small holder)
  };
  let minted = 0n;
  for (const [idx, amount] of Object.entries(funding)) {
    const wei = ethers.parseEther(amount);
    await (await token.mint(addrs[Number(idx)], wei)).wait();
    minted += wei;
  }
  const total = ethers.parseEther('1000000');
  if (minted < total) await (await token.mint(addrs[0], total - minted)).wait();

  const stake = async (signerIdx, amountTokens) => {
    const signer = signers[signerIdx];
    const wei = ethers.parseEther(amountTokens);
    await (await token.connect(signer).approve(votesAddr, wei)).wait();
    const tx = await votes.connect(signer).stake(wei);
    return tx.wait();
  };

  return { token, tokenAddr, votes, votesAddr, timelock, timelockAddr, governor, governorAddr, guardian, guardianAddr, stake };
}

module.exports = { compileGov3, expectRevert, startChain, deployGovernance, PARAMS };

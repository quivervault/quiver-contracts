// Shared harness for the governance suites: compiles contracts-gov
// (plus mocks, and optionally the live v6 sources) with the same solc
// settings as compile-v7.js, then serves ganache over HTTP so revert
// reasons survive the round trip, mirroring test-v7.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const solc = require('solc');
const ganache = require('ganache');
const { ethers } = require('ethers');

const GOV_FILES = ['QuivVotes.sol', 'QuiverTimelock.sol', 'QuiverGovernor.sol'];
const MOCK_FILES = ['mocks/MockERC20.sol', 'mocks/MockFactory.sol', 'mocks/ReentrantTarget.sol'];

function compileGov(extraV6) {
  const sources = {};
  for (const f of [...GOV_FILES, ...MOCK_FILES]) {
    sources[f] = { content: fs.readFileSync(path.join(__dirname, '..', 'contracts-gov', f), 'utf8') };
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

async function expectRevert(thunk, needle) {
  try {
    const r = await thunk();
    // ethers may send a tx whose estimateGas passed but which reverts
    // on-chain; waiting surfaces that revert too.
    if (r && typeof r.wait === 'function') await r.wait();
  } catch (e) {
    let extra = '';
    try { extra = JSON.stringify(e); } catch (_) { /* circular error objects */ }
    const text = [e && e.message, e && e.reason, e && e.shortMessage, extra].join(' ');
    if (needle) assert.ok(text.includes(needle), 'revert should mention "' + needle + '", got: ' + text.slice(0, 300));
    return;
  }
  assert.fail('expected revert' + (needle ? ' ("' + needle + '")' : '') + ' but the call succeeded');
}

// Reason-checked revert probe over a raw JSON-RPC eth_call.
async function expectRevertReason(rpcUrl, contract, from, method, args, needle) {
  const tx = { from, to: await contract.getAddress(), data: contract.interface.encodeFunctionData(method, args) };
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [tx, 'latest'] }),
  });
  const j = await res.json();
  assert.ok(j.error, method + ' should revert but the call succeeded');
  const text = JSON.stringify(j.error);
  assert.ok(text.includes(needle), 'revert should mention "' + needle + '", got: ' + text.slice(0, 300));
}

async function startChain() {
  const server = ganache.server({ logging: { quiet: true } });
  await server.listen(0);
  const rpcUrl = 'http://127.0.0.1:' + server.address().port;
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const signers = [];
  for (let i = 0; i < 8; i++) signers.push(await provider.getSigner(i));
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
  const mine = async () => provider.send('evm_mine', []);
  return { server, rpcUrl, provider, signers, addrs, deploy, increaseTime, mine };
}

// Test-scale governance parameters. Production defaults live in
// DESIGN.md; these are deliberately tiny so suites run in seconds.
const PARAMS = {
  proposalThreshold: ethers.parseEther('1000'), // 1,000 QUIV
  quorumBps: 400, // 4% of token total supply
  votingDelay: 100, // seconds
  votingPeriod: 1000, // seconds
  minDelay: 500, // seconds
  gracePeriod: 5000, // seconds
};

// Deploy token + votes + timelock + governor, bootstrap the timelock,
// and fund accounts. Token total supply: 1,000,000 QUIV, so the quorum
// bar at 400 bps is exactly 40,000 QUIV.
async function deployGovernance(chain, artifacts, opts = {}) {
  const { signers, addrs, deploy } = chain;
  const deployer = signers[0];
  const token = await deploy(artifacts, 'MockERC20', deployer);
  const tokenAddr = await token.getAddress();
  const votes = await deploy(artifacts, 'QuivVotes', deployer, tokenAddr);
  const votesAddr = await votes.getAddress();
  const timelock = await deploy(artifacts, 'QuiverTimelock', deployer, PARAMS.minDelay, PARAMS.gracePeriod);
  const timelockAddr = await timelock.getAddress();
  const governor = await deploy(
    artifacts, 'QuiverGovernor', deployer,
    votesAddr, tokenAddr, timelockAddr,
    PARAMS.proposalThreshold, PARAMS.quorumBps, PARAMS.votingDelay, PARAMS.votingPeriod
  );
  const governorAddr = await governor.getAddress();
  await (await timelock.bootstrap(governorAddr)).wait();

  const funding = opts.funding || {
    1: '50000', // alice
    2: '30000', // bob
    3: '20000', // carol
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

  return { token, tokenAddr, votes, votesAddr, timelock, timelockAddr, governor, governorAddr, stake };
}

module.exports = { compileGov, expectRevert, expectRevertReason, startChain, deployGovernance, PARAMS };

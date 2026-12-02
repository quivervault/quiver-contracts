const fs = require('fs');
const path = require('path');
const solc = require('solc');

const sources = {};
for (const f of ['QuivVotes.sol', 'QuiverTimelock.sol', 'QuiverGovernor.sol']) {
  sources[f] = { content: fs.readFileSync(path.join(__dirname, 'contracts-gov2', f), 'utf8') };
}
const input = {
  language: 'Solidity',
  sources,
  settings: {
    optimizer: { enabled: true, runs: 200 },
    viaIR: true,
    evmVersion: 'shanghai',
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
  },
};
const out = JSON.parse(solc.compile(JSON.stringify(input)));
let failed = false;
for (const e of out.errors || []) {
  console.log(e.severity.toUpperCase() + ': ' + e.formattedMessage);
  if (e.severity === 'error') failed = true;
}
if (failed) process.exit(1);
fs.mkdirSync(path.join(__dirname, 'out-gov2'), { recursive: true });
for (const [file, contracts] of Object.entries(out.contracts)) {
  for (const [name, c] of Object.entries(contracts)) {
    fs.writeFileSync(path.join(__dirname, 'out-gov2', name + '.json'),
      JSON.stringify({ contractName: name, source: file, abi: c.abi, bytecode: c.evm.bytecode.object, deployedBytecode: c.evm.deployedBytecode.object }, null, 2));
    const runtime = c.evm.deployedBytecode.object.length / 2;
    console.log(`OK ${name}: creation ${c.evm.bytecode.object.length / 2} bytes, runtime ${runtime} bytes (EIP-170 limit 24576, headroom ${24576 - runtime}), ${c.abi.length} ABI entries`);
  }
}

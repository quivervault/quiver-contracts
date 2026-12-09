# Quiver — smart contracts

Non-custodial yield vaults on **Robinhood Chain**. One isolated vault per
depositor; only the vault owner can withdraw principal or claim yield.
Yield is credited **only** against real tokens funded into the vault's
yield reserve — never minted from thin air.

Live site: https://quivervault.xyz · X: [@quivervaultHQ](https://x.com/quivervaultHQ) · $QUIV on [Virtuals](https://app.virtuals.io/virtuals/147487)

## Deployed contracts (Robinhood Chain, chain 4663)

Current live version: **v6**, activated 2026-11-28 19:34 UTC. Sources in
`contracts-v6/`.

| Contract | Address | Sourcify |
|---|---|---|
| QuiverVaultFactory | `0xee7f6607aaBb3E62F1Eee7143Cc52AEC93472369` | exact match |
| MorphoStrategy (Morpho lending) | `0x8070A912be3E5ed7a92ee98739E1a223c07551A5` | exact match |
| LPStrategy (Uniswap V3 liquidity) | `0x265F9cfF1fdf2Bf396e3e15Cc6bb3ac8cF09c8Cd` | exact match |
| QuivVotes v4 ($QUIV governance staking) | `0x152F334ff9B3181fA6e23ee33769FeC3651adEa4` | deployed 2026-12-04 |
| QuiverGovernor v4 ($QUIV governance) | `0xb37d3952a0A2a1411693586dB0037D9D92A77e94` | deployed 2026-12-04 |
| QuiverTimelock v4 ($QUIV governance) | `0x868Ca264e53e7C418A16d47db68a465f6fCde0bB` | deployed 2026-12-04 |
| $QUIV token (relaunched on Virtuals 2026-12-09) | `0x6Ae7A79315590Cd3A51D39b917bDF9B2f36A64Aa` | [Virtuals](https://app.virtuals.io/virtuals/147487) |

All v6 sources in this repository match the deployed bytecode
byte-for-byte (Sourcify exact match, creation + runtime). Compiler:
solc 0.8.39+commit.ce47f2c8, optimizer 200 runs, evmVersion shanghai.

The first governance deployment (2026-12-01: QuivVotes
`0x319A60114e0c722e4917f41AFBBfd2209bE1fFb3`, QuiverGovernor
`0xf01B04278a392c8A5C1Fe048457DbF80f28e4dBB`, QuiverTimelock
`0xFFC65Add27C4cE6fF2e6a9543e9a5285042C86fb`) is superseded and must
not be wired. HEY Research Lab reviewed it on 2026-12-03 and found a
serious issue: vote weight was read from stake one block before a
proposal combined with instant withdrawal, so a quorum could be
bought, voted and sold back at near-zero cost, and passed proposals
never expired. It was never wired, holds no stake, and stays inert.
Governance v2 in `contracts-gov2/` replaced it with an unstake
cooldown, snapshot at voting start, a queue deadline, a guardian
with veto and pause, and floors on every parameter setter. HEY
Research Lab read v2 on 2026-12-03, confirmed the v1 attack no
longer works, and asked for three more changes before wiring.
Governance v3 in `contracts-gov3/` (deployed 2026-12-03) implemented
them: propose requires at least 2x quorum staked, voting stays open
during a pause, pauses expire after 7 days and also block queued
timelock execution, the guardian cannot veto its own replacement,
and the quorum and snapshot-delay setters have ceilings. HEY
Research Lab read v3 on 2026-12-04, confirmed those fixes hold, and
found the veto exemption itself could be turned into a shield: any
proposer could add a no-op `setGuardian` call and make the proposal
unvetoable. Governance v4 in `contracts-gov4/` (deployed
2026-12-04) removes the exemption (the guardian is now a 2-of-3
multisig), counts only other accounts' stake toward the 2x gate,
adds a 7-day pause cooldown so pauses cannot be chained, keeps the
weight snapshot inside the voting window, and requires the
timelock proposer to be a contract. v2 and v3 are superseded and
must not be wired; v4 is the current package.

Earlier versions (v1 to v5) remain deployed but are retired: the v1
factory had deposits paused and assets disabled on 2026-11-27, and all
of its strategy approvals were revoked on 2026-11-29. The v2 to v5
strategy approvals were never executed. Full address and transaction
history: `deployments/robinhood-chain.json`.

## How it works

- **QuiverVaultFactory** creates one `QuiverVault` per depositor and keeps
  the registries of supported assets and approved strategies. The factory
  holds no user funds and has no withdraw function.
- **QuiverVault** holds the depositor's principal. The owner alone can
  withdraw and claim. A protocol executor may deploy a capped share of
  capital (capped at 20% of principal for every risk profile since the
  on-chain tightening on 2026-12-01; vaults created earlier keep the
  cap they were created with) to approved strategies and credit
  yield — capped by the funded yield reserve — but can never withdraw
  to itself.
- **MorphoStrategy** supplies USDG into the Steakhouse USDG vault on
  Morpho and earns the lending interest borrowers pay. It is the base
  engine: always on and unlevered.
- **LPStrategy** provides concentrated liquidity to the Uniswap V3
  WETH/USDG pool (0.01% fee tier) and earns trading fees while the
  position stays in range. Swaps, mints and exits are bounded by a
  30-minute TWAP price check and per-window volume caps, so a single
  operation cannot move the position far from the market price.

## Honest status

- The v6 contracts went through six rounds of independent security
  review by HEY Research Lab (advisory GHSA-mgpc-wcqx-fc7x); every
  finding was fixed and re-tested on-chain. An independent review is
  not a formal audit. Use small amounts.
- $QUIV governance v4 contracts (QuivVotes, QuiverGovernor,
  QuiverTimelock) are deployed and bootstrapped, with sources in
  `contracts-gov4/` and tests in `test-gov4/`. They are not wired
  yet: the factory admin is still the control wallet until at
  least 80M QUIV is staked by non-proposers (2x quorum, required
  before any proposal can open) and the first governance proposal
  completes the handover. The v1 governance package in
  `contracts-gov/` was reviewed by HEY Research Lab and is
  superseded; the v2 package in `contracts-gov2/` and the v3
  package in `contracts-gov3/` were read by HEY Research Lab and
  are also superseded. Do not wire any of them.
- Only ETH and USDG deposits are enabled on the v6 factory. The QUIV
  token is not yet enabled as a deposit asset.
- Target APRs are variable and derive from Morpho lending rates and
  Uniswap trading fees; they are not guaranteed returns.

## Repository layout

- `contracts-v6/` - the live v6 contract sources (`contracts/` to
  `contracts-v5/` hold the retired earlier versions)
- `docs/ARCHITECTURE.md` - roles, flows, and the trust model
- `deployments/` - deployed addresses and transactions per network
- `test-v6/` - functional tests of the v6 vault loop on a local EVM
- `contracts-gov4/` - current $QUIV governance sources; `test-gov4/` -
  their test suites; `contracts-gov4/DESIGN.md` - the v4 design and
  wiring plan
- `contracts-gov3/` - superseded v3 governance sources (do not wire);
  `test-gov3/` - their test suites
- `contracts-gov2/` - superseded v2 governance sources (do not wire);
  `test-gov2/` - their test suites
- `contracts-gov/` - superseded v1 governance sources (do not wire);
  `test-gov/` - their test suites
- `executor-agent/` - the Quiver Executor Agent: read-only status,
  simulated proposals, and one-at-a-time execution with per-proposal
  hash confirmation
- `SECURITY.md` - security status and how to report a vulnerability

## Build and test

```sh
npm install
npm run compile   # compiles all contracts into out/
npm test          # runs the vault-loop test suite on a local EVM
```

## License

MIT

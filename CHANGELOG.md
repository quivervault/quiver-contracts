# Changelog

## 0.2.0 - 2026-11-29

- **v6 is live** (activated 2026-11-28 19:34 UTC): factory
  `0xee7f6607aaBb3E62F1Eee7143Cc52AEC93472369`, MorphoStrategy
  `0x8070A912be3E5ed7a92ee98739E1a223c07551A5`, LPStrategy
  `0x265F9cfF1fdf2Bf396e3e15Cc6bb3ac8cF09c8Cd`. Sources in
  `contracts-v6/`, tests in `test-v6/`, Sourcify exact match.
- v6 carries the fixes from six rounds of independent review by HEY
  Research Lab (GHSA-mgpc-wcqx-fc7x), including TWAP-bounded LP
  operations and separate per-window budgets for swaps and mints.
- **v1 retired**: deposits paused and assets disabled on 2026-11-27;
  all v1 strategy approvals revoked on 2026-11-29. The v2 to v5
  approvals were cancelled and never executed.
- Added the Quiver Executor Agent (`executor-agent/`): read-only
  status, simulated proposals, and one-at-a-time execution confirmed
  by a per-proposal hash.

## 0.1.0 - 2026-11-24

Initial public release of the contract sources.

- Published the sources of the four contracts live on Robinhood Chain:
  `QuiverVaultFactory`, `QuiverVault`, `SimpleStrategy`, and
  `PerpStrategy`. All four are verified on Sourcify with an exact match
  against the deployed bytecode.
- Added `deployments/robinhood-chain.json` with the deployed addresses.
- Added a functional test suite (`npm test`) that runs the full vault
  loop on a local EVM: vault creation, ETH deposit, capped strategy
  deployment, recall, withdrawal, and the funded-yield claim path,
  including the cap and access-control reverts.
- Added architecture notes (`docs/ARCHITECTURE.md`), a security policy
  (`SECURITY.md`), and CI that compiles the contracts and runs the tests
  on every push.

Status at release: contracts unaudited; PerpStrategy deployed and
approved with its margin cap at 0 (disabled) until the executor's
Lighter account is activated.

# Orriv

Orriv is a Diana testnet workspace for teams that want sensitive contract operations to require independent post-quantum approvals. It combines a typed operation workflow, a reusable guard contract, an isolated simulation and a local Diana integration.

A compatible target delegates a defined action to the guard. A proposal identifies that action, its target, expiry and policy epoch. Registered signers review the exact approval message and produce independent ML-DSA-87 signatures locally. The guard checks the current key registrations and distinct approval quorum before its designated executor can run the scoped action. The application reconciles the transaction receipt with a separate target-state read.

The browser demo is a simulation and never sends wallet or chain requests. The live integration has been exercised locally with project test accounts and a restricted wallet adapter. On Diana, a real unpause proposal collected two independent approvals, executed and changed the target state. The transaction hashes and addresses are in [README.md](README.md).

Orriv is a testnet prototype. The public deployment has verified test-account sessions and live reads; QoreX signing, a complete new transaction flow on that deployment, and full recovery and key-migration behavior remain unverified. Wallet session signatures identify the account; they do not replace independent post-quantum approvals. See [docs/AUDIT.md](docs/AUDIT.md) for both automated reports, finding dispositions and security limits.

<p align="center">
  <img src="public/orriv-mark-plum.svg" width="64" height="64" alt="Orriv Split Aperture mark" />
</p>

<h1 align="center">Orriv</h1>

<p align="center"><strong>Independent post-quantum approvals for exact contract operations on Diana.</strong></p>

<p align="center">
  <a href="https://orriv.vercel.app/connect"><img src="public/readme/badge-live.svg" alt="App: live testnet" /></a>
  <a href="https://orriv.vercel.app/demo"><img src="public/readme/badge-demo.svg" alt="Demo: walletless simulation" /></a>
  <a href="https://docs.qorechain.io/getting-started/wallet-setup/"><img src="public/readme/badge-diana.svg" alt="Network: Diana 9800" /></a>
  <a href="LICENSE"><img src="public/readme/badge-license.svg" alt="License: MIT" /></a>
</p>

A valid EVM executor key should not be enough to perform a sensitive contract operation. Orriv adds operation-specific approval policies to compatible contracts, so a designated executor can act only after the guard verifies the required distinct ML-DSA-87 approvals.

Orriv builds on two Diana capabilities. A scoped EVM authorization window limits when and where the executor's classical EVM key may act. Diana's `pqcVerify` and `pqcKeyStatus` precompiles let the guard verify the exact approved operation against each signer's currently registered post-quantum key. The window authorizes bounded EVM activity; Orriv separately decides whether one particular operation has enough independent approval.

**[Open the live testnet app](https://orriv.vercel.app/connect)** · **[Try the walletless demo](https://orriv.vercel.app/demo)** · **[Read the product story](PRODUCT.md)** · **[Review the audit notes](docs/AUDIT.md)**

## Product preview

<img src="public/readme/demo-overview.png" alt="Orriv walletless demo overview showing operations, approval state and linked contracts" />

**Workspace overview.** The demo keeps operations, quorum state and target state in one isolated session.

<p align="center">
  <img src="public/readme/demo-overview-mobile.png" width="390" alt="Orriv walletless demo overview on a mobile viewport" />
</p>

**Purpose-built mobile layout.** The same simulated workspace uses compact records and bottom navigation.

<img src="public/readme/demo-operation.png" alt="Orriv operation detail showing the exact action, independent signer approvals and execution state" />

The screenshots above are from the public walletless simulation. They are product evidence, not chain receipts. Live Diana session and transaction evidence is documented separately below.

## How to test Orriv

### Path 1: walletless interactive demo

This is the fastest complete product walkthrough. It needs no wallet, test QOR or account.

1. Open [orriv.vercel.app/demo](https://orriv.vercel.app/demo).
2. Select **Unpause application** from the overview.
3. Use the identity control to switch from **Execution account** to **Signer B**, open **Review approval**, then select **Approve operation**.
4. Switch back to **Execution account** and execute the now-authorized operation.
5. Confirm that the operation outcome and application-contract state update together.
6. Use **Settings → Reset workspace** to restore the deterministic fixture.

The demo stores its state in the current browser session. Role switching, approvals, execution and reset are simulated. It never requests a wallet and never calls Diana RPC.

### Path 2: live Diana workspace

The live route is for a registered signer or executor of the deployed workspace.

1. Use an EIP-1193 wallet on **Diana testnet**, EVM chain ID `9800`.
2. Open [orriv.vercel.app/connect](https://orriv.vercel.app/connect) and approve the readable session-identity message.
3. Orriv checks current workspace membership on Diana before issuing the secure session.
4. Inspect the authoritative contracts, policies, signers, proposals and lifecycle history.
5. Proposal, approval and execution transactions require the relevant workspace role, test QOR and a live EVM authorization window that covers the guard.
6. A PQ approval is created separately with the local signer, reviewed against the exact on-chain message, then imported into Orriv. `personal_sign` establishes session identity only.
7. After execution, use Orriv's receipt reconciliation to match the guard call, event, proposal and independent target-state readback.

The deployed workspace accounts are project test identities, so an unrelated wallet is expected to receive access denied. Use the demo for an unrestricted product walkthrough. The public deployment has verified signed sessions, live reads, typed proposal preparation and reconciliation of an existing receipt. A complete new transaction originating from the public deployment and QoreX signing remain unverified.

For wallet and testnet setup, use the official [QoreChain wallet guide](https://docs.qorechain.io/getting-started/wallet-setup/), [Diana network details](https://build.qorechain.io/start) and [testnet faucet](https://dashboard.qorechain.io/).

## The operation journey

```mermaid
flowchart LR
    A[Enter workspace] --> B[Read target and policy]
    B --> C[Propose one typed action]
    C --> D[Review exact approval message]
    D --> E[Collect distinct PQ approvals]
    E --> F{Current quorum?}
    F -- No --> G[Execution refused]
    G --> E
    F -- Yes --> H{Executor window valid?}
    H -- No --> I[Open or repair scoped window]
    I --> H
    H -- Yes --> J[Execute through OrrivGuard]
    J --> K[Reconcile receipt and event]
    K --> L[Read target state independently]
```

Approval quorum and the executor's Diana authorization window are deliberately separate. An open window does not create an Orriv approval, and an Orriv quorum does not open a window.

## What the implementation enforces

| Boundary | Behavior |
| --- | --- |
| Typed actions | The guard supports pause, unpause, registry-entry, target-registration, threshold, signer and cancellation actions. It exposes no arbitrary calldata executor. |
| Exact approval context | Each approval binds Diana, guard, workspace, executor, proposal, action fields, proposer, signer, current key fingerprint, policy epoch, nonce and expiry. |
| Distinct current keys | The guard checks registered, possession-proven ML-DSA-87 keys, rejects duplicate identities and fingerprints, and revalidates approval fingerprints at execution. |
| Guard-only targets | The bundled immutable targets expose a `guard()` link and reject state changes from any other caller. |
| Protected governance | Signer, threshold and target changes use the same proposal and approval mechanism and advance the policy epoch. |
| Verified outcome | A transaction hash alone is not success. The backend checks the canonical receipt, exact guard call, proposal event and typed target postcondition. |

## Architecture and trust boundaries

```mermaid
flowchart TB
    subgraph Browser
      UI[Next.js workspace]
      Wallet[EIP-1193 wallet]
      Demo[Isolated demo state]
    end

    subgraph Vercel
      Session[Session and workspace routes]
      Gateway[Typed Diana gateway]
    end

    Neon[(Neon Postgres\nchallenges, sessions, limits, cursors)]
    RPC[Diana EVM RPC\nchain 9800]
    Guard[OrrivGuard]
    Verify[pqcVerify and pqcKeyStatus]
    Targets[Immutable pause and registry targets]
    Signer[Local ML-DSA-87 signer]

    UI <--> Wallet
    UI --> Session
    Session <--> Neon
    Session --> Gateway
    Gateway --> RPC
    Wallet --> RPC
    Signer --> UI
    RPC --> Guard
    Guard --> Verify
    Guard --> Targets
    Demo -. no wallet, RPC or session calls .-> UI
```

- The browser owns wallet prompts and user-controlled approval-file import.
- Vercel functions enforce exact origin, session membership, bounded request bodies, replay protection and rate limits. Neon supplies shared atomic state for the serverless deployment.
- The gateway performs canonical block-pinned reads, builds only supported typed unsigned transactions and never holds wallet or PQ signing keys.
- The local Go signer reads the exact live approval message and writes one approval envelope after explicit terminal review. It does not broadcast.
- The contracts remain authoritative. The UI and database cannot create quorum or change a protected target by themselves.
- Demo state has its own controller and session storage. It never shares live providers, cookies or chain state.

## Verified Diana proof

### Current deployment

| Item | Value |
| --- | --- |
| Native chain | `qorechain-diana` |
| EVM chain ID | `9800` |
| RPC | `https://evm-testnet.qore.host` |
| Guard | `0xC5eA4a98B792139859ac59A8FDDe102853d1e6f0` |
| Guard deployment block | `10967227` |
| Guard runtime hash | `0x74303318b1594f9c3eed4512e38a850683100b2b18c8a473736298ce9bc0e16c` |
| Pause target | `0x265c6B6a001B890D05f90b42c883413bf1CE1c0d` |
| Registry target | `0x69e79cEf010804ffc44186CeE0Ad404788a2eb29` |

Native testnet addresses used by the current workspace:

- Signer A: `qor145zrys77zxm6g0p6gmr7hq4vp3e8dgz0kr5zkf`
- Signer B: `qor1290kqy807627yyttexgeyhe780h4dv2puwapxp`
- Executor: `qor134y6ztrqmk2skzpmmu0apv2v5hnnqj6vsq0sqe`

### Application flow

On 1 December 2026, the integrated local application used a restricted EIP-1193 test-account adapter to submit one unpause proposal, collect two separately reviewed ML-DSA-87 approvals and execute through the deployed guard. The pause target was read as paused before the operation and independently read as unpaused after the successful receipt.

| Evidence | Transaction or result |
| --- | --- |
| Proposal | `0x9343650f30a4ac171f3c24c29915f34315a99c7794d9f5bd4d149452648e8e0f` |
| Proposal creation | `0x1b6bdacf23457f1560041b0088b323e7367f1dadc7bedf60e1fe99861b9cd552` |
| Signer A approval | `0xdd59269045a5845c25515214ed190a83ae56654c774c114e3260600e886ea288` |
| Signer B approval | `0x208754a1bba19ef850183e63da0ed4cd066c8f85185bb4f858fd53c3a83e29bf` |
| Execution | `0xf7591c4185b7a77980600c735f141f33ede663c19386d283e89a7ce7dc0e173e` |
| Receipt | Success at block `11068110` |
| Independent postcondition | `PauseTarget.paused()` returned `false` |

An earlier Diana guard check used a real guard-only executor window and called `execute` with zero approvals and then one valid approval. Both `eth_call` simulations returned `InsufficientApprovals()` and the target remained unchanged. These were read-only simulations under a real scoped window, not mined reverted transactions. Direct calls to both bundled targets returned `OnlyGuard()`.

The registry target was also exercised independently: proposal `0x83936f657a1a7dfcf83ffb1f968c8ec8c3627a7002680c0d7481b7e1240766b4` collected two approvals and execution `0xc17e05602825e74b190c0c0b6406933d4f7d3a9eb036570c6742c6bc3ca93de5` changed the selected entry from disabled to enabled. This second-target proof was performed through the chain tooling before the current application flow.

Use the [QoreChain explorer](https://explore.qore.network/) or the public Diana RPC to inspect these hashes.

## Contracts and compatible targets

[`OrrivGuard.sol`](contracts/src/OrrivGuard.sol) is compiled with Solidity `0.8.24`, optimizer enabled for 200 runs and `via_ir = true`. It is fixed to Diana chain ID `9800` and uses:

- `pqcVerify` at `0x0000000000000000000000000000000000000a01`
- `pqcKeyStatus` at `0x0000000000000000000000000000000000000a02`

The included [`PauseTarget.sol`](contracts/src/targets/PauseTarget.sol) and [`RegistryTarget.sol`](contracts/src/targets/RegistryTarget.sol) are the minimal integration examples. A compatible target must:

1. expose its immutable Orriv guard through `guard()`;
2. accept the protected state-changing function only when `msg.sender` is that guard;
3. use a typed action supported by the guard;
4. have its runtime code hash independently pinned and reviewed before registration; and
5. avoid proxy or administrator paths that could bypass the guard.

Runtime hash equality and `guard()` wiring do not prove that an arbitrary target has no hidden authority path. The public live server therefore enables only the two reviewed immutable target pins.

## Run locally

### Prerequisites

- Node.js `26.7.0` and npm `11.19.0` were used for the current verification. The event tooling requires Node.js 20 or newer.
- Foundry with Forge for Solidity checks. The current verified Forge version is `1.7.1`.
- Go `1.26.1` only if you are testing the portable local signer.

### Install and open the UI

```sh
git clone https://github.com/Web3Kyami/Orriv.git
cd Orriv
npm ci
npm --prefix backend/chain ci
npm run dev
```

Open the URL printed by Next.js. The local development build exposes `/demo`, `/connect` and `/developers`. The demo needs no environment variables.

### Configuration

Copy `.env.example` to a local ignored environment file and supply only the deployment mode you are running. Do not place wallet keys, recovery phrases or PQ private keys in application environment variables.

The server-owned live configuration pins:

- the Diana guard address, runtime hash and deployment block;
- the reviewed target addresses and runtime hashes;
- the exact public HTTPS origin; and
- a server-only Neon connection string for the Vercel session store.

Routes fail closed unless the live build and runtime flags are explicitly enabled. See [`backend/chain/README.md`](backend/chain/README.md) for the read-only smoke tests, local HTTPS session server and Vercel adapter boundary.

## Verification commands

Run the frontend, demo, type and production-build checks from the repository root:

```sh
npm run test:frontend
npm run test:demo
npm run typecheck
npm run build
```

Run the chain gateway checks separately:

```sh
npm --prefix backend/chain test
npm --prefix backend/chain run typecheck
```

Run the contract checks:

```sh
forge test --root contracts
forge fmt --root contracts --check
```

Run the portable signer checks with Go available:

```sh
cd tools/orriv-guard-signer
go test -count=1 ./...
go vet ./...
```

At revision `52a87903dab07b9dc33543cae81c4ad4af65ab4c`, fresh checks passed 44 frontend tests, 16 demo tests, 164 backend tests and 48 Foundry tests, plus both TypeScript checks, Forge formatting, the production build, Go tests and Go vet. Local contract tests mock Diana's PQ precompiles; the real Diana receipts above establish a different boundary.

## Repository map

| Path | Responsibility |
| --- | --- |
| `app/`, `components/`, `frontend/` | Next.js routes, live and demo controllers, wallet/session adapter, presentation and browser tests |
| `backend/chain/` | Canonical Diana reads, typed transaction preparation, sessions, Neon storage and receipt reconciliation |
| `contracts/` | Orriv guard, two immutable compatible targets and Foundry tests |
| `tools/orriv-guard-signer/` | User-controlled local ML-DSA-87 approval review and signing |
| `docs/audit/` | Two dated QCAI PDF reports |
| `public/readme/` | Public screenshots, cover and branded status assets |

## Security scope and known limits

- Orriv is a Diana testnet prototype. It is not a mainnet deployment or a security certification.
- The current deployment has two signers and a 2-of-2 governance threshold. Loss of either signer blocks signer replacement and policy recovery. The executor is immutable.
- Approvals bind the current registered-key fingerprint. Orriv relies on Diana's retired-key rule to prevent restoration of a previously retired key. One real rotation-back attempt was rejected; complete recovery and migration coverage remains unverified.
- The public deployment has not completed a fresh proposal, two approvals and execution entirely through the public browser route. QoreX transaction signing remains unverified.
- Compatible target review remains part of the trust boundary. A proxy can retain the same proxy runtime while changing its implementation.
- A confirmed receipt is canonical at observation, not a promise of irreversible economic finality.
- The two [QCAI reports](docs/AUDIT.md) are automated, AI-assisted analyses. They are not a formal independent audit. Finding dispositions and source correspondence are documented in [`docs/AUDIT.md`](docs/AUDIT.md).

## Stack, credits and license

Orriv uses [Next.js](https://nextjs.org/), [React](https://react.dev/), [viem](https://viem.sh/), [node-postgres](https://node-postgres.com/), [QoreSign](https://github.com/qorechain/qoresign), [Foundry](https://book.getfoundry.sh/) and Go's `x/crypto`. Open-source versions are pinned in the lockfiles and Go module files.

Instrument Sans, IBM Plex Mono and Phosphor icon attribution is recorded in [`public/licenses/`](public/licenses/). The Split Aperture mark is the original approved Orriv design asset.

Released under the [MIT License](LICENSE). Built for the [Build Before Q-Day Post-Quantum dApp track](https://build.qorechain.io/prizes).

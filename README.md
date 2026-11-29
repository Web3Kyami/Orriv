# Orriv

Local development preview of the Orriv workspace. This revision does not connect a wallet, read Diana, sign approvals, broadcast transactions, or establish contract protection.

## Run locally

Tested with Node.js 26.7.0 and npm 11.19.0. Install the pinned dependencies with `npm ci`, then run `npm run dev` and open the local URL printed by Next.js.

- `/` opens the entry screen.
- `/demo` opens an isolated workspace in this browser tab. It uses session storage and never calls a wallet or RPC. Settings can restore the original fixture.
- `/connect` reports that live connection is unavailable. `/app` and its nested paths redirect here before rendering workspace content.
- `/developers` describes integration requirements. A tested contract integration example is pending.

The preview routes deliberately return 404 in production. `npm run build` checks production compilation; it does not enable or deploy the preview.

## Checks

Run `npm run typecheck`, `npm run test:frontend`, and `npm run build`. Model tests exercise simulation state only. They do not prove contract enforcement, signature validity, or live authorization.

The workspace includes persistent responsive navigation, filtered-list return with scroll and focus recovery, proposal review, distinct signer approvals, executor actions, lifecycle history, policy and signer governance, dedicated policy and registered signer forms, contract address validation with honest verification-unavailable recovery, and reset. Dialogs support keyboard containment, safe cancellation and reduced motion. Simulation outcomes are local state changes. They are not blockchain receipts, hashes, or evidence of a deployed application.

Reusable presentation components also cover connection and access states, workspace setup, nullable workspace records, loading and stale reads, exact approval review, pending or unknown submission, and receipt plus target-state verification. They accept caller-supplied evidence and actions. The demo uses shared workspace and form views while retaining its own state controllers. Missing data stays unverified; a confirmed receipt alone never displays verified execution.

Live onboarding, target linking, provider signing, scoped execution, authenticated APIs, verified deployment commands and audit evidence require the real backend and Diana integration. Setup callbacks must provide an authorized workspace and reconcile ambiguous creation before retrying; durable duplicate prevention requires the backend's creation ledger. Live shell context and network labels must come from verified application state. Prepared components do not enable live routes or establish these integrations.

## Diana contract proof

The contracts in `contracts/` are an unaudited testnet draft. They provide a shared guard, a pause target and a registry target with typed operations. The guard validates distinct registered post-quantum approvals against Diana's precompiles; its governance controls target registration, policy and signer changes. The frontend preview is not connected to these contracts.

The Unicode-name revision was exercised on Diana testnet (EVM chain ID 9800): a 1-of-2 approval paused its first target, and two independent approvals enabled an entry on its second target. Registry execution transaction `0xc17e05602825e74b190c0c0b6406933d4f7d3a9eb036570c6742c6bc3ca93de5` succeeded, and a separate backend read confirmed the entry was enabled. This evidence does not establish live application integration.

Approvals bind the current registered key fingerprint, not a registry-provided key version. If a registry allowed a signer to rotate away from a key and later restore it, an earlier approval for that key could count again. Diana's retired-key rule rejected a tested return to a previously used key; Orriv depends on that chain rule and does not independently verify every registry recovery or migration path. When a key changes, cancel and recreate pending proposals as an operational precaution.

Run the contract checks with `forge test --root contracts -vv` and `forge fmt --root contracts --check`. Local tests mock the post-quantum precompiles; the live tests use Diana's registered keys and verifier. QoreX wallet integration and the required external audit reports are not yet verified.

The read-only gateway in `backend/chain/` can read this workspace, current signer eligibility, proposals and typed target state from Diana using a trusted guard code-hash pin. Its README contains setup and smoke-test instructions. It is not yet connected to the preview and does not submit transactions.

Only compatible targets with independently verified authority are appropriate. A target's `guard()` response and runtime code hash alone cannot prove that a proxy or another privileged path cannot bypass the guard. The included targets are immutable examples; the draft is not a mainnet deployment or a security certification.

Font and icon licenses and attribution are in `public/licenses/`.

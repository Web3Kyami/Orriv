# Orriv

Orriv is a Diana testnet workspace for compatible contracts protected by independent post-quantum approvals. An integrated application has completed a real proposal, two independent PQ approvals and execution on Diana using a restricted local test-account wallet adapter. The public Vercel deployment has verified signed sessions, workspace reads and typed proposal preparation; its preview also reconciled that execution. QoreX signing and a complete new transaction flow on the public deployment have not yet been verified.

The isolated simulation is available at [orriv.vercel.app/demo](https://orriv.vercel.app/demo). It does not connect to Diana or a wallet. Live workspace availability depends on the explicit deployment configuration described below.

## Run locally

Tested with Node.js 26.7.0 and npm 11.19.0. Install the pinned dependencies with `npm ci` at the repository root and in `backend/chain`, then run `npm run dev` from the root and open the local URL printed by Next.js.

- `/` opens the entry screen.
- `/demo` opens an isolated workspace in this browser tab. It uses session storage and never calls a wallet or RPC. Settings can restore the original fixture.
- `/connect` and `/app` keep live access closed by default. An opt-in local HTTPS server or explicitly configured Vercel adapter supplies the session boundary and Diana reads.
- `/developers` describes integration requirements. A tested contract integration example is pending.

By default these preview routes return 404 in production. An explicit testnet build can enable them; building alone does not deploy or verify the application.

### Experimental local Diana session

Install the `backend/chain` dependencies as above. Start Next.js on loopback with `NEXT_PUBLIC_ORRIV_SESSION_ENABLED=true`, then start `node --experimental-strip-types backend/chain/src/local-session-server.ts` with these server-only environment variables:

- `ORRIV_LOCAL_ORIGIN`: exact HTTPS loopback origin, such as `https://127.0.0.1:3443`.
- `ORRIV_LOCAL_NEXT_PORT`: the loopback port used by Next.js.
- `ORRIV_LOCAL_TLS_KEY_FILE` and `ORRIV_LOCAL_TLS_CERT_FILE`: paths to a local TLS key and certificate for that origin.
- `ORRIV_LIVE_GUARD_ADDRESS`, `ORRIV_LIVE_GUARD_RUNTIME_CODE_HASH`, and `ORRIV_LIVE_GUARD_DEPLOYMENT_BLOCK`: independently verified Diana deployment pins.
- `ORRIV_LIVE_TARGET_RUNTIME_HASHES`: a JSON object mapping independently verified target addresses to their runtime hashes. Only the bundled, separately reviewed immutable targets are available for target actions.

Open the HTTPS origin. The server accepts only loopback connections and holds sessions in its own process. A local TLS certificate must be trusted by the browser for secure cookies and wallet interaction. Do not expose this development server to a public network. Approval files come from the independent local signer described in `tools/orriv-guard-signer/README.md`; wallet session signing does not count as a PQ approval.

### Single-process public testnet mode

The direct-TLS hosting mode requires one dedicated, non-autoscaled process for the HTTPS gateway and its in-memory sessions, challenges and cursors. Restarts invalidate sessions and cursors. Build the UI with `NEXT_PUBLIC_ORRIV_PUBLIC_TESTNET=true NEXT_PUBLIC_ORRIV_SESSION_ENABLED=true npm run build`, then start Next with `npm start -- --port 4317`; the start script binds Next to `127.0.0.1`. Verify the Next listener is unreachable from outside the host. Do not place an untrusted TLS-terminating proxy in front of this service: its client throttling uses the real directly connected TLS socket address, not forwarding headers.

Set `ORRIV_SESSION_NETWORK_MODE=public-direct-tls`, `ORRIV_PUBLIC_ORIGIN` to the exact public HTTPS origin with a DNS hostname, `ORRIV_PUBLIC_BIND_ADDRESS` to the intended listener IP, `ORRIV_PUBLIC_TLS_KEY_FILE` and `ORRIV_PUBLIC_TLS_CERT_FILE` to certificate files on the server, and `ORRIV_PUBLIC_NEXT_PORT=4317`. Supply the same server-owned Diana guard, deployment block and runtime pins listed above. Start `node --experimental-strip-types backend/chain/src/local-session-server.ts`. Firewall all other service ports, serve only through this TLS listener, and verify origin rejection, secure cookies, rate limiting, wallet access and receipt reconciliation on the actual host before sharing its URL. Never put signing keys or wallet recovery phrases on the server. This mode is prepared for a single-instance testnet deployment; no public deployment has yet been verified.

An experimental Vercel adapter uses the migration in `backend/chain/migrations/orriv-session.sql` and a server-only pooled Neon `DATABASE_URL` for atomic challenges, hashed sessions, rate limits and history cursors. It requires the exact `ORRIV_PUBLIC_ORIGIN`, the Diana pins above, `ORRIV_VERCEL_LIVE_ENABLED=true`, and both public testnet build flags. Routes remain closed without explicit configuration. The adapter depends on Vercel ingress overwriting client IP headers and must not be used behind an untrusted proxy. The preview passed signed-session, authorization, rate-limit, typed-preparation and receipt-readback checks using project test accounts; a complete new Vercel transaction flow remains unverified. Do not place wallet keys or recovery phrases in Neon or Vercel.

## Checks

Run `npm run typecheck`, `npm run test:frontend`, and `npm run build`. Model tests exercise simulation state only. They do not prove contract enforcement, signature validity, or live authorization.

The workspace includes persistent responsive navigation, filtered-list return with scroll and focus recovery, proposal review, distinct signer approvals, executor actions, lifecycle history, policy and signer governance, dedicated policy and registered signer forms, contract address validation with honest verification-unavailable recovery, and reset. Dialogs support keyboard containment, safe cancellation and reduced motion. Simulation outcomes are local state changes. They are not blockchain receipts, hashes, or evidence of a deployed application.

Reusable presentation components also cover connection and access states, workspace setup, nullable workspace records, loading and stale reads, exact approval review, pending or unknown submission, and receipt plus target-state verification. They accept caller-supplied evidence and actions. The demo uses shared workspace and form views while retaining its own state controllers. Missing data stays unverified; a confirmed receipt alone never displays verified execution.

The experimental local integration supports a signed wallet session, scoped workspace reads, selected typed proposals, locally imported PQ approval envelopes, execution receipt checks, and typed candidate signer/target inspection before proposal review. Candidate inspection results are shown only when the server response matches the submitted address, target kind and configured guard; proposal preparation repeats the eligibility or runtime-hash check. The session store is single-process, single-workspace and ephemeral. A full proposal, independent two-signer approval and execution flow was verified on Diana using project test accounts and a local EIP-1193 adapter. QoreX signing remains unverified. A positive candidate signer review and unsigned add-signer simulation were verified against Diana; a complete on-chain signer addition and removal have not been verified through this app.

## Diana application proof

On 1 December 2026 the local integrated application submitted an unpause proposal through Diana testnet, collected two independent ML-DSA-87 approvals and executed it. The pause target was read as paused before the operation and independently read as unpaused afterwards.

- Guard: `0xC5eA4a98B792139859ac59A8FDDe102853d1e6f0`; pause target: `0x265c6B6a001B890D05f90b42c883413bf1CE1c0d`; registry target: `0x69e79cEf010804ffc44186CeE0Ad404788a2eb29`.
- Proposal: `0x9343650f30a4ac171f3c24c29915f34315a99c7794d9f5bd4d149452648e8e0f`; creation transaction: `0x1b6bdacf23457f1560041b0088b323e7367f1dadc7bedf60e1fe99861b9cd552`.
- Approval transactions: `0xdd59269045a5845c25515214ed190a83ae56654c774c114e3260600e886ea288` and `0x208754a1bba19ef850183e63da0ed4cd066c8f85185bb4f858fd53c3a83e29bf`.
- Execution: `0xf7591c4185b7a77980600c735f141f33ede663c19386d283e89a7ce7dc0e173e`, successful at block 11068110. The application reconciled the receipt and target state; a separate `paused()` call returned `false`.

The native testnet addresses corresponding to the accounts used in this proof are:

- Signer A: `qor145zrys77zxm6g0p6gmr7hq4vp3e8dgz0kr5zkf`
- Signer B: `qor1290kqy807627yyttexgeyhe780h4dv2puwapxp`
- Executor: `qor134y6ztrqmk2skzpmmu0apv2v5hnnqj6vsq0sqe`

This test used a restricted local wallet adapter backed by project test accounts, with PQ approvals reviewed and signed independently. It does not establish QoreX signing or a complete transaction executed from the public deployment. The session signature identifies the user and is not a PQ approval.

## Diana contract proof

The contracts in `contracts/` are an unaudited testnet draft. They provide a shared guard, a pause target and a registry target with typed operations. The guard validates distinct registered post-quantum approvals against Diana's precompiles; its governance controls target registration, policy and signer changes. Live access requires an explicitly configured deployment and an authorized workspace account.

The Unicode-name revision was exercised on Diana testnet (EVM chain ID 9800): a 1-of-2 approval paused its first target, and two independent approvals enabled an entry on its second target. Registry execution transaction `0xc17e05602825e74b190c0c0b6406933d4f7d3a9eb036570c6742c6bc3ca93de5` succeeded, and a separate backend read confirmed the entry was enabled. The earlier registry proof was performed outside the current live application.

The current deployment has two signers and a 2-of-2 governance threshold. Losing either signer prevents the remaining signer from approving a replacement or policy change; the executor is immutable and cannot be replaced. There is no recovery bypass. Establish an appropriate recovery arrangement before relying on a deployment. The live target-registration option is not offered for this deployment: both reviewed, pinned targets are already registered and no additional target has been approved.

Approvals bind the current registered key fingerprint, not a registry-provided key version. If a registry allowed a signer to rotate away from a key and later restore it, an earlier approval for that key could count again. Diana's retired-key rule rejected a tested return to a previously used key; Orriv depends on that chain rule and does not independently verify every registry recovery or migration path. When a key changes, cancel and recreate pending proposals as an operational precaution.

Run the contract checks with `forge test --root contracts -vv` and `forge fmt --root contracts --check`. Local tests mock the post-quantum precompiles; the live tests use Diana's registered keys and verifier. QoreX wallet signing remains unverified. Two same-settings QCAI reports and their findings are documented in [docs/AUDIT.md](docs/AUDIT.md); they are automated reports, not a formal audit.

The gateway in `backend/chain/` reads this workspace, signer eligibility, proposals and typed target state using trusted code-hash pins. The experimental local integration prepares scoped unsigned transactions for the wallet; it does not hold signing keys or broadcast on the user’s behalf. Its README contains gateway setup and smoke-test instructions.

Only compatible targets with independently verified authority are appropriate. A target's `guard()` response and runtime code hash alone cannot prove that a proxy or another privileged path cannot bypass the guard. The included targets are immutable examples; the draft is not a mainnet deployment or a security certification.

Font and icon licenses and attribution are in `public/licenses/`.

Both QCAI reports and their finding dispositions are linked from [docs/AUDIT.md](docs/AUDIT.md).

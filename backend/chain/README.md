# Diana read-only chain gateway

This package provides a server-side, read-only boundary for the deployed OrrivGuard on Diana EVM (chain ID 9800). `createDianaGateway(reader, guardAddress, expectedGuardRuntimeCodeHash, callerPinnedImmutableTargetRuntimeHashes?)` exposes:

- `getWorkspace()`: guard/workspace identity, executor, policy thresholds and epoch, signer registry/possession status and fingerprints, plus registered targets with guard wiring and current runtime hash.
- `getProposal(bytes32)`: decoded typed action, terminal/pending status, expiry and policy epoch, raw approval count, and effective current distinct approval count. A proposal ID is recomputed from its immutable tuple before returning it.
- `readRegistryEntry(target, account)`: one typed registry getter, after checking that the target is registered, wired to this guard, and still matches its registration event code hash.

Each public read takes one latest block snapshot and pins all contract, bytecode, and key-registry reads to its block hash with EIP-1898 `requireCanonical`. It checks the block hash again before returning, so a reorg during the read fails closed. Workspace reads overlap independent calls against that same pinned block, while a shared gateway semaphore caps all reader calls at four in flight, including nested signer and target checks. Registration log chunks remain sequential within each lookup and preserve earliest-match plus incomplete-history behavior. This reduces serial round trips without unbounded RPC fanout or dropping signer, target wiring, runtime, key-registry, or registration-log checks. Wrong network, malformed data, registry/guard disagreement, missing code, read failures, target-registration hash mismatch, a reorg, or an unpinned guard all fail without returning partial data. Current approval counting mirrors guard execution: only recorded fingerprints matching currently eligible registered keys count, and repeated key fingerprints count once. Quorum status does not imply a scoped executor window or authorization to execute.

Workspace names are read from raw ABI return bytes and decoded only after validating the canonical dynamic-string offset, length, total bounds and zero padding. A fatal UTF-8 decoder plus byte-for-byte re-encoding prevents malformed sequences from being silently replaced. Names are preserved exactly and validated against the B02 contract's UTF-8 rules: 1–1024 encoded bytes, valid Unicode scalar encoding, and no C0/C1 controls, line separators, or the specified bidi controls. No Unicode normalization is applied; canonically equivalent names remain distinct exact byte strings. The contract approval message represents the name as lowercase `workspace_utf8_hex=0x…`, keeping the signed envelope printable ASCII while binding the exact UTF-8 bytes. The gateway rejects unsafe or malformed names rather than truncating or rewriting them.

Guard runtime hash is required and must come from a trusted deployment record or verified artifact process. The reader also requires the independently recorded guard deployment block. Target registration code hashes are read from the guard's `TargetRegistered` logs and compared with current deployed runtime bytes. Event lookup scans forward in 1,000-block chunks from deployment, stopping at the first matching event because this guard cannot remove or re-register a target of the same kind. A target registered near deployment remains discoverable for the lifetime of the guard without scanning its entire history. If no event is found within the configurable 20,000-block default budget, the result is explicitly unavailable because history is incomplete; increase the cap for later target registrations or add a verified persistent log index before production. A target is labeled `caller-pinned-runtime-match` only when its current runtime hash matches a caller-supplied target hash. Treat that label as evidence of hash equality, not proof that the supplied hash or artifact is trustworthy. Otherwise the target is `unverified`. `proxySafety` is always `unverified`; codehash and `guard()` checks do not establish implementation semantics or hidden authority. Registry mappings are not enumerable, so workspace results do not invent entry values; query a specific account with `readRegistryEntry`.

`src/actions.ts` also prepares unsigned Diana transaction requests for the guard's typed proposal, approval, execution and withdrawal calls. It accepts no arbitrary calldata, performs no signing or broadcasting, and holds no keys. A request is not authorization or a preflight: callers must independently verify the guard using the gateway's trusted runtime pin, refresh the proposal, signer, policy, target and scoped-window state, and reconcile receipts and target readback. A caller-supplied timestamp is only a local expiry hint; the contract is authoritative.

`src/candidate-onboarding.ts` supports bounded candidate inspection and typed add/replace/register proposal construction. Signer inspection requires a fresh canonical workspace, a new signer address, a registered possession-proven ML-DSA-87 public key of the exact contract length, and a unique current fingerprint. It also fails when an existing signer key cannot pass OrrivGuard's on-chain key uniqueness scan. Target inspection requires an exact server-owned immutable-target address/hash pin, matching current code, `guard()` wiring to this guard, a successful typed read getter, no existing registration, and remaining target capacity. It returns only the address, fingerprint or runtime hash, and canonical block; it never returns candidate public-key bytes. The local server's reviewed target allowlist is explicit in code. A runtime hash entered by a request cannot create a new trusted pin.

The local authenticated HTTP adapter exposes:

- `POST /workspace/proposal` with `{ "proposalId": "0x…" }` for a direct current-state lookup. Success returns `{ proposal }`, where the proposal is freshly read through the canonical pinned gateway rather than inferred from lifecycle history.
- `POST /workspace/candidate-signer` with `{ "candidateAddress": "0x…" }` for add-signer inspection, or `{ "candidateAddress": "0x…", "currentSigner": "0x…" }` for replacement inspection. Success returns `{ address, keyFingerprint, algorithmId, possessionProven, block }`.
- `POST /workspace/candidate-target` with `{ "candidateAddress": "0x…", "kind": "pause" | "registry" }`. Success returns `{ address, kind, runtimeCodeHash, guard, block }`.

These routes require the active same-origin session, are POST-only and no-store, and reject extra fields. Direct proposal lookup is limited to 30 requests per minute per TLS socket client; each candidate inspection route has its own 20 requests per minute per client. The proposal lookup accepts no history cursor and returns the gateway's fresh canonical proposal snapshot. Candidate routes never accept public keys, hashes to trust, calldata or signing material. `/workspace/proposal-prepare` accepts the existing typed action shape for add, replace or target registration, then repeats the corresponding inspection and compares the fresh fingerprint/runtime hash before encoding. The read-only inspection response is not a reservation: chain state can change afterward, and OrrivGuard remains authoritative when the proposal is submitted or executed. Protected reads recheck membership after their chain work; if membership changed during that read, the response is 401, the current opaque session is revoked, and the secure session cookie is expired.

`src/proposal-events.ts` provides two bounded readers for a trusted guard. `createProposalEventReader(...)` retains the creation-only API and returns only `ProposalCreated`. `createProposalHistoryReader(...)` uses the history adapter (`getProposalLogs`) to discover `ProposalCreated`, `ApprovalRecorded`, `ProposalExecuted`, and `ProposalCancelled`, each tagged with its event name and decoded payload. Both readers require the configured chain, guard runtime pin and deployment block. `list(cursor?)` returns a page with its canonical block snapshot, inclusive scan range and either a deterministic continuation cursor or `complete: true`. Ranges are inclusive and at most 5,000 blocks. Empty pages that do not reach the pinned snapshot remain incomplete. Continuations keep the original snapshot and fail on a snapshot or event-block reorg; each event block hash is checked against canonical block data. Cursors are validated against state issued by the same reader instance, so keep that instance alive for the duration of pagination. The reader keeps a 4,096-cursor FIFO cache: long scans continue as newer cursors evict old ones, while a retry using an evicted cursor fails explicitly and must restart at deployment. Conflicting duplicates for the same block hash and log index fail closed. Lifecycle logs are historical records only: they do not establish current status, approvals, or authorization. Do not combine an event page with `getProposal()` as though they were one atomic read; that method takes its own snapshot. Re-read each proposal by ID and reconcile the returned status at its own block before presenting a current queue state.

`src/execution.ts` reconciles an execution transaction without signing or broadcasting. It checks the transaction body against the guard, caller executor, chain ID, zero value and exact `execute(operationId)` calldata; then verifies the canonical receipt, matching executed proposal/action and typed postcondition readback. `confirmed` means the receipt and evidence blocks were canonical at reconciliation time. It does not mean economic finality or a required confirmation depth; a later reorg remains possible. Missing reads produce `readback_unavailable`, failed transactions produce `reverted`, and hash presence alone never produces success.

`src/execution-rpc.ts` supplies the read-only viem adapter. Only viem's transaction-not-found and receipt-not-found errors become `null`; other RPC failures propagate. All three HTTP readers require HTTPS except for exact `http://localhost` or `http://127.0.0.1` endpoints, reject URL credentials and ambiguous schemes, and never print the URL. Run its fixed historical testnet reconciliation smoke (no writes, no private keys) with:

```sh
node --experimental-strip-types src/execution-smoke.ts
```

The execution smoke defaults to the historical public operation above. To reconcile another read-only operation, set `ORRIV_GUARD_ADDRESS`, `ORRIV_GUARD_RUNTIME_CODE_HASH`, `ORRIV_GUARD_DEPLOYMENT_BLOCK`, `ORRIV_OPERATION_ID`, `ORRIV_TRANSACTION_HASH`, and `ORRIV_EXPECTED_EXECUTOR`. The expected action remains a registry-entry enable; set `ORRIV_REGISTRY_TARGET_ADDRESS` and `ORRIV_REGISTRY_ENTRY_ACCOUNT` to its exact target and account. `ORRIV_DIANA_RPC_URL` may select another HTTPS Diana endpoint and is never printed. The script checks the receipt, proposal/action, authorized executor, and target readback; it sends no transaction. The guard read validates the on-chain workspace name's UTF-8 and preserves its bytes; it does not compare the name with an independently supplied expected value.

Optionally set `ORRIV_DIANA_RPC_URL` to another HTTPS Diana endpoint. The sample uses public deployment pins and an earlier registry execution receipt.

The package does not include wallet integration, approval submission, or a complete B04/B05 application flow. Chain reads use public data only.

## Checks

Install the root project dependencies with `npm ci` from the repository root, then run `npm ci` from this directory. The root TypeScript project excludes this package; its checks run separately here. Run the fixture-backed boundary tests:

```sh
npm test
npm run typecheck
```

Run a read-only live Diana smoke by supplying the public guard address, independently trusted guard runtime hash, and guard deployment block. Optional target allowlist values should come from the verified immutable bundle artifacts, not from the same live read:

```sh
ORRIV_GUARD_ADDRESS=0x... \
ORRIV_GUARD_RUNTIME_CODE_HASH=0x... \
ORRIV_GUARD_DEPLOYMENT_BLOCK=123456 \
ORRIV_PAUSE_TARGET_ADDRESS=0x... \
ORRIV_PAUSE_TARGET_RUNTIME_CODE_HASH=0x... \
ORRIV_REGISTRY_TARGET_ADDRESS=0x... \
ORRIV_REGISTRY_TARGET_RUNTIME_CODE_HASH=0x... \
ORRIV_REGISTRY_ENTRY_ACCOUNT=0x... \
npm run smoke
```

`ORRIV_DIANA_RPC_URL` may select another HTTPS Diana endpoint; it is never printed. `ORRIV_PROPOSAL_ID` optionally adds one proposal read. `ORRIV_REGISTRY_ENTRY_ACCOUNT` optionally reads that address from the configured registry target. `ORRIV_REGISTRATION_SCAN_MAX_BLOCKS` can raise the bounded event scan window when needed. The smoke emits public addresses, key fingerprints, state, code hashes and snapshot blocks. It sends no transaction.

Run proposal event discovery against the same trusted guard inputs with:

```sh
ORRIV_GUARD_ADDRESS=0x... \
ORRIV_GUARD_RUNTIME_CODE_HASH=0x... \
ORRIV_GUARD_DEPLOYMENT_BLOCK=123456 \
ORRIV_PROPOSAL_PAGE_BLOCKS=5000 \
node --experimental-strip-types src/proposal-events-smoke.ts
```

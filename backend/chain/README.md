# Diana read-only chain gateway

This package provides a server-side, read-only boundary for the deployed OrrivGuard on Diana EVM (chain ID 9800). `createDianaGateway(reader, guardAddress, expectedGuardRuntimeCodeHash, callerPinnedImmutableTargetRuntimeHashes?)` exposes:

- `getWorkspace()`: guard/workspace identity, executor, policy thresholds and epoch, signer registry/possession status and fingerprints, plus registered targets with guard wiring and current runtime hash.
- `getProposal(bytes32)`: decoded typed action, terminal/pending status, expiry and policy epoch, raw approval count, and effective current distinct approval count. A proposal ID is recomputed from its immutable tuple before returning it.
- `readRegistryEntry(target, account)`: one typed registry getter, after checking that the target is registered, wired to this guard, and still matches its registration event code hash.

Each public read takes one latest block snapshot and pins all contract, bytecode, and key-registry reads to its block hash with EIP-1898 `requireCanonical`. It checks the block hash again before returning, so a reorg during the read fails closed. Wrong network, malformed data, registry/guard disagreement, missing code, read failures, target-registration hash mismatch, a reorg, or an unpinned guard all fail without returning partial data. Current approval counting mirrors guard execution: only recorded fingerprints matching currently eligible registered keys count, and repeated key fingerprints count once. Quorum status does not imply a scoped executor window or authorization to execute.

Guard runtime hash is required and must come from a trusted deployment record or verified artifact process. The reader also requires the independently recorded guard deployment block. Target registration code hashes are read from the guard's `TargetRegistered` logs and compared with current deployed runtime bytes. Event lookup scans forward in 1,000-block chunks from deployment, stopping at the first matching event because this guard cannot remove or re-register a target of the same kind. A target registered near deployment remains discoverable for the lifetime of the guard without scanning its entire history. If no event is found within the configurable 20,000-block default budget, the result is explicitly unavailable because history is incomplete; increase the cap for later target registrations or add a verified persistent log index before production. A target is labeled `caller-pinned-runtime-match` only when its current runtime hash matches a caller-supplied target hash. Treat that label as evidence of hash equality, not proof that the supplied hash or artifact is trustworthy. Otherwise the target is `unverified`. `proxySafety` is always `unverified`; codehash and `guard()` checks do not establish implementation semantics or hidden authority. Registry mappings are not enumerable, so workspace results do not invent entry values; query a specific account with `readRegistryEntry`.

`src/actions.ts` also prepares unsigned Diana transaction requests for the guard's typed proposal, approval, execution and withdrawal calls. It accepts no arbitrary calldata, performs no signing or broadcasting, and holds no keys. A request is not authorization or a preflight: callers must independently verify the guard using the gateway's trusted runtime pin, refresh the proposal, signer, policy, target and scoped-window state, and reconcile receipts and target readback. A caller-supplied timestamp is only a local expiry hint; the contract is authoritative.

The package does not include wallet integration, approval submission, or a complete B04/B05 application flow. Chain reads use public data only.

## Checks

Run the fixture-backed boundary tests:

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

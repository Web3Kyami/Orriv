# Orriv Guard signer

This Diana-only command-line tool reviews one existing `OrrivGuard` proposal and produces one off-chain approval artifact for one registered signer. It reads the live `approvalMessage(bytes32,address)` from the Diana EVM endpoint and signs those exact bytes with one local ML-DSA-87 key. It does not submit or broadcast a transaction.

Before asking for confirmation, it verifies chain ID 9800, the pinned guard runtime against the local compiler artifact after substituting the live executor immutable, the pending proposal tuple and recomputed proposal ID, policy epoch, expiry, signer membership and current key fingerprint, duplicate state, current distinct approval quorum, and exact message fields against the proposal. Stale prior approvals do not count toward quorum. It checks the action-specific target, signer candidate, or cancellation victim before displaying the full review.

The signed message encodes the workspace as `workspace_utf8_hex=0x<lowercase UTF-8 bytes>`. The signer decodes and compares the exact live `workspaceName()` bytes without Unicode normalization. Names must be valid UTF-8 and at most 1024 bytes; C0/C1 controls, line separators, and bidi formatting controls are rejected. Review output quotes the Unicode name to keep terminal display unambiguous; ZWJ sequences such as emoji are allowed.

Pause, unpause, registry mutation, and target registration actions require an independently pinned target runtime and matching compiler artifact. The tool validates runtime bytes after immutable substitution, guard wiring, current registration state, and typed target-state readback. These checks are for the bundled immutable targets; proxy implementation changes cannot be detected from a stable proxy runtime hash.

Confirmation requires actual terminal stdin and stdout and the exact input `SIGN`. The selected local key file must be a regular file owned by the current user with mode `0600`; symlinks are rejected. The tool opens no key before review confirmation, does not print key material, and writes one new mode-`0600` JSON envelope without replacing an existing path. The envelope contains approval calldata and a signature, so treat it as sensitive approval material.

## Run

Build the contracts first so the compiler artifacts exist:

```sh
cd contracts
forge build
cd ../tools/orriv-guard-signer
```

Run from this directory with public deployment values, a trusted compiler artifact, and the user's local key path:

```sh
go run . \
  -guard 0x<deployed-orriv-guard> \
  -proposal-id 0x<existing-bytes32-proposal-id> \
  -signer 0x<one-registered-signer> \
  -key-file /path/to/one-local-0600-pq-key.hex \
  -guard-code-hash 0x<independently-pinned-runtime-keccak256> \
  -pause-target-code-hash 0x<independently-pinned-pause-target-runtime-keccak256> \
  -registry-target-code-hash 0x<independently-pinned-registry-target-runtime-keccak256> \
  -out /path/to/new-one-signer-approval.json
```

Default artifact paths are `../../contracts/out/OrrivGuard.sol/OrrivGuard.json`, `../../contracts/out/PauseTarget.sol/PauseTarget.json`, and `../../contracts/out/RegistryTarget.sol/RegistryTarget.json`. Use `-guard-artifact`, `-pause-target-artifact`, or `-registry-target-artifact` to specify artifacts elsewhere. Target runtime pins are required only for actions that reference those targets. Obtain all code-hash pins independently from a trusted deployment record; the tool cannot establish that a supplied pin or local artifact is trustworthy. Piped or redirected confirmation fails closed.

## Scope and verification limits

This is a local signer for Diana, not a wallet integration, transaction broadcaster, general-purpose signer, or complete Orriv application flow. The Unicode-name format was exercised with separate signer reviews and verified by Diana; the two resulting approvals were recorded in transactions `0x1b137dc24320ff76fd2d16fced5645b53067a72248ac856b0230c60b1a773d4b` and `0xabfabe1779c514b4388e3c7497183f1e1de29b73916e3c90db1f84c4e32555eb`. A separate executor submitted them and executed the approved registry change. Automated tests use synthetic approvals and dummy key material, and mock registry/verifier behavior where required. They do not prove production-provider behavior, deployed-artifact provenance, or a complete live application flow.

Run tests and static checks from this directory:

```sh
go test -count=1 ./...
go vet ./...
```

# Why I built Orriv

Most contract administration still ends at a familiar question: does this wallet have permission to call the function? If the answer is yes, possession of that wallet's classical key can be enough to pause an application, change a registry or modify who controls the system.

QoreChain changes the first part of that model. On Diana, an EVM account needs a registered post-quantum key and a live authorization window before its classical EVM transactions are accepted. That window can limit time, transaction count, value and allowed targets. It is a useful boundary around the executor, but it does not express a team decision such as “two registered signers must approve this exact unpause operation.”

Orriv handles that second question.

## The product

Orriv is a workspace for compatible application contracts whose sensitive operations need independent post-quantum approval. An operator proposes one typed action. Registered signers review the exact message for that proposal and produce separate ML-DSA-87 approvals with their own local keys. The designated executor can submit the action only after the guard confirms the required current, distinct quorum.

The workspace keeps the important evidence separate:

- what action is proposed;
- which target and arguments it contains;
- which approval policy applies;
- which current registered keys have approved it;
- whether the executor's Diana window can cover the transaction;
- whether the receipt matches the intended guard call; and
- whether the target actually changed afterwards.

That last distinction matters. A wallet prompt or transaction hash is not an outcome. Orriv checks the receipt and then performs a separate typed read of the target state.

## Why QoreChain is essential

The post-quantum enforcement sits in the contract path. Orriv uses Diana's active `pqcVerify` precompile to verify ML-DSA-87 signatures and `pqcKeyStatus` to read each account's current registered, possession-proven key. The guard binds every approval to Diana, the guard, workspace, executor, proposal, complete typed action, signer, current key fingerprint, policy epoch, nonce and expiry.

The executor is protected at a different layer. A QoreChain EVM authorization window is opened through a hybrid-signed native transaction and limits the executor's later EVM activity. Orriv then requires the application-level approval quorum before the guard can call the target. An open window alone is insufficient, and a complete Orriv quorum does not open a window.

Those two boundaries are complementary:

1. QoreChain limits what the EVM key may attempt.
2. Orriv decides whether a particular protected operation has enough independent approval.

## Why a compatible-contract guard

I chose a small, explicit contract boundary instead of claiming Orriv can secure arbitrary deployed contracts.

The bundled pause and registry targets expose only one privileged authority: their immutable Orriv guard. The guard supports a fixed set of typed actions and no generic `call(bytes)` escape hatch. Signer, threshold and target changes go through the same governed proposal mechanism as application actions.

This is narrower than a general smart-account or treasury product, and that is intentional. Orriv cannot wrap a legacy contract that still has an owner bypass. Runtime code hashes and `guard()` wiring cannot prove that a proxy implementation is safe. A target has to be designed and reviewed for the authority model.

## How it fits with familiar alternatives

[Safe](https://help.safe.global/articles/1038062742-what-safe-setup-should-i-use) supports multi-owner threshold workflows. [OpenZeppelin AccessControl](https://docs.openzeppelin.com/contracts/5.x/access-control) supplies role-based permission building blocks for application contracts. Orriv's demonstrated scope is neither a general smart account nor a general access-control library.

It focuses on operation-specific ML-DSA-87 approvals from Diana-registered keys, enforced by a compatible target guard and combined with QoreChain's scoped EVM admission model. The current implementation also treats signer-key eligibility, policy epochs, exact action encoding and post-execution target readback as first-class parts of the workflow.

## What the build demonstrates

The current Diana deployment includes one Orriv guard and two immutable compatible targets: an application pause target and a registry target.

The integrated local application completed a real unpause flow on Diana testnet:

1. it created a typed proposal;
2. two separately reviewed local ML-DSA-87 signers approved the exact message;
3. the configured executor submitted the authorized operation;
4. the receipt succeeded at block `11068110`; and
5. an independent `paused()` read confirmed the target changed from paused to unpaused.

The guard was also tested with a live executor window and insufficient approval. Execution simulations at zero and one approval returned `InsufficientApprovals()`, and the target stayed unchanged. Direct target calls returned `OnlyGuard()`. These denials were `eth_call` simulations under real chain state, not mined reverted transactions.

The second target was exercised separately with a two-approval registry update and independent entry-state readback. Together, the two targets show that the guard is not hardcoded to one pause button while still staying inside a reviewed typed-action boundary.

The public Vercel application adds signed sessions, fresh workspace membership checks, canonical chain reads, proposal history, typed transaction preparation and receipt reconciliation backed by shared Neon session state. The walletless demo uses separate state and providers so a judge can complete the product journey without project signing keys or test QOR.

## What I would trust it for today

Today, Orriv is evidence that this model can be built and exercised on Diana testnet. It is useful as a concrete reference for teams exploring protected administration of compatible application contracts. The contracts, gateway, local signer and interface show where the authority, key, policy and receipt checks belong.

I would not present the current deployment as production-ready. It has a fixed executor and a 2-of-2 governance threshold, so loss of either signer prevents recovery. QoreX transaction signing and a complete fresh transaction through the public browser deployment have not been verified. The two QCAI reports are automated analyses, not a formal security audit. Recovery, migration and arbitrary proxy safety remain outside the demonstrated boundary.

Those limits are part of the product decision, not hidden implementation trivia. Orriv is deliberately honest about which state is proposed, approved, executable, confirmed or still unverified.

The full architecture, test paths, Diana addresses and transaction evidence are in the [README](README.md). Finding dispositions and both dated QCAI reports are in [docs/AUDIT.md](docs/AUDIT.md).

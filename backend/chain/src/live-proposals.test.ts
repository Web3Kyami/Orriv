import assert from "node:assert/strict";
import test from "node:test";
import { getAddress, type Address, type Hex } from "viem";
import {
  addSignerAction,
  cancelAction,
  pauseAction,
  prepareProposeRequest,
  registerPauseTargetAction,
  removeSignerAction,
  replaceSignerAction,
  setEntryAction,
  setThresholdAction,
} from "./actions.ts";
import { ChainReadError, DIANA_CHAIN_ID, type ProposalSnapshot, type WorkspaceSnapshot } from "./index.ts";
import { LiveProposalError, createLiveProposalService, type GuardAction, type LiveProposalGateway } from "./live-proposals.ts";
import type { SessionIdentity } from "./session-auth.ts";

const guard = getAddress("0x6268EB922444274C3Ee73d7F475a328f52c35c0F");
const pauseTarget = getAddress("0x973Db53F7A99C8FD3B19790dd37A814C48367ca9");
const registryTarget = getAddress("0x4E6813745cf00A054D4F4C40C252C0D9B1faB5B8");
const signerA = getAddress("0x00000000000000000000000000000000000000a1");
const signerB = getAddress("0x00000000000000000000000000000000000000b2");
const signerC = getAddress("0x00000000000000000000000000000000000000c3");
const executor = getAddress("0x00000000000000000000000000000000000000e0");
const outsider = getAddress("0x00000000000000000000000000000000000000f0");
const hash = `0x${"a".repeat(64)}` as Hex;
const codeHash = `0x${"b".repeat(64)}` as Hex;
const otherHash = `0x${"c".repeat(64)}` as Hex;
const proposalId = `0x${"d".repeat(64)}` as Hex;
const snapshotTimestamp = 1_800_000_000n;
const expiry = snapshotTimestamp + 600n;

function signer(address: Address) {
  return { address, eligible: true, registered: true, possessionProven: true, algorithmId: 1, keyFingerprint: hash };
}

function workspace(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    chainId: DIANA_CHAIN_ID,
    block: { number: 123n, hash, timestamp: snapshotTimestamp },
    guard: { address: guard, workspaceId: guard, workspaceName: "Orriv Diana", executor, runtimeCodeHash: codeHash },
    policy: { epoch: 4n, pause: 1, unpause: 2, registry: 2, governance: 2 },
    signers: [signer(signerA), signer(signerB), signer(signerC)],
    targets: [
      { kind: "pause", address: pauseTarget, registered: true, guard, runtimeCodeHash: codeHash,
        compatibilityAssurance: "caller-pinned-runtime-match", proxySafety: "unverified", paused: false, registryReadbackAvailable: false },
      { kind: "registry", address: registryTarget, registered: true, guard, runtimeCodeHash: codeHash,
        compatibilityAssurance: "caller-pinned-runtime-match", proxySafety: "unverified", registryReadbackAvailable: false },
    ],
    ...overrides,
  };
}

function proposal(overrides: Partial<ProposalSnapshot> = {}): ProposalSnapshot {
  return {
    chainId: DIANA_CHAIN_ID,
    block: { number: 123n, hash, timestamp: snapshotTimestamp },
    proposalId,
    proposer: signerA,
    nonce: 1n,
    expiry: snapshotTimestamp + 3600n,
    policyEpoch: 4n,
    rawApprovalCount: 0,
    requiredApprovals: 2,
    validApprovalCount: 0,
    status: "pending",
    expiredAtSnapshot: false,
    staleAtSnapshot: false,
    quorumMet: false,
    action: {
      kind: 0, kindName: "pause", target: pauseTarget, account: getAddress("0x0000000000000000000000000000000000000000"), flag: false,
      thresholdKind: 0, threshold: 0,
      signer: getAddress("0x0000000000000000000000000000000000000000"),
      replacement: getAddress("0x0000000000000000000000000000000000000000"),
      cancelProposal: `0x${"0".repeat(64)}`, expectedFingerprint: `0x${"0".repeat(64)}`, expectedTargetCodeHash: `0x${"0".repeat(64)}`,
    },
    ...overrides,
  };
}

function setup(overrides: {
  workspace?: () => Promise<WorkspaceSnapshot>;
  proposal?: () => Promise<ProposalSnapshot>;
  candidateOnboarding?: import("./candidate-onboarding.ts").CandidateOnboardingInspector;
} = {}) {
  let workspaceReads = 0;
  const proposalIds: string[] = [];
  const gateway: LiveProposalGateway = {
    getWorkspace: async () => {
      workspaceReads++;
      return overrides.workspace ? overrides.workspace() : workspace();
    },
    getProposal: async id => {
      proposalIds.push(id);
      return overrides.proposal ? overrides.proposal() : proposal();
    },
  };
  const service = createLiveProposalService({ guardAddress: guard, expectedGuardRuntimeCodeHash: codeHash, immutableTargets: { [pauseTarget]: codeHash, [registryTarget]: codeHash }, gateway, candidateOnboarding: overrides.candidateOnboarding });
  const identity: SessionIdentity = { address: signerA, workspaceId: guard, chainId: DIANA_CHAIN_ID };
  return { service, identity, proposalIds, get workspaceReads() { return workspaceReads; } };
}

async function expectCode(promise: Promise<unknown>, code: LiveProposalError["code"]): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof LiveProposalError && error.code === code);
}

test("supported typed actions return only the fixed unsigned prepareProposeRequest shape", async () => {
  const context = setup();
  const { service, identity, proposalIds } = context;
  const request = await service.prepare({ identity, action: pauseAction(pauseTarget), expiry });
  assert.deepEqual(request, prepareProposeRequest(guard, pauseAction(pauseTarget), expiry, snapshotTimestamp));
  assert.deepEqual(Object.keys(request).sort(), ["chainId", "data", "to", "value"]);
  assert.equal(context.workspaceReads, 1);
  assert.deepEqual(proposalIds, []);

  const setEntry = await service.prepare({ identity, action: setEntryAction(registryTarget, signerC, true), expiry });
  assert.equal(setEntry.to, guard);
  const threshold = await service.prepare({ identity, action: setThresholdAction("unpause", 2), expiry });
  assert.equal(threshold.to, guard);
  const remove = await service.prepare({ identity, action: removeSignerAction(signerC), expiry });
  assert.equal(remove.to, guard);
});

test("server-owned workspace, fresh account membership, chain and runtime pins are enforced", async () => {
  const base = workspace();
  const otherGuard = getAddress("0x0000000000000000000000000000000000000abc");
  for (const candidate of [
    workspace({ chainId: 1 as unknown as WorkspaceSnapshot["chainId"] }),
    workspace({ guard: { ...base.guard, address: otherGuard, workspaceId: otherGuard } }),
    workspace({ guard: { ...base.guard, runtimeCodeHash: otherHash } }),
    workspace({ signers: [signer(signerB), signer(signerC)] }),
  ]) {
    const { service, identity } = setup({ workspace: async () => candidate });
    await expectCode(service.prepare({ identity, action: pauseAction(pauseTarget), expiry }),
      Number(candidate.chainId) === 1 ? "WRONG_NETWORK" : candidate.guard.runtimeCodeHash !== codeHash ? "WRONG_WORKSPACE" :
        candidate.guard.address !== guard ? "WRONG_WORKSPACE" : "UNAUTHORIZED");
  }

  const { service } = setup();
  await expectCode(service.prepare({
    identity: { address: outsider, workspaceId: guard, chainId: DIANA_CHAIN_ID },
    action: pauseAction(pauseTarget), expiry,
  }), "UNAUTHORIZED");
  await expectCode(service.prepare({
    identity: { address: signerA, workspaceId: registryTarget, chainId: DIANA_CHAIN_ID },
    action: pauseAction(pauseTarget), expiry,
  }), "WRONG_WORKSPACE");

  const executorContext = setup();
  const executorRequest = await executorContext.service.prepare({
    identity: { address: executor, workspaceId: guard, chainId: DIANA_CHAIN_ID },
    action: pauseAction(pauseTarget), expiry,
  });
  assert.equal(executorRequest.to, guard);
});

test("typed targets must be registered for the matching action kind and guard", async () => {
  const { service, identity } = setup();
  await expectCode(service.prepare({ identity, action: pauseAction(registryTarget), expiry }), "TARGET_NOT_REGISTERED");
  await expectCode(service.prepare({ identity, action: setEntryAction(pauseTarget, signerC, true), expiry }), "TARGET_NOT_REGISTERED");

  const wrongWiring = workspace({ targets: [{
    kind: "pause", address: pauseTarget, registered: true,
    guard: registryTarget, runtimeCodeHash: codeHash,
    compatibilityAssurance: "unverified", proxySafety: "unverified", paused: false, registryReadbackAvailable: false,
  }] });
  const mismatched = setup({ workspace: async () => wrongWiring });
  await expectCode(mismatched.service.prepare({ identity: mismatched.identity, action: pauseAction(pauseTarget), expiry }), "TARGET_NOT_REGISTERED");
  const unpinned = workspace();
  unpinned.targets[0]!.compatibilityAssurance = "unverified";
  const withoutPin = setup({ workspace: async () => unpinned });
  await expectCode(withoutPin.service.prepare({ identity: withoutPin.identity, action: pauseAction(pauseTarget), expiry }), "TARGET_NOT_REGISTERED");
});

test("expiry and policy limits use the current pinned workspace timestamp and state", async () => {
  const { service, identity } = setup();
  await expectCode(service.prepare({ identity, action: pauseAction(pauseTarget), expiry: snapshotTimestamp }), "INVALID_REQUEST");
  await expectCode(service.prepare({ identity, action: pauseAction(pauseTarget), expiry: snapshotTimestamp + 30n * 86400n + 1n }), "INVALID_REQUEST");
  await expectCode(service.prepare({ identity, action: pauseAction(pauseTarget), expiry: Number(expiry) as never }), "INVALID_REQUEST");
  await expectCode(service.prepare({ identity, action: setThresholdAction("unpause", 3), expiry }), "INVALID_POLICY");

  const advanced = workspace({ block: { number: 124n, hash: otherHash, timestamp: snapshotTimestamp + 1200n } });
  const latest = setup({ workspace: async () => advanced });
  const advancedExpiry = advanced.block.timestamp + 600n;
  const expected = prepareProposeRequest(guard, pauseAction(pauseTarget), advancedExpiry, advanced.block.timestamp);
  const request = await latest.service.prepare({ identity: latest.identity, action: pauseAction(pauseTarget), expiry: advancedExpiry });
  assert.deepEqual(request, expected);
});

test("cancellation requires pending proposal evidence at the same pinned snapshot", async () => {
  const { service, identity, proposalIds } = setup();
  const request = await service.prepare({ identity, action: cancelAction(proposalId), expiry });
  assert.equal(request.to, guard);
  assert.deepEqual(proposalIds, [proposalId]);

  const stale = setup({ proposal: async () => proposal({ block: { number: 124n, hash: otherHash, timestamp: snapshotTimestamp + 1n } }) });
  await expectCode(stale.service.prepare({ identity: stale.identity, action: cancelAction(proposalId), expiry }), "STALE_SNAPSHOT");

  const terminal = setup({ proposal: async () => proposal({ status: "executed" }) });
  await expectCode(terminal.service.prepare({ identity: terminal.identity, action: cancelAction(proposalId), expiry }), "PROPOSAL_NOT_PENDING");
});

test("candidate actions require fresh server inspection and arbitrary fields are rejected", async () => {
  const { service, identity } = setup();
  await expectCode(service.prepare({ identity, action: addSignerAction(outsider, hash), expiry }), "UNSUPPORTED_ACTION");
  await expectCode(service.prepare({ identity, action: { ...pauseAction(pauseTarget), calldata: "0xdeadbeef" } as unknown as GuardAction, expiry }), "INVALID_REQUEST");

  let signerInspections = 0;
  let replacementInspections = 0;
  let targetInspections = 0;
  const candidateOnboarding = {
    inspectSigner: async (_identity: SessionIdentity, address: string) => {
      signerInspections++;
      return { address: getAddress(address), keyFingerprint: hash, algorithmId: 1 as const, possessionProven: true as const, block: workspace().block };
    },
    inspectReplacement: async (_identity: SessionIdentity, _current: string, address: string) => {
      replacementInspections++;
      return { address: getAddress(address), keyFingerprint: hash, algorithmId: 1 as const, possessionProven: true as const, block: workspace().block };
    },
    inspectTarget: async (_identity: SessionIdentity, address: string, kind: "pause" | "registry") => {
      targetInspections++;
      return { address: getAddress(address), kind, runtimeCodeHash: codeHash, guard, block: workspace().block };
    },
  };
  const prepared = setup({ candidateOnboarding });
  assert.equal((await prepared.service.prepare({ identity: prepared.identity, action: addSignerAction(outsider, hash), expiry })).to, guard);
  assert.equal((await prepared.service.prepare({ identity: prepared.identity, action: replaceSignerAction(signerC, outsider, hash), expiry })).to, guard);
  assert.equal((await prepared.service.prepare({ identity: prepared.identity, action: registerPauseTargetAction(outsider, codeHash), expiry })).to, guard);
  assert.equal(signerInspections, 1);
  assert.equal(replacementInspections, 1);
  assert.equal(targetInspections, 1);

  const staleFingerprint = setup({ candidateOnboarding: { ...candidateOnboarding,
    inspectSigner: async (_identity, address) => ({ address: getAddress(address), keyFingerprint: otherHash, algorithmId: 1, possessionProven: true, block: workspace().block }),
  } });
  await expectCode(staleFingerprint.service.prepare({ identity: staleFingerprint.identity, action: addSignerAction(outsider, hash), expiry }), "INVALID_POLICY");
});

test("gateway failures fail closed without returning a partially prepared request", async () => {
  const { service, identity } = setup({ workspace: async () => { throw new ChainReadError("CHAIN_UNAVAILABLE", "private RPC detail"); } });
  await expectCode(service.prepare({ identity, action: pauseAction(pauseTarget), expiry }), "CHAIN_UNAVAILABLE");
});

test("a runtime pin without separately reviewed immutable target evidence cannot prepare a write", async () => {
  const service = createLiveProposalService({ guardAddress: guard, expectedGuardRuntimeCodeHash: codeHash, immutableTargets: {}, gateway: { getWorkspace: async () => workspace(), getProposal: async () => proposal() } });
  await expectCode(service.prepare({ identity: { address: signerA, workspaceId: guard, chainId: DIANA_CHAIN_ID }, action: pauseAction(pauseTarget), expiry }), "TARGET_NOT_REGISTERED");
});

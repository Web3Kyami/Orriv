import assert from "node:assert/strict";
import test from "node:test";
import { getAddress, type Address, type Hex } from "viem";
import { pauseAction, replaceSignerAction, setEntryAction, prepareExecuteRequest } from "./actions.ts";
import { reconcileExecution, type ExecutionChainReader, type ExecutionGateway, type ReconcileExecutionInput } from "./execution.ts";
import type { BlockSnapshot, ProposalSnapshot, TargetSnapshot, WorkspaceSnapshot } from "./index.ts";

const guard = getAddress("0x6268EB922444274C3Ee73d7F475a328f52c35c0F");
const executor = getAddress("0x8d49a12c60Dd950B083bDf1fD0b14CA5e7304B4C");
const target = getAddress("0x973Db53F7A99C8FD3B19790dd37A814C48367ca9");
const registry = getAddress("0x4E6813745cf00A054D4F4C40C252C0D9B1faB5B8");
const account = getAddress("0xad043243de11b7a43c3a46c7eb82ac0c7276a04f");
const operationId = ("0x" + "1".repeat(64)) as Hex;
const txHash = ("0x" + "2".repeat(64)) as Hex;
const guardHash = ("0x" + "3".repeat(64)) as Hex;
const targetHash = ("0x" + "4".repeat(64)) as Hex;
const otherHash = ("0x" + "5".repeat(64)) as Hex;
const blockHash = ("0x" + "6".repeat(64)) as Hex;
const receiptBlock: BlockSnapshot = { number: 100n, hash: blockHash, timestamp: 1_800_000_000n };
const proposalBlock: BlockSnapshot = { number: 102n, hash: ("0x" + "7".repeat(64)) as Hex, timestamp: 1_800_000_002n };
const workspaceBlock: BlockSnapshot = { number: 103n, hash: ("0x" + "8".repeat(64)) as Hex, timestamp: 1_800_000_003n };

function pauseSnapshot(kind = 0, paused = true): TargetSnapshot {
  return { kind: "pause", address: target, registered: true, guard, runtimeCodeHash: targetHash, compatibilityAssurance: "unverified", proxySafety: "unverified", paused, registryReadbackAvailable: false };
}

function registrySnapshot(): TargetSnapshot {
  return { kind: "registry", address: registry, registered: true, guard, runtimeCodeHash: targetHash, compatibilityAssurance: "unverified", proxySafety: "unverified", registryReadbackAvailable: true };
}

function workspace(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    chainId: 9800,
    block: workspaceBlock,
    guard: { address: guard, workspaceId: guard, workspaceName: "Test", executor, runtimeCodeHash: guardHash },
    policy: { epoch: 4n, pause: 1, unpause: 2, registry: 2, governance: 2 },
    signers: [],
    targets: [pauseSnapshot()],
    ...overrides,
  };
}

function proposal(actionKind = 0, actionOverrides: Partial<ProposalSnapshot["action"]> = {}, overrides: Partial<ProposalSnapshot> = {}): ProposalSnapshot {
  return {
    chainId: 9800,
    block: proposalBlock,
    proposalId: operationId,
    proposer: executor,
    nonce: 1n,
    expiry: 1_800_001_000n,
    policyEpoch: 4n,
    rawApprovalCount: 1,
    requiredApprovals: 1,
    validApprovalCount: 1,
    status: "executed",
    expiredAtSnapshot: false,
    staleAtSnapshot: false,
    quorumMet: false,
    action: {
      kind: actionKind,
      kindName: actionKind === 0 ? "pause" : "setEntry",
      target: actionKind === 0 ? target : registry,
      account: actionKind === 0 ? "0x0000000000000000000000000000000000000000" : account,
      flag: actionKind === 1,
      thresholdKind: 0,
      threshold: 0,
      signer: "0x0000000000000000000000000000000000000000",
      replacement: "0x0000000000000000000000000000000000000000",
      cancelProposal: ("0x" + "0".repeat(64)) as Hex,
      expectedFingerprint: ("0x" + "0".repeat(64)) as Hex,
      expectedTargetCodeHash: ("0x" + "0".repeat(64)) as Hex,
      ...actionOverrides,
    },
    ...overrides,
  };
}

const action = pauseAction(target);
const input: ReconcileExecutionInput = {
  guard,
  trustedGuardRuntimeCodeHash: guardHash,
  operationId,
  transactionHash: txHash,
  expectedExecutor: executor,
  action,
  expectedPostcondition: { kind: "paused", target, paused: true },
};

function chainReader(overrides: Partial<ExecutionChainReader> = {}): ExecutionChainReader {
  return {
    getChainId: async () => 9800,
    getTransaction: async (hash) => ({ hash, chainId: 9800, to: guard, from: executor, input: prepareExecuteRequest(guard, operationId).data, value: 0n }),
    getReceipt: async (hash) => ({ transactionHash: hash, status: "success", blockNumber: receiptBlock.number, blockHash: receiptBlock.hash }),
    getBlock: async (number) => number === 100n ? receiptBlock : number === 102n ? proposalBlock : workspaceBlock,
    ...overrides,
  };
}

function gateway(overrides: Partial<ExecutionGateway> = {}): ExecutionGateway {
  return {
    getWorkspace: async () => workspace(),
    getProposal: async () => proposal(),
    readRegistryEntry: async (_target, accountAddress) => ({ block: workspaceBlock, target: registrySnapshot(), account: accountAddress as typeof account, enabled: true }),
    ...overrides,
  };
}

test("confirms only exact execute transaction plus canonical executed proposal and pause postcondition", async () => {
  const result = await reconcileExecution(chainReader(), gateway(), input);
  assert.equal(result.status, "confirmed");
  assert.equal(result.receiptBlock?.number, 100n);
  assert.equal(result.proposalSnapshotBlock?.number, 102n);
  assert.equal(result.postconditionSnapshotBlock?.number, 103n);
  assert.deepEqual(result.observedPostcondition, { paused: true, runtimeCodeHash: targetHash, proxySafety: "unverified" });
});

test("does not infer success from an unknown hash or unmined transaction", async () => {
  assert.equal((await reconcileExecution(chainReader({ getTransaction: async () => null, getReceipt: async () => null }), gateway(), input)).status, "unknown");
  assert.equal((await reconcileExecution(chainReader({ getReceipt: async () => null }), gateway(), input)).status, "pending");
});

test("an unmined transaction with the wrong body is a mismatch, not pending", async () => {
  const result = await reconcileExecution(chainReader({
    getTransaction: async (hash) => ({ hash, chainId: 9800, to: target, from: executor, input: "0xdeadbeef", value: 0n }),
    getReceipt: async () => null,
  }), gateway(), input);
  assert.equal(result.status, "mismatch");
});

test("rejects transactions with wrong sender, calldata, value, or recipient", async () => {
  const wrongFrom = chainReader({ getTransaction: async (hash) => ({ hash, chainId: 9800, to: guard, from: target, input: prepareExecuteRequest(guard, operationId).data, value: 0n }) });
  assert.equal((await reconcileExecution(wrongFrom, gateway(), input)).status, "mismatch");
  const wrongCall = chainReader({ getTransaction: async (hash) => ({ hash, chainId: 9800, to: guard, from: executor, input: "0xdeadbeef", value: 0n }) });
  assert.equal((await reconcileExecution(wrongCall, gateway(), input)).status, "mismatch");
  const wrongValue = chainReader({ getTransaction: async (hash) => ({ hash, chainId: 9800, to: guard, from: executor, input: prepareExecuteRequest(guard, operationId).data, value: 1n }) });
  assert.equal((await reconcileExecution(wrongValue, gateway(), input)).status, "mismatch");
  const wrongTo = chainReader({ getTransaction: async (hash) => ({ hash, chainId: 9800, to: target, from: executor, input: prepareExecuteRequest(guard, operationId).data, value: 0n }) });
  assert.equal((await reconcileExecution(wrongTo, gateway(), input)).status, "mismatch");
});

test("checks the expected executor against trusted guard configuration", async () => {
  const result = await reconcileExecution(chainReader(), gateway({ getWorkspace: async () => workspace({ guard: { ...workspace().guard, executor: target } }) }), input);
  assert.equal(result.status, "mismatch");
  assert.match(result.reason, /authorized executor/);
});

test("a canonical reverted execute receipt is reported as reverted", async () => {
  const result = await reconcileExecution(chainReader({ getReceipt: async (hash) => ({ transactionHash: hash, status: "reverted", blockNumber: 100n, blockHash }) }), gateway(), input);
  assert.equal(result.status, "reverted");
});

test("unknown receipt status cannot enter success readback", async () => {
  const result = await reconcileExecution(chainReader({
    getReceipt: async (hash) => ({ transactionHash: hash, status: "pending" as never, blockNumber: 100n, blockHash }),
  }), gateway(), input);
  assert.equal(result.status, "readback_unavailable");
});

test("does not confirm receipt when its block is reorganized", async () => {
  const result = await reconcileExecution(chainReader({ getBlock: async (number) => number === 100n ? { ...receiptBlock, hash: otherHash } : number === 102n ? proposalBlock : workspaceBlock }), gateway(), input);
  assert.equal(result.status, "mismatch");
  assert.match(result.reason, /receipt block is not canonical/);
});

test("proposal must be executed with the same proposal ID and typed action", async () => {
  const pending = await reconcileExecution(chainReader(), gateway({ getProposal: async () => proposal(0, {}, { status: "pending" }) }), input);
  assert.equal(pending.status, "mismatch");
  const altered = await reconcileExecution(chainReader(), gateway({ getProposal: async () => proposal(1, { target: registry }) }), input);
  assert.equal(altered.status, "mismatch");
});

test("expected postcondition mismatch and readback outage cannot produce confirmed", async () => {
  const mismatch = await reconcileExecution(chainReader(), gateway({ getWorkspace: async () => workspace({ targets: [pauseSnapshot(0, false)] }) }), input);
  assert.equal(mismatch.status, "mismatch");
  const outage = await reconcileExecution(chainReader(), gateway({ getProposal: async () => { throw new Error("offline"); } }), input);
  assert.equal(outage.status, "readback_unavailable");
  assert.equal(outage.receiptBlock?.number, receiptBlock.number);
});

test("registry action confirms through typed entry readback at a canonical block", async () => {
  const registryAction = setEntryAction(registry, account, true);
  const registryInput = { ...input, action: registryAction, expectedPostcondition: { kind: "registryEntry", target: registry, account, enabled: true } as const };
  const result = await reconcileExecution(
    chainReader({ getTransaction: async (hash) => ({ hash, chainId: 9800, to: guard, from: executor, input: prepareExecuteRequest(guard, operationId).data, value: 0n }) }),
    gateway({
      getProposal: async () => proposal(2, { target: registry, account, flag: true }),
      getWorkspace: async () => workspace({ targets: [registrySnapshot()] }),
      readRegistryEntry: async () => ({ block: workspaceBlock, target: registrySnapshot(), account, enabled: true }),
    }), registryInput,
  );
  assert.equal(result.status, "confirmed");
  assert.deepEqual(result.observedPostcondition, { enabled: true, targetCodeHash: targetHash, proxySafety: "unverified" });
});

test("replace signer postcondition requires source removal and replacement fingerprint", async () => {
  const oldSigner = getAddress("0x00000000000000000000000000000000000000a1");
  const newSigner = getAddress("0x00000000000000000000000000000000000000b2");
  const fingerprint = ("0x" + "a".repeat(64)) as Hex;
  const replace = replaceSignerAction(oldSigner, newSigner, fingerprint);
  const expectedPostcondition = { kind: "signerReplacement", removedSigner: oldSigner, replacementSigner: newSigner, fingerprint } as const;
  const actionFields = {
    target: getAddress("0x0000000000000000000000000000000000000000"),
    account: getAddress("0x0000000000000000000000000000000000000000"),
    signer: oldSigner,
    replacement: newSigner,
    expectedFingerprint: fingerprint,
  };
  const actionWorkspace = (signers: WorkspaceSnapshot["signers"]) => workspace({ signers });
  const signer = (address: typeof oldSigner, keyFingerprint: Hex) => ({ address, eligible: true, registered: true, possessionProven: true, algorithmId: 1, keyFingerprint });
  const inputWithExpected = { ...input, action: replace, expectedPostcondition };
  const makeGateway = (signers: WorkspaceSnapshot["signers"]): ExecutionGateway => gateway({
    getWorkspace: async () => actionWorkspace(signers),
    getProposal: async () => proposal(8, actionFields),
  });
  const stillBoth = await reconcileExecution(chainReader(), makeGateway([signer(oldSigner, otherHash), signer(newSigner, fingerprint)]), inputWithExpected);
  assert.equal(stillBoth.status, "mismatch");
  const replaced = await reconcileExecution(chainReader(), makeGateway([signer(newSigner, fingerprint)]), inputWithExpected);
  assert.equal(replaced.status, "confirmed");
  assert.deepEqual(replaced.observedPostcondition, { removedSignerRegistered: false, replacementSignerRegistered: true, replacementFingerprint: fingerprint });
});

test("unknown wrong network and mismatched expected-action/result pair remain non-success", async () => {
  const wrongNetwork = await reconcileExecution(chainReader({ getChainId: async () => 1 }), gateway(), input);
  assert.equal(wrongNetwork.status, "mismatch");
  const contradictory = { ...input, expectedPostcondition: { kind: "paused", target, paused: false } as const };
  assert.equal((await reconcileExecution(chainReader(), gateway(), contradictory)).status, "mismatch");
});

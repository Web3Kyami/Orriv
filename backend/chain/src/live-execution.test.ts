import assert from "node:assert/strict";
import test from "node:test";
import { getAddress, type Address, type Hex } from "viem";
import { pauseAction, prepareExecuteRequest } from "./actions.ts";
import { DIANA_CHAIN_ID, type BlockSnapshot, type ProposalSnapshot, type WorkspaceSnapshot } from "./index.ts";
import { createLiveExecutionService, LiveExecutionError, type LiveExecutionGateway } from "./live-execution.ts";
import type { ExecutionChainReader, ExecutionGateway } from "./execution.ts";
import type { SessionIdentity } from "./session-auth.ts";

const guard = getAddress("0x6268EB922444274C3Ee73d7F475a328f52c35c0F");
const executor = getAddress("0x8d49a12c60Dd950B083bDf1fD0b14CA5e7304B4C");
const outsider = getAddress("0x00000000000000000000000000000000000000f0");
const target = getAddress("0x973Db53F7A99C8FD3B19790dd37A814C48367ca9");
const id = `0x${"1".repeat(64)}` as Hex;
const txHash = `0x${"2".repeat(64)}` as Hex;
const guardHash = `0x${"3".repeat(64)}` as Hex;
const targetHash = `0x${"4".repeat(64)}` as Hex;
const blockHash = `0x${"5".repeat(64)}` as Hex;
const time = 1_800_000_000n;
const block: BlockSnapshot = { number: 100n, hash: blockHash, timestamp: time };
const identity: SessionIdentity = { address: executor, workspaceId: guard, chainId: DIANA_CHAIN_ID };

function workspace(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    chainId: DIANA_CHAIN_ID,
    block,
    guard: { address: guard, workspaceId: guard, workspaceName: "Orriv", executor, runtimeCodeHash: guardHash },
    policy: { epoch: 4n, pause: 1, unpause: 1, registry: 1, governance: 1 },
    signers: [],
    targets: [{ kind: "pause", address: target, registered: true, guard, runtimeCodeHash: targetHash,
      compatibilityAssurance: "caller-pinned-runtime-match", proxySafety: "unverified", paused: true, registryReadbackAvailable: false }],
    ...overrides,
  };
}

function proposal(overrides: Partial<ProposalSnapshot> = {}): ProposalSnapshot {
  return {
    chainId: DIANA_CHAIN_ID,
    block,
    proposalId: id,
    proposer: executor,
    nonce: 1n,
    expiry: time + 600n,
    policyEpoch: 4n,
    rawApprovalCount: 1,
    requiredApprovals: 1,
    validApprovalCount: 1,
    status: "pending",
    expiredAtSnapshot: false,
    staleAtSnapshot: false,
    quorumMet: true,
    action: {
      kind: 0, kindName: "pause", target, account: getAddress("0x0000000000000000000000000000000000000000"), flag: false,
      thresholdKind: 0, threshold: 0, signer: getAddress("0x0000000000000000000000000000000000000000"),
      replacement: getAddress("0x0000000000000000000000000000000000000000"),
      cancelProposal: `0x${"0".repeat(64)}`, expectedFingerprint: `0x${"0".repeat(64)}`, expectedTargetCodeHash: `0x${"0".repeat(64)}`,
    },
    ...overrides,
  };
}

function setup(options: {
  workspace?: () => Promise<WorkspaceSnapshot>;
  proposal?: () => Promise<ProposalSnapshot>;
  reader?: Partial<ExecutionChainReader>;
  gateway?: Partial<ExecutionGateway>;
} = {}) {
  const gateway: LiveExecutionGateway = {
    getWorkspace: options.workspace ?? (async () => workspace()),
    getProposal: options.proposal ?? (async () => proposal()),
    readRegistryEntry: async (targetAddress, account) => ({ block, target: workspace().targets[0]!, account: account as Address, enabled: true }),
    ...options.gateway,
  };
  const reader: ExecutionChainReader = {
    getChainId: async () => DIANA_CHAIN_ID,
    getTransaction: async hash => ({ hash: hash as Hex, chainId: DIANA_CHAIN_ID, to: guard, from: executor, input: prepareExecuteRequest(guard, id).data, value: 0n }),
    getReceipt: async hash => ({ transactionHash: hash as Hex, status: "success", blockNumber: block.number, blockHash: block.hash }),
    getBlock: async () => block,
    ...options.reader,
  };
  const service = createLiveExecutionService({
    guardAddress: guard,
    expectedGuardRuntimeCodeHash: guardHash,
    expectedExecutor: executor,
    trustedImmutableTargetRuntimeHashes: { [target]: targetHash },
    gateway,
    transactionReader: reader,
  });
  return { service, gateway, reader };
}

async function expectCode(promise: Promise<unknown>, code: LiveExecutionError["code"]): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof LiveExecutionError && error.code === code);
}

test("prepare emits only fixed execute calldata for a fresh quorum-complete pending proposal", async () => {
  const { service } = setup();
  const result = await service.prepare({ identity, proposalId: id });
  assert.deepEqual(result, prepareExecuteRequest(guard, id));
  assert.deepEqual(Object.keys(result).sort(), ["chainId", "data", "to", "value"]);
});

test("preparation authorizes only the configured executor and rejects stale or ineligible proposals", async () => {
  const { service } = setup();
  await expectCode(service.prepare({ identity: { ...identity, address: outsider }, proposalId: id }), "UNAUTHORIZED");
  await expectCode(service.prepare({ identity: { ...identity, chainId: 1 as never }, proposalId: id }), "WRONG_NETWORK");
  for (const current of [
    proposal({ status: "executed" }),
    proposal({ quorumMet: false }),
    proposal({ validApprovalCount: 0 }),
    proposal({ expiredAtSnapshot: true }),
    proposal({ staleAtSnapshot: true }),
    proposal({ expiry: time }),
    proposal({ policyEpoch: 3n }),
    proposal({ block: { ...block, hash: (`0x${"6".repeat(64)}`) as Hex } }),
  ]) {
    const context = setup({ proposal: async () => current });
    await expectCode(context.service.prepare({ identity, proposalId: id }), current.block.hash !== block.hash ? "STALE_SNAPSHOT" : "PROPOSAL_NOT_EXECUTABLE");
  }
  const noncanonical = setup({ reader: { getBlock: async () => ({ ...block, hash: (`0x${"7".repeat(64)}`) as Hex }) } });
  await expectCode(noncanonical.service.prepare({ identity, proposalId: id }), "STALE_SNAPSHOT");
  const wrongReaderNetwork = setup({ reader: { getChainId: async () => 1 } });
  await expectCode(wrongReaderNetwork.service.prepare({ identity, proposalId: id }), "WRONG_NETWORK");
});

test("target actions require registered code to match an explicitly trusted immutable pin", async () => {
  const wrong = workspace({ targets: [{ ...workspace().targets[0]!, runtimeCodeHash: guardHash }] });
  const context = setup({ workspace: async () => wrong });
  await expectCode(context.service.prepare({ identity, proposalId: id }), "TARGET_NOT_TRUSTED");
  const unpinned = createLiveExecutionService({
    guardAddress: guard, expectedGuardRuntimeCodeHash: guardHash, expectedExecutor: executor,
    trustedImmutableTargetRuntimeHashes: {}, gateway: context.gateway, transactionReader: context.reader,
  });
  await expectCode(unpinned.prepare({ identity, proposalId: id }), "TARGET_NOT_TRUSTED");
});

test("receipt reconciliation infers the typed action and preserves unknown, pending, reverted and confirmed states", async () => {
  const unknown = setup({ reader: { getTransaction: async () => null, getReceipt: async () => null } });
  assert.equal((await unknown.service.reconcile({ identity, proposalId: id, transactionHash: txHash })).status, "unknown");
  const pending = setup({ reader: { getReceipt: async () => null } });
  assert.equal((await pending.service.reconcile({ identity, proposalId: id, transactionHash: txHash })).status, "pending");
  const reverted = setup({ reader: { getReceipt: async hash => ({ transactionHash: hash as Hex, status: "reverted", blockNumber: block.number, blockHash: block.hash }) } });
  assert.equal((await reverted.service.reconcile({ identity, proposalId: id, transactionHash: txHash })).status, "reverted");
  const executed = proposal({ status: "executed" });
  const confirmed = setup({ proposal: async () => executed });
  const result = await confirmed.service.reconcile({ identity, proposalId: id, transactionHash: txHash });
  assert.equal(result.status, "confirmed");
  assert.deepEqual(result.expectedPostcondition, { kind: "paused", target, paused: true });
  const mismatch = setup({ reader: { getTransaction: async hash => ({ hash: hash as Hex, chainId: DIANA_CHAIN_ID, to: guard, from: outsider, input: prepareExecuteRequest(guard, id).data, value: 0n }) } });
  assert.equal((await mismatch.service.reconcile({ identity, proposalId: id, transactionHash: txHash })).status, "mismatch");
});

test("receipt readback outage remains unavailable and never confirms", async () => {
  let workspaceReads = 0;
  const context = setup({
    workspace: async () => {
      workspaceReads++;
      if (workspaceReads > 1) throw new Error("provider unavailable");
      return workspace();
    },
    proposal: async () => proposal({ status: "executed" }),
  });
  const evidence = await context.service.reconcile({ identity, proposalId: id, transactionHash: txHash });
  assert.equal(evidence.status, "readback_unavailable");
});

test("malformed request and unavailable proposal state do not produce a transaction", async () => {
  const { service } = setup({ proposal: async () => { throw new Error("private provider detail"); } });
  await expectCode(service.prepare({ identity, proposalId: "0x1234" }), "INVALID_REQUEST");
  await expectCode(service.prepare({ identity, proposalId: id }), "CHAIN_UNAVAILABLE");
});

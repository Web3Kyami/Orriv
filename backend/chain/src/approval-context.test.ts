import assert from "node:assert/strict";
import test from "node:test";
import { getAddress, keccak256, type Address, type Hex } from "viem";
import { prepareApproveRequest } from "./actions.ts";
import type { ExecutionChainReader } from "./execution.ts";
import {
  createDianaApprovalGateway,
  type ApprovalContextReader,
  type ApprovalGatewaySource,
} from "./approval-context.ts";
import type { BlockSnapshot, ProposalSnapshot, WorkspaceSnapshot } from "./index.ts";

const guard = getAddress("0x6268EB922444274C3Ee73d7F475a328f52c35c0F");
const signer = getAddress("0x00000000000000000000000000000000000000a1");
const executor = getAddress("0x8d49a12c60Dd950B083bDf1fD0b14CA5e7304B4C");
const guardHash = `0x${"12".repeat(32)}` as Hex;
const proposalId = `0x${"56".repeat(32)}` as Hex;
const signature = `0x${"ab".repeat(4627)}` as Hex;
const message = `0x${Buffer.from("qorechain-msg-v1|qorechain-diana|exact proposal message").toString("hex")}` as Hex;
const publicKey = `0x${"11".repeat(2592)}` as Hex;
const fingerprint = keccak256(publicKey);
const zeroFingerprint = `0x${"0".repeat(64)}` as Hex;
const block: BlockSnapshot = { number: 100n, hash: `0x${"a1".repeat(32)}` as Hex, timestamp: 1_800_000_000n };

function workspace(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    chainId: 9800,
    block,
    guard: { address: guard, workspaceId: guard, workspaceName: "Orriv", executor, runtimeCodeHash: guardHash },
    policy: { epoch: 3n, pause: 1, unpause: 2, registry: 2, governance: 2 },
    signers: [{ address: signer, eligible: true, registered: true, possessionProven: true, algorithmId: 1, keyFingerprint: fingerprint }],
    targets: [],
    ...overrides,
  };
}

function proposal(overrides: Partial<ProposalSnapshot> = {}): ProposalSnapshot {
  return {
    chainId: 9800,
    block,
    proposalId,
    proposer: executor,
    nonce: 7n,
    expiry: block.timestamp + 600n,
    policyEpoch: 3n,
    rawApprovalCount: 0,
    requiredApprovals: 2,
    validApprovalCount: 0,
    status: "pending",
    expiredAtSnapshot: false,
    staleAtSnapshot: false,
    quorumMet: false,
    action: {
      kind: 0,
      kindName: "pause",
      target: executor,
      account: "0x0000000000000000000000000000000000000000",
      flag: false,
      thresholdKind: 0,
      threshold: 0,
      signer: "0x0000000000000000000000000000000000000000",
      replacement: "0x0000000000000000000000000000000000000000",
      cancelProposal: zeroFingerprint,
      expectedFingerprint: zeroFingerprint,
      expectedTargetCodeHash: zeroFingerprint,
    },
    ...overrides,
  };
}

function setup(options: {
  workspace?: WorkspaceSnapshot;
  proposal?: ProposalSnapshot;
  recordedFingerprint?: Hex;
  approvalMessage?: Hex;
  keyStatus?: unknown;
  chainId?: number;
  canonicalBlock?: BlockSnapshot;
} = {}) {
  const ws = options.workspace ?? workspace();
  const op = options.proposal ?? proposal();
  const calls: Array<{ method: string; block: BlockSnapshot }> = [];
  const reader = {
    getChainId: async () => options.chainId ?? 9800,
    getBlockNumber: async () => block.number,
    getBlock: async (number: bigint) => ({ ...(options.canonicalBlock ?? block), number }),
    getBytecode: async () => "0x6000",
    readWorkspaceNameRaw: async () => "0x",
    readGuard: async (_address: Address, name: string, _args: readonly unknown[], at: BlockSnapshot) => {
      calls.push({ method: name, block: at });
      if (name === "approvalFingerprint") return options.recordedFingerprint ?? zeroFingerprint;
      throw new Error("unexpected guard read");
    },
    readTarget: async () => false,
    readKeyStatus: async (_address: Address, at: BlockSnapshot) => {
      calls.push({ method: "readKeyStatus", block: at });
      return options.keyStatus ?? [true, 1, publicKey, true];
    },
    readTargetRegistrationCodeHash: async () => guardHash,
    readApprovalMessage: async (_address: Address, _id: Hex, _account: Address, at: BlockSnapshot) => {
      calls.push({ method: "approvalMessage", block: at });
      return options.approvalMessage ?? message;
    },
  } as unknown as ApprovalContextReader;
  const gateway: ApprovalGatewaySource = {
    getWorkspace: async () => ws,
    getProposal: async () => op,
  };
  const api = createDianaApprovalGateway(gateway, reader, guard, guardHash);
  return { api, reader, gateway, calls, ws, op };
}

test("returns exact message, current key evidence, and recorded fingerprint from one canonical snapshot", async () => {
  const { api, calls } = setup();
  const context = await api.getApprovalContext(proposalId, signer);
  assert.equal(context.chainId, 9800);
  assert.deepEqual(context.block, block);
  assert.equal(context.guard.address, guard);
  assert.equal(context.guard.runtimeCodeHash, guardHash);
  assert.equal(context.proposal.proposalId, proposalId);
  assert.equal(context.signer.address, signer);
  assert.equal(context.signer.publicKey, publicKey);
  assert.equal(context.signer.fingerprint, fingerprint);
  assert.equal(context.recordedFingerprint, zeroFingerprint);
  assert.equal(context.approvalMessage, message);
  assert.equal(context.approvable, true);
  assert.deepEqual(calls.map(call => call.method), ["readKeyStatus", "approvalFingerprint", "approvalMessage"]);
  assert.ok(calls.every(call => call.block.hash === block.hash));
});

test("does not produce a usable signing context from mixed snapshots, wrong chain, or reorg", async () => {
  const changedWorkspace = workspace({ block: { ...block, number: block.number + 1n, hash: `0x${"b2".repeat(32)}` as Hex } });
  await assert.rejects(setup({ workspace: changedWorkspace }).api.getApprovalContext(proposalId, signer), /same canonical block/);
  await assert.rejects(setup({ chainId: 1 }).api.getApprovalContext(proposalId, signer), /Diana/);
  await assert.rejects(setup({ canonicalBlock: { ...block, hash: `0x${"c3".repeat(32)}` as Hex } }).api.getApprovalContext(proposalId, signer), /canonical/);
});

test("returns explicit non-approvable state for stale, expired, duplicate, and ineligible cases", async () => {
  const stale = await setup({ proposal: proposal({ staleAtSnapshot: true }) }).api.getApprovalContext(proposalId, signer);
  assert.equal(stale.approvable, false);
  assert.ok(stale.blockers.includes("stale-policy"));

  const expired = await setup({ proposal: proposal({ expiredAtSnapshot: true }) }).api.getApprovalContext(proposalId, signer);
  assert.ok(expired.blockers.includes("expired"));

  const duplicate = await setup({ recordedFingerprint: fingerprint }).api.getApprovalContext(proposalId, signer);
  assert.ok(duplicate.blockers.includes("already-approved"));

  const ineligible = await setup({
    workspace: workspace({ signers: [{ ...workspace().signers[0]!, eligible: false, registered: false, possessionProven: false, algorithmId: 0, keyFingerprint: null }] }),
    keyStatus: [false, 0, "0x", false],
  }).api.getApprovalContext(proposalId, signer);
  assert.ok(ineligible.blockers.includes("signer-ineligible"));
  assert.equal(ineligible.approvalMessage, null);
});

test("reconciles only the exact signer-sent approve transaction and requires fingerprint readback", async () => {
  const { api, reader } = setup({ recordedFingerprint: fingerprint });
  const tx = prepareApproveRequest(guard, proposalId, signer, signature);
  const txHash = `0x${"d4".repeat(32)}` as Hex;
  const executionReader = {
    ...reader,
    getTransaction: async () => ({ hash: txHash, chainId: 9800, to: guard, from: signer, input: tx.data, value: 0n }),
    getReceipt: async () => ({ transactionHash: txHash, status: "success", blockNumber: block.number - 1n, blockHash: block.hash }),
    getBlock: async (number: bigint) => ({ ...block, number }),
  } as unknown as ExecutionChainReader;
  const evidence = await api.reconcileApproval(executionReader, {
    guard,
    trustedGuardRuntimeCodeHash: guardHash,
    proposalId,
    signer,
    fingerprint,
    signature,
    transactionHash: txHash,
  });
  assert.equal(evidence.status, "confirmed");
  assert.equal(evidence.recordedFingerprint, fingerprint);

  const mismatchReader = { ...executionReader, getTransaction: async () => ({ hash: txHash, chainId: 9800, to: guard, from: executor, input: tx.data, value: 0n }) } as unknown as ExecutionChainReader;
  const mismatch = await api.reconcileApproval(mismatchReader, {
    guard, trustedGuardRuntimeCodeHash: guardHash, proposalId, signer, fingerprint, signature, transactionHash: txHash,
  });
  assert.equal(mismatch.status, "mismatch");

  const unknownReceiptReader = {
    ...executionReader,
    getReceipt: async () => ({ transactionHash: txHash, status: "unknown", blockNumber: block.number - 1n, blockHash: block.hash }),
  } as unknown as ExecutionChainReader;
  const unknownReceipt = await api.reconcileApproval(unknownReceiptReader, {
    guard, trustedGuardRuntimeCodeHash: guardHash, proposalId, signer, fingerprint, signature, transactionHash: txHash,
  });
  assert.equal(unknownReceipt.status, "readback_unavailable");
  assert.equal(unknownReceipt.currentlyEffective, null);

  const missingReadback = await setup().api.reconcileApproval(executionReader, {
    guard, trustedGuardRuntimeCodeHash: guardHash, proposalId, signer, fingerprint, signature, transactionHash: txHash,
  });
  assert.equal(missingReadback.status, "mismatch");
});

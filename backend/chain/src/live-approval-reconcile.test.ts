import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { getAddress, type Hex } from "viem";
import { prepareApproveRequest } from "./actions.ts";
import type { ApprovalEvidence } from "./approval-context.ts";
import type { ExecutionChainReader } from "./execution.ts";
import { createLiveApprovalReconciler } from "./live-approval-reconcile.ts";
import type { SessionIdentity } from "./session-auth.ts";

const guard = getAddress("0x6268EB922444274C3Ee73d7F475a328f52c35c0F");
const signer = getAddress("0x00000000000000000000000000000000000000a1");
const other = getAddress("0x00000000000000000000000000000000000000b2");
const proposalId = `0x${"56".repeat(32)}` as Hex;
const fingerprint = `0x${"ab".repeat(32)}` as Hex;
const guardHash = `0x${"12".repeat(32)}` as Hex;
const signature = `0x${"cd".repeat(4627)}` as Hex;
const txHash = `0x${"ef".repeat(32)}` as Hex;
const identity: SessionIdentity = { address: signer, workspaceId: guard, chainId: 9800 };

function expectedEvidence(status: ApprovalEvidence["status"]): ApprovalEvidence {
  return {
    status,
    transactionHash: txHash,
    receiptBlock: null,
    readbackBlock: null,
    recordedFingerprint: status === "confirmed" ? fingerprint : null,
    currentlyEffective: status === "confirmed" ? true : null,
    reason: status === "confirmed" ? "verified receipt and readback" : "not verified",
  };
}

function setup(overrides: { from?: string; to?: string | null; chainId?: number; value?: bigint; input?: Hex; hash?: Hex; transaction?: boolean } = {}) {
  const request = prepareApproveRequest(guard, proposalId, signer, signature);
  const calldataSha256 = createHash("sha256").update(Buffer.from(request.data.slice(2), "hex")).digest("hex");
  const calls: Array<{ reader: ExecutionChainReader; input: unknown }> = [];
  const reader = {
    getChainId: async () => 9800,
    getTransaction: async () => overrides.transaction === false ? null : ({
      hash: overrides.hash ?? txHash,
      chainId: overrides.chainId ?? 9800,
      to: overrides.to ?? guard,
      from: overrides.from ?? signer,
      input: overrides.input ?? request.data,
      value: overrides.value ?? 0n,
    }),
    getReceipt: async () => null,
    getBlock: async () => { throw new Error("unused"); },
  } as unknown as ExecutionChainReader;
  const expected = expectedEvidence("confirmed");
  const approvalGateway = {
    reconcileApproval: async (actualReader: ExecutionChainReader, input: unknown) => {
      calls.push({ reader: actualReader, input });
      return expected;
    },
  };
  const api = createLiveApprovalReconciler(reader, approvalGateway, guard, guardHash);
  return { api, reader, calls, request, calldataSha256, expected };
}

test("delegates only canonical approve calldata from the authenticated signer and exact SHA-256", async () => {
  const { api, reader, calls, calldataSha256, expected } = setup();
  const result = await api.reconcile(identity, { proposalId, fingerprint, transactionHash: txHash, calldataSha256 });
  assert.deepEqual(result, expected);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.reader, reader);
  assert.deepEqual(calls[0]?.input, {
    guard,
    trustedGuardRuntimeCodeHash: guardHash,
    proposalId,
    signer,
    fingerprint,
    signature,
    transactionHash: txHash,
  });
});

test("returns unknown without reconciliation when Diana has no public transaction body", async () => {
  const { api, calls, calldataSha256 } = setup({ transaction: false });
  const result = await api.reconcile(identity, { proposalId, fingerprint, transactionHash: txHash, calldataSha256 });
  assert.equal(result.status, "unknown");
  assert.equal(calls.length, 0);
});

test("rejects transaction signer, guard, network, value, proposal, calldata digest, and noncanonical calldata", async () => {
  const invalid: Array<Parameters<typeof setup>[0]> = [
    { from: other },
    { to: other },
    { chainId: 1 },
    { value: 1n },
    { hash: `0x${"99".repeat(32)}` as Hex },
    { input: `0x${"00".repeat(4)}` as Hex },
  ];
  for (const overrides of invalid) {
    const { api, calls, calldataSha256 } = setup(overrides);
    const result = await api.reconcile(identity, { proposalId, fingerprint, transactionHash: txHash, calldataSha256 });
    assert.equal(result.status, "mismatch");
    assert.equal(calls.length, 0);
  }

  const { api, calls, calldataSha256 } = setup();
  const badDigest = "0".repeat(64);
  const digestResult = await api.reconcile(identity, { proposalId, fingerprint, transactionHash: txHash, calldataSha256: badDigest });
  assert.equal(digestResult.status, "mismatch");
  assert.equal(calls.length, 0);

  const proposalResult = await api.reconcile(identity, {
    proposalId: `0x${"57".repeat(32)}`,
    fingerprint,
    transactionHash: txHash,
    calldataSha256,
  });
  assert.equal(proposalResult.status, "mismatch");
  assert.equal(calls.length, 0);

  const canonical = setup();
  const noncanonicalInput = `${canonical.request.data}00` as Hex;
  const noncanonicalDigest = createHash("sha256").update(Buffer.from(noncanonicalInput.slice(2), "hex")).digest("hex");
  const noncanonicalSetup = setup({ input: noncanonicalInput });
  const noncanonicalResult = await noncanonicalSetup.api.reconcile(identity, {
    proposalId,
    fingerprint,
    transactionHash: txHash,
    calldataSha256: noncanonicalDigest,
  });
  assert.equal(noncanonicalResult.status, "mismatch");
  assert.equal(noncanonicalSetup.calls.length, 0);
});

test("requires the authenticated identity to be the transaction signer and workspace guard", async () => {
  const { api, calls, calldataSha256 } = setup();
  const wrongSigner = await api.reconcile({ ...identity, address: other }, { proposalId, fingerprint, transactionHash: txHash, calldataSha256 });
  const wrongWorkspace = await api.reconcile({ ...identity, workspaceId: other }, { proposalId, fingerprint, transactionHash: txHash, calldataSha256 });
  assert.equal(wrongSigner.status, "mismatch");
  assert.equal(wrongWorkspace.status, "mismatch");
  assert.equal(calls.length, 0);
});

test("preserves downstream receipt/readback status instead of treating submission as confirmation", async () => {
  const { calldataSha256 } = setup();
  for (const status of ["pending", "reverted", "readback_unavailable", "mismatch"] as const) {
    const request = prepareApproveRequest(guard, proposalId, signer, signature);
    const reader = {
      getChainId: async () => 9800,
      getTransaction: async () => ({ hash: txHash, chainId: 9800, to: guard, from: signer, input: request.data, value: 0n }),
    } as unknown as ExecutionChainReader;
    const api = createLiveApprovalReconciler(reader, { reconcileApproval: async () => expectedEvidence(status) }, guard, guardHash);
    const result = await api.reconcile(identity, { proposalId, fingerprint, transactionHash: txHash, calldataSha256 });
    assert.equal(result.status, status);
  }
});

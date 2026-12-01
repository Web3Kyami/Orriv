import { createHash } from "node:crypto";
import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddress,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { DIANA_CHAIN_ID } from "./index.ts";
import {
  ML_DSA_87_SIGNATURE_BYTES,
  prepareApproveRequest,
} from "./actions.ts";
import type { ApprovalEvidence, ReconcileApprovalInput } from "./approval-context.ts";
import type { ExecutionChainReader } from "./execution.ts";
import type { SessionIdentity } from "./session-auth.ts";

const ZERO32 = `0x${"0".repeat(64)}`;
const MAX_APPROVE_CALLDATA_BYTES = 5_000;
const approveAbi = parseAbi(["function approve(bytes32 proposalId,address signer,bytes signature)"]);

export interface LiveApprovalReconcileInput {
  /** Trusted current proposal selected in the UI, validated again against decoded calldata. */
  proposalId: string;
  /** Fingerprint from the trusted preflight context, later checked against chain readback. */
  fingerprint: string;
  /** Public Diana transaction hash; no calldata or signature is accepted from the caller. */
  transactionHash: string;
  /** Plain lowercase/uppercase SHA-256 hex of exact calldata bytes from the locally selected envelope. */
  calldataSha256: string;
}

export interface ApprovalReconcileGateway {
  reconcileApproval(reader: ExecutionChainReader, input: ReconcileApprovalInput): Promise<ApprovalEvidence>;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function checkedAddress(value: string): Address | null {
  if (!isAddress(value)) return null;
  return getAddress(value);
}

function checkedBytes32(value: string, allowZero = false): Hex | null {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value) || (!allowZero && value.toLowerCase() === ZERO32)) return null;
  return value as Hex;
}

function safeEvidence(
  status: ApprovalEvidence["status"],
  transactionHash: Hex | null,
  reason: string,
): ApprovalEvidence {
  return {
    status,
    transactionHash,
    receiptBlock: null,
    readbackBlock: null,
    recordedFingerprint: null,
    currentlyEffective: null,
    reason,
  };
}

function sha256Calldata(data: Hex): string {
  return createHash("sha256").update(Buffer.from(data.slice(2), "hex")).digest("hex");
}

function decodeCanonicalApprove(data: Hex, expectedProposal: Hex, expectedSigner: Address): Hex | null {
  try {
    if (Buffer.byteLength(data.slice(2), "hex") > MAX_APPROVE_CALLDATA_BYTES) return null;
    const decoded = decodeFunctionData({ abi: approveAbi, data });
    if (decoded.functionName !== "approve") return null;
    const [proposalId, signer, signature] = decoded.args;
    if (typeof proposalId !== "string" || typeof signer !== "string" || typeof signature !== "string"
      || !/^0x(?:[0-9a-fA-F]{2})+$/.test(signature)
      || signature.length !== 2 + ML_DSA_87_SIGNATURE_BYTES * 2
      || proposalId.toLowerCase() !== expectedProposal.toLowerCase()
      || !isAddress(signer) || !sameAddress(signer, expectedSigner)) return null;

    // Re-encoding rejects noncanonical dynamic offsets, padding, and trailing bytes.
    const canonical = encodeFunctionData({
      abi: approveAbi,
      functionName: "approve",
      args: [proposalId as Hex, getAddress(signer), signature as Hex],
    });
    if (canonical.toLowerCase() !== data.toLowerCase()) return null;
    return signature as Hex;
  } catch {
    return null;
  }
}

/**
 * Verify a client-selected local envelope against the public Diana transaction,
 * then delegate receipt and current-fingerprint proof to the existing approval gateway.
 * The signature is extracted only from the canonical chain transaction and is never
 * returned or persisted by this adapter.
 */
export function createLiveApprovalReconciler(
  reader: ExecutionChainReader,
  gateway: ApprovalReconcileGateway,
  trustedGuardText: string,
  trustedGuardRuntimeCodeHash: string,
) {
  const guard = checkedAddress(trustedGuardText);
  const guardCodeHash = checkedBytes32(trustedGuardRuntimeCodeHash);
  if (!guard || !guardCodeHash) throw new TypeError("trusted approval deployment context is invalid");

  return Object.freeze({
    async reconcile(identity: SessionIdentity, input: LiveApprovalReconcileInput): Promise<ApprovalEvidence> {
      if (!identity || typeof identity !== "object" || !input || typeof input !== "object"
        || typeof identity.address !== "string" || typeof identity.workspaceId !== "string"
        || typeof input.transactionHash !== "string" || typeof input.proposalId !== "string"
        || typeof input.fingerprint !== "string" || typeof input.calldataSha256 !== "string") {
        return safeEvidence("mismatch", null, "approval reconciliation input does not match the trusted session context");
      }
      const txHash = checkedBytes32(input.transactionHash);
      const proposalId = checkedBytes32(input.proposalId);
      const fingerprint = checkedBytes32(input.fingerprint);
      const signer = checkedAddress(identity.address);
      const workspaceId = checkedAddress(identity.workspaceId);
      if (!txHash || !proposalId || !fingerprint || !signer || !workspaceId
        || identity.chainId !== DIANA_CHAIN_ID || !sameAddress(workspaceId, guard)
        || !/^[0-9a-fA-F]{64}$/.test(input.calldataSha256)) {
        return safeEvidence("mismatch", txHash, "approval reconciliation input does not match the trusted session context");
      }

      try {
        if (await reader.getChainId() !== DIANA_CHAIN_ID) {
          return safeEvidence("mismatch", txHash, "wrong network; expected Diana EVM chain 9800");
        }
        const transaction = await reader.getTransaction(txHash);
        if (!transaction) return safeEvidence("unknown", txHash, "Diana transaction body is not known");
        if (transaction.hash.toLowerCase() !== txHash.toLowerCase()
          || transaction.chainId !== DIANA_CHAIN_ID
          || !transaction.to || !isAddress(transaction.to) || !sameAddress(transaction.to, guard)
          || !isAddress(transaction.from) || !sameAddress(transaction.from, signer)
          || transaction.value !== 0n
          || typeof transaction.input !== "string"
          || !/^0x(?:[0-9a-fA-F]{2})+$/.test(transaction.input)
          || transaction.input.length > 2 + MAX_APPROVE_CALLDATA_BYTES * 2) {
          return safeEvidence("mismatch", txHash, "Diana transaction does not match the authenticated signer and trusted guard");
        }

        const exactCalldata = transaction.input as Hex;
        if (sha256Calldata(exactCalldata) !== input.calldataSha256.toLowerCase()) {
          return safeEvidence("mismatch", txHash, "Diana transaction calldata does not match the locally selected approval envelope");
        }
        const signature = decodeCanonicalApprove(exactCalldata, proposalId, signer);
        if (!signature) return safeEvidence("mismatch", txHash, "Diana transaction is not the selected canonical approval call");

        const expectedCall = prepareApproveRequest(guard, proposalId, signer, signature);
        if (expectedCall.data.toLowerCase() !== exactCalldata.toLowerCase()) {
          return safeEvidence("mismatch", txHash, "Diana approval call encoding is not canonical");
        }

        return await gateway.reconcileApproval(reader, {
          guard,
          trustedGuardRuntimeCodeHash: guardCodeHash,
          proposalId,
          signer,
          fingerprint,
          signature,
          transactionHash: txHash,
        });
      } catch {
        return safeEvidence("readback_unavailable", txHash, "Diana approval receipt or readback is unavailable; approval is not confirmed");
      }
    },
  });
}

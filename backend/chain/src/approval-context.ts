import {
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { defineChain } from "viem";
import { prepareApproveRequest } from "./actions.ts";
import {
  ChainReadError,
  DIANA_CHAIN_ID,
  DIANA_RPC_URL,
  ML_DSA_87,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  createDianaGateway,
  createDianaHttpReader,
  type BlockSnapshot,
  type ChainReader,
  type ProposalSnapshot,
  type SignerSnapshot,
  type WorkspaceSnapshot,
} from "./index.ts";
import type {
  ExecutionChainReader,
  ExecutionReceipt,
  ExecutionTransaction,
} from "./execution.ts";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO32 = `0x${"0".repeat(64)}` as Hex;
const MAX_APPROVAL_MESSAGE_BYTES = 16 * 1024;
const approvalMessageAbi = parseAbi([
  "function approvalMessage(bytes32 proposalId,address signer) view returns (bytes)",
]);

export type ApprovalContextBlocker =
  | "proposal-not-pending"
  | "expired"
  | "stale-policy"
  | "signer-not-member"
  | "signer-ineligible"
  | "already-approved";

export interface ApprovalContextReader extends ChainReader {
  /** Must perform an EIP-1898 requireCanonical read at the supplied block hash. */
  readApprovalMessage(guard: Address, proposalId: Hex, signer: Address, block: BlockSnapshot): Promise<Hex>;
}

export interface ApprovalGatewaySource {
  getWorkspace(): Promise<WorkspaceSnapshot>;
  getProposal(proposalId: string): Promise<ProposalSnapshot>;
}

export interface ApprovalSignerState extends SignerSnapshot {
  member: boolean;
  publicKey: Hex;
  fingerprint: Hex | null;
}

export interface ApprovalContext {
  chainId: typeof DIANA_CHAIN_ID;
  block: BlockSnapshot;
  guard: { address: Address; runtimeCodeHash: Hex };
  proposal: ProposalSnapshot;
  signer: ApprovalSignerState;
  recordedFingerprint: Hex;
  approvalMessage: Hex | null;
  approvable: boolean;
  blockers: readonly ApprovalContextBlocker[];
}

export type ApprovalEvidenceStatus =
  | "unknown"
  | "pending"
  | "reverted"
  | "confirmed"
  | "readback_unavailable"
  | "mismatch";

export interface ApprovalEvidence {
  status: ApprovalEvidenceStatus;
  transactionHash: Hex | null;
  receiptBlock: BlockSnapshot | null;
  readbackBlock: BlockSnapshot | null;
  recordedFingerprint: Hex | null;
  currentlyEffective: boolean | null;
  reason: string;
}

export interface ReconcileApprovalInput {
  guard: string;
  trustedGuardRuntimeCodeHash: string;
  proposalId: string;
  signer: string;
  fingerprint: string;
  signature: string;
  transactionHash: string;
}

/**
 * Adds a same-block approval context and signer-submitted approval receipt proof
 * around the existing validated Diana gateway. The supplied reader must pin every
 * new RPC read to the given block hash; this module does not sign or broadcast.
 */
export function createDianaApprovalGateway(
  source: ApprovalGatewaySource,
  reader: ApprovalContextReader,
  guardText: string,
  trustedGuardRuntimeCodeHash: string,
) {
  const guard = checkedAddress(guardText, "guard");
  const guardCodeHash = checkedHash(trustedGuardRuntimeCodeHash, "trusted guard runtime hash", true);

  async function getApprovalContext(proposalIdText: string, signerText: string): Promise<ApprovalContext> {
    const proposalId = checkedHash(proposalIdText, "proposal id", true);
    const signerAddress = checkedAddress(signerText, "signer");
    try {
      if (await reader.getChainId() !== DIANA_CHAIN_ID) {
        fail("WRONG_NETWORK", "expected Diana EVM chain 9800");
      }
      const [workspace, proposal] = await Promise.all([
        source.getWorkspace(),
        source.getProposal(proposalId),
      ]);
      assertSharedSnapshot(workspace, proposal);
      if (workspace.chainId !== DIANA_CHAIN_ID || proposal.chainId !== DIANA_CHAIN_ID) {
        fail("WRONG_NETWORK", "approval context is not from Diana EVM chain 9800");
      }
      if (!sameAddress(workspace.guard.address, guard)
        || !sameAddress(workspace.guard.workspaceId, guard)
        || workspace.guard.runtimeCodeHash.toLowerCase() !== guardCodeHash.toLowerCase()) {
        fail("MALFORMED_CHAIN_DATA", "approval context guard identity or runtime pin differs");
      }
      if (proposal.proposalId.toLowerCase() !== proposalId.toLowerCase()) {
        fail("MALFORMED_CHAIN_DATA", "approval context proposal identifier differs");
      }

      const signerSnapshot = workspace.signers.find(candidate => sameAddress(candidate.address, signerAddress));
      const keyStatus = await readSignerKey(reader, signerAddress, workspace.block);
      const member = Boolean(signerSnapshot);
      const computedFingerprint = keyStatus.registered
        && keyStatus.algorithmId === ML_DSA_87
        && keyStatus.possessionProven
        && keyStatus.publicKey.length === 2 + ML_DSA_87_PUBLIC_KEY_BYTES * 2
        ? keccak256(keyStatus.publicKey)
        : null;

      if (signerSnapshot) {
        const snapshotFingerprint = signerSnapshot.keyFingerprint?.toLowerCase() ?? null;
        const keyStateMatches = signerSnapshot.registered === keyStatus.registered
          && signerSnapshot.algorithmId === keyStatus.algorithmId
          && signerSnapshot.possessionProven === keyStatus.possessionProven
          && snapshotFingerprint === (computedFingerprint?.toLowerCase() ?? null);
        if (!keyStateMatches) fail("MALFORMED_CHAIN_DATA", "signer key registry and guard snapshot disagree");
      }

      const recordedFingerprint = checkedHash(
        await reader.readGuard(guard, "approvalFingerprint", [proposalId, signerAddress], workspace.block),
        "recorded approval fingerprint",
      );
      const blockers: ApprovalContextBlocker[] = [];
      if (proposal.status !== "pending") blockers.push("proposal-not-pending");
      if (proposal.expiredAtSnapshot) blockers.push("expired");
      if (proposal.staleAtSnapshot || proposal.policyEpoch !== workspace.policy.epoch) blockers.push("stale-policy");
      if (!member) blockers.push("signer-not-member");

      const signerEligible = Boolean(signerSnapshot?.eligible)
        && keyStatus.registered
        && keyStatus.algorithmId === ML_DSA_87
        && keyStatus.possessionProven
        && computedFingerprint !== null
        && signerSnapshot?.keyFingerprint?.toLowerCase() === computedFingerprint.toLowerCase();
      if (!signerEligible) blockers.push("signer-ineligible");
      if (recordedFingerprint.toLowerCase() !== ZERO32.toLowerCase()) blockers.push("already-approved");

      let approvalMessage: Hex | null = null;
      if (signerEligible) {
        approvalMessage = checkedBytes(
          await reader.readApprovalMessage(guard, proposalId, signerAddress, workspace.block),
          "approval message",
        );
      }

      await assertCanonical(reader, workspace.block);
      const signerState: ApprovalSignerState = Object.freeze({
        address: signerAddress,
        member,
        eligible: signerEligible,
        registered: keyStatus.registered,
        possessionProven: keyStatus.possessionProven,
        algorithmId: keyStatus.algorithmId,
        keyFingerprint: computedFingerprint,
        fingerprint: computedFingerprint,
        publicKey: keyStatus.publicKey,
      });
      return Object.freeze({
        chainId: DIANA_CHAIN_ID,
        block: workspace.block,
        guard: Object.freeze({ address: guard, runtimeCodeHash: workspace.guard.runtimeCodeHash }),
        proposal,
        signer: signerState,
        recordedFingerprint,
        approvalMessage,
        approvable: blockers.length === 0 && approvalMessage !== null,
        blockers: Object.freeze(blockers),
      });
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", "Diana approval context could not be read; no context is available");
    }
  }

  async function reconcileApproval(
    transactionReader: ExecutionChainReader,
    input: ReconcileApprovalInput,
  ): Promise<ApprovalEvidence> {
    const normalized = normalizeApprovalInput(input, guard, guardCodeHash);
    const expected = prepareApproveRequest(guard, normalized.proposalId, normalized.signer, normalized.signature);
    let receiptBlock: BlockSnapshot | null = null;
    try {
      if (await transactionReader.getChainId() !== DIANA_CHAIN_ID) {
        return evidence("mismatch", normalized.transactionHash, null, null, null, null, "wrong network; expected Diana EVM chain 9800");
      }
      const [transaction, receipt] = await Promise.all([
        transactionReader.getTransaction(normalized.transactionHash),
        transactionReader.getReceipt(normalized.transactionHash),
      ]);
      if (!transaction && !receipt) {
        return evidence("unknown", normalized.transactionHash, null, null, null, null, "transaction and receipt are not known");
      }
      if (!transaction) {
        return evidence("readback_unavailable", normalized.transactionHash, null, null, null, null, "receipt exists but transaction details are unavailable");
      }
      if (!approvalTransactionMatches(transaction, normalized, expected.data, guard)) {
        return evidence("mismatch", normalized.transactionHash, null, null, null, null, "transaction does not match the typed signer approval request");
      }
      if (!receipt) {
        return evidence("pending", normalized.transactionHash, null, null, null, null, "matching approval transaction has no receipt yet");
      }
      if (receipt.transactionHash.toLowerCase() !== normalized.transactionHash.toLowerCase()) {
        return evidence("mismatch", normalized.transactionHash, null, null, null, null, "receipt transaction hash differs");
      }
      receiptBlock = await transactionReader.getBlock(receipt.blockNumber);
      if (!sameReceiptBlock(receipt, receiptBlock)) {
        return evidence("mismatch", normalized.transactionHash, receiptBlock, null, null, null, "receipt block is not canonical");
      }
      if (receipt.status !== "success" && receipt.status !== "reverted") {
        return evidence("readback_unavailable", normalized.transactionHash, receiptBlock, null, null, null, "receipt status is unknown; approval is not confirmed");
      }
      if (receipt.status === "reverted") {
        return evidence("reverted", normalized.transactionHash, receiptBlock, null, null, false, "approval transaction reverted");
      }

      const context = await getApprovalContext(normalized.proposalId, normalized.signer);
      if (context.block.number < receipt.blockNumber) {
        return evidence("readback_unavailable", normalized.transactionHash, receiptBlock, context.block, null, null, "approval readback predates the receipt");
      }
      if (context.recordedFingerprint.toLowerCase() !== normalized.fingerprint.toLowerCase()) {
        return evidence("mismatch", normalized.transactionHash, receiptBlock, context.block, context.recordedFingerprint, false, "current approval fingerprint does not match the submitted signer key");
      }

      const currentSigner = context.signer;
      const currentlyEffective = currentSigner.eligible
        && currentSigner.fingerprint?.toLowerCase() === normalized.fingerprint.toLowerCase()
        && !context.proposal.staleAtSnapshot
        && !context.proposal.expiredAtSnapshot
        && context.proposal.status === "pending";
      const canonicalReceipt = await transactionReader.getBlock(receiptBlock.number);
      const canonicalReadback = await reader.getBlock(context.block.number);
      if (!sameBlock(canonicalReceipt, receiptBlock) || !sameBlock(canonicalReadback, context.block)) {
        return evidence("mismatch", normalized.transactionHash, receiptBlock, context.block, context.recordedFingerprint, currentlyEffective, "receipt or readback block was reorganized during reconciliation");
      }
      return evidence(
        "confirmed",
        normalized.transactionHash,
        receiptBlock,
        context.block,
        context.recordedFingerprint,
        currentlyEffective,
        currentlyEffective
          ? "canonical approval receipt and current signer fingerprint agree"
          : "canonical approval was recorded but is not currently effective",
      );
    } catch (error) {
      return evidence(
        "readback_unavailable",
        normalized.transactionHash,
        receiptBlock,
        null,
        null,
        null,
        error instanceof ChainReadError ? error.message : "Diana approval readback failed; approval is not confirmed",
      );
    }
  }

  return Object.freeze({ getApprovalContext, reconcileApproval });
}

/** HTTP adapter using the existing trusted block-pinned reader plus a pinned message read. */
export function createDianaHttpApprovalContextReader(
  guardText: string,
  guardDeploymentBlock: bigint,
  rpcUrl: string = DIANA_RPC_URL,
): ApprovalContextReader {
  const guard = checkedAddress(guardText, "guard");
  const reader = createDianaHttpReader(guard, guardDeploymentBlock, rpcUrl);
  const chain = defineChain({
    id: DIANA_CHAIN_ID,
    name: "QoreChain Diana",
    nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
    rpcUrls: { default: { http: [DIANA_RPC_URL] } },
  });
  const client = createPublicClient({ chain, transport: http(rpcUrl, { timeout: 12_000 }) });
  return Object.assign(reader, {
    readApprovalMessage: async (
      callGuard: Address,
      proposalId: Hex,
      signer: Address,
      block: BlockSnapshot,
    ): Promise<Hex> => {
      if (!sameAddress(callGuard, guard) || !validBlock(block)) {
        fail("INVALID_INPUT", "approval message read context is invalid");
      }
      const data = encodeFunctionData({
        abi: approvalMessageAbi,
        functionName: "approvalMessage",
        args: [checkedHash(proposalId, "proposal id", true), checkedAddress(signer, "signer")],
      });
      const result = await client.call({
        to: guard,
        data,
        blockHash: block.hash,
        requireCanonical: true,
      } as never);
      if (!result.data) fail("MALFORMED_CHAIN_DATA", "approval message getter returned no data");
      return checkedBytes(
        decodeFunctionResult({ abi: approvalMessageAbi, functionName: "approvalMessage", data: result.data }),
        "approval message",
      );
    },
  });
}

function normalizeApprovalInput(input: ReconcileApprovalInput, guard: Address, codeHash: Hex) {
  if (!sameAddress(checkedAddress(input.guard, "guard"), guard)
    || checkedHash(input.trustedGuardRuntimeCodeHash, "trusted guard runtime hash", true).toLowerCase() !== codeHash.toLowerCase()) {
    throw new TypeError("approval reconciliation trust context differs");
  }
  return {
    proposalId: checkedHash(input.proposalId, "proposal id", true),
    signer: checkedAddress(input.signer, "signer"),
    fingerprint: checkedHash(input.fingerprint, "signer fingerprint", true),
    signature: input.signature,
    transactionHash: checkedHash(input.transactionHash, "transaction hash", true),
  };
}

function approvalTransactionMatches(
  transaction: ExecutionTransaction,
  input: ReturnType<typeof normalizeApprovalInput>,
  expectedData: Hex,
  guard: Address,
): boolean {
  return transaction.chainId === DIANA_CHAIN_ID
    && transaction.hash.toLowerCase() === input.transactionHash.toLowerCase()
    && transaction.to !== null
    && sameAddress(transaction.to, guard)
    && sameAddress(transaction.from, input.signer)
    && transaction.input.toLowerCase() === expectedData.toLowerCase()
    && transaction.value === BigInt(0);
}

function assertSharedSnapshot(workspace: WorkspaceSnapshot, proposal: ProposalSnapshot): void {
  if (!validBlock(workspace.block) || !validBlock(proposal.block) || !sameBlock(workspace.block, proposal.block)) {
    fail("CHAIN_UNAVAILABLE", "workspace and proposal reads did not use the same canonical block");
  }
}

async function assertCanonical(reader: ChainReader, block: BlockSnapshot): Promise<void> {
  const [chainId, canonical] = await Promise.all([reader.getChainId(), reader.getBlock(block.number)]);
  if (chainId !== DIANA_CHAIN_ID) fail("WRONG_NETWORK", "expected Diana EVM chain 9800");
  if (!sameBlock(canonical, block)) fail("CHAIN_UNAVAILABLE", "approval context block is no longer canonical");
}

async function readSignerKey(reader: ChainReader, signer: Address, block: BlockSnapshot) {
  const value = await reader.readKeyStatus(signer, block);
  if (!Array.isArray(value) || value.length !== 4) fail("MALFORMED_CHAIN_DATA", "malformed signer registry status");
  const [registered, algorithmId, publicKey, possessionProven] = value;
  if (typeof registered !== "boolean" || typeof algorithmId !== "number" || !Number.isSafeInteger(algorithmId)
    || algorithmId < 0 || algorithmId > 255 || typeof possessionProven !== "boolean"
    || typeof publicKey !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(publicKey)
    || publicKey.length > 2 + ML_DSA_87_PUBLIC_KEY_BYTES * 2) {
    fail("MALFORMED_CHAIN_DATA", "malformed signer registry status");
  }
  return { registered, algorithmId, publicKey: publicKey as Hex, possessionProven };
}

function checkedAddress(value: unknown, label: string): Address {
  if (typeof value !== "string" || !isAddress(value)) fail("INVALID_INPUT", `${label} must be a 20-byte address`);
  const address = getAddress(value);
  if (address.toLowerCase() === ZERO_ADDRESS) fail("INVALID_INPUT", `${label} must not be zero`);
  return address;
}

function checkedHash(value: unknown, label: string, nonzero = false): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)
    || (nonzero && value.toLowerCase() === ZERO32.toLowerCase())) {
    fail("INVALID_INPUT", `${label} must be ${nonzero ? "nonzero " : ""}bytes32`);
  }
  return value as Hex;
}

function checkedBytes(value: unknown, label: string): Hex {
  if (typeof value !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(value)
    || value.length > 2 + MAX_APPROVAL_MESSAGE_BYTES * 2) {
    fail("MALFORMED_CHAIN_DATA", `malformed ${label}`);
  }
  return value as Hex;
}

function validBlock(value: BlockSnapshot): boolean {
  return Boolean(value && typeof value.number === "bigint" && value.number >= 0n
    && typeof value.timestamp === "bigint" && value.timestamp >= 0n
    && typeof value.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(value.hash));
}

function sameBlock(a: BlockSnapshot, b: BlockSnapshot): boolean {
  return validBlock(a) && validBlock(b) && a.number === b.number
    && a.timestamp === b.timestamp && a.hash.toLowerCase() === b.hash.toLowerCase();
}

function sameReceiptBlock(receipt: ExecutionReceipt, block: BlockSnapshot): boolean {
  return receipt.blockNumber >= 0n && receipt.blockNumber === block.number && /^0x[0-9a-fA-F]{64}$/.test(receipt.blockHash)
    && receipt.blockHash.toLowerCase() === block.hash.toLowerCase();
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function evidence(
  status: ApprovalEvidenceStatus,
  transactionHash: Hex | null,
  receiptBlock: BlockSnapshot | null,
  readbackBlock: BlockSnapshot | null,
  recordedFingerprint: Hex | null,
  currentlyEffective: boolean | null,
  reason: string,
): ApprovalEvidence {
  return { status, transactionHash, receiptBlock, readbackBlock, recordedFingerprint, currentlyEffective, reason };
}

function fail(code: ChainReadError["code"], message: string): never {
  throw new ChainReadError(code, message);
}

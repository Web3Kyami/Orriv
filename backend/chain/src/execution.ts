import { encodeFunctionData, getAddress, isAddress, parseAbi, type Address, type Hex } from "viem";
import type { GuardAction } from "./actions.ts";
import { DIANA_CHAIN_ID, ChainReadError, type ActionSnapshot, type BlockSnapshot, type ProposalSnapshot, type TargetSnapshot, type WorkspaceSnapshot } from "./index.ts";

const executeAbi = parseAbi(["function execute(bytes32 proposalId)"]);
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO32 = "0x" + "0".repeat(64);

export interface ExecutionTransaction {
  hash: Hex;
  chainId: number;
  to: string | null;
  from: string;
  input: Hex;
  value: bigint;
}

export interface ExecutionReceipt {
  transactionHash: Hex;
  status: "success" | "reverted";
  blockNumber: bigint;
  blockHash: Hex;
}

export interface ExecutionChainReader {
  getChainId(): Promise<number>;
  getTransaction(hash: Hex): Promise<ExecutionTransaction | null>;
  getReceipt(hash: Hex): Promise<ExecutionReceipt | null>;
  getBlock(number: bigint): Promise<BlockSnapshot>;
}

export interface ExecutionGateway {
  getWorkspace(): Promise<WorkspaceSnapshot>;
  getProposal(id: string): Promise<ProposalSnapshot>;
  readRegistryEntry(target: string, account: string): Promise<{ block: BlockSnapshot; target: TargetSnapshot; account: Address; enabled: boolean }>;
}

export type ExpectedPostcondition =
  | { kind: "paused"; target: string; paused: boolean }
  | { kind: "registryEntry"; target: string; account: string; enabled: boolean }
  | { kind: "targetRegistered"; target: string; targetKind: "pause" | "registry"; runtimeCodeHash: string }
  | { kind: "threshold"; thresholdKind: "pause" | "unpause" | "registry" | "governance"; threshold: number }
  | { kind: "signerMembership"; signer: string; registered: boolean; fingerprint?: string }
  | { kind: "signerReplacement"; removedSigner: string; replacementSigner: string; fingerprint: string }
  | { kind: "proposalStatus"; proposalId: string; status: "cancelled" };

export interface ReconcileExecutionInput {
  guard: string;
  trustedGuardRuntimeCodeHash: string;
  operationId: string;
  transactionHash: string;
  expectedExecutor: string;
  action: GuardAction;
  expectedPostcondition: ExpectedPostcondition;
}

export type ExecutionStatus = "unknown" | "pending" | "reverted" | "confirmed" | "readback_unavailable" | "mismatch";

export interface ExecutionEvidence {
  status: ExecutionStatus;
  operationId: Hex | null;
  transactionHash: Hex | null;
  receiptBlock: BlockSnapshot | null;
  proposalSnapshotBlock: BlockSnapshot | null;
  postconditionSnapshotBlock: BlockSnapshot | null;
  expectedPostcondition: ExpectedPostcondition | null;
  observedPostcondition: unknown;
  reason: string;
}

function normalizeAddress(value: string, label: string): Address {
  if (!isAddress(value)) throw new TypeError(label + " must be a 20-byte address");
  const address = getAddress(value);
  if (address.toLowerCase() === ZERO_ADDRESS) throw new TypeError(label + " must not be zero");
  return address;
}

function normalizeHash(value: string, label: string, nonzero = false): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value) || (nonzero && value.toLowerCase() === ZERO32)) {
    throw new TypeError(label + " must be " + (nonzero ? "nonzero " : "") + "bytes32");
  }
  return value as Hex;
}

function normalizeInput(input: ReconcileExecutionInput) {
  const guard = normalizeAddress(input.guard, "guard");
  const executor = normalizeAddress(input.expectedExecutor, "expected executor");
  const operationId = normalizeHash(input.operationId, "operation id", true);
  const transactionHash = normalizeHash(input.transactionHash, "transaction hash", true);
  const guardCodeHash = normalizeHash(input.trustedGuardRuntimeCodeHash, "trusted guard runtime hash", true);
  return { guard, executor, operationId, transactionHash, guardCodeHash };
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function actionMatches(actual: ActionSnapshot, expected: GuardAction): boolean {
  const zero = { target: ZERO_ADDRESS, account: ZERO_ADDRESS, flag: false, thresholdKind: 0, threshold: 0, signer: ZERO_ADDRESS, replacement: ZERO_ADDRESS, cancelProposal: ZERO32, expectedFingerprint: ZERO32, expectedTargetCodeHash: ZERO32 };
  let value: typeof zero & { kind: number };
  switch (expected.kind) {
    case "pause":
    case "unpause":
      value = { ...zero, kind: expected.kind === "pause" ? 0 : 1, target: normalizeAddress(expected.target, "action target") };
      break;
    case "setEntry":
      value = { ...zero, kind: 2, target: normalizeAddress(expected.target, "action target"), account: normalizeAddress(expected.account, "action account"), flag: expected.enabled };
      break;
    case "registerPauseTarget":
    case "registerRegistryTarget":
      value = { ...zero, kind: expected.kind === "registerPauseTarget" ? 3 : 4, target: normalizeAddress(expected.target, "action target"), expectedTargetCodeHash: normalizeHash(expected.expectedTargetCodeHash, "expected target runtime hash", true) };
      break;
    case "setThreshold": {
      const kinds = ["pause", "unpause", "registry", "governance"];
      value = { ...zero, kind: 5, thresholdKind: kinds.indexOf(expected.thresholdKind), threshold: expected.threshold };
      break;
    }
    case "addSigner":
      value = { ...zero, kind: 6, signer: normalizeAddress(expected.signer, "action signer"), expectedFingerprint: normalizeHash(expected.expectedFingerprint, "expected key fingerprint", true) };
      break;
    case "removeSigner":
      value = { ...zero, kind: 7, signer: normalizeAddress(expected.signer, "action signer") };
      break;
    case "replaceSigner":
      value = { ...zero, kind: 8, signer: normalizeAddress(expected.signer, "action signer"), replacement: normalizeAddress(expected.replacement, "replacement signer"), expectedFingerprint: normalizeHash(expected.expectedFingerprint, "expected key fingerprint", true) };
      break;
    case "cancel":
      value = { ...zero, kind: 9, cancelProposal: normalizeHash(expected.cancelProposal, "cancelled proposal id", true) };
      break;
    default:
      return false;
  }
  return actual.kind === value.kind
    && sameAddress(actual.target, value.target) && sameAddress(actual.account, value.account)
    && actual.flag === value.flag && actual.thresholdKind === value.thresholdKind && actual.threshold === value.threshold
    && sameAddress(actual.signer, value.signer) && sameAddress(actual.replacement, value.replacement)
    && actual.cancelProposal.toLowerCase() === value.cancelProposal.toLowerCase()
    && actual.expectedFingerprint.toLowerCase() === value.expectedFingerprint.toLowerCase()
    && actual.expectedTargetCodeHash.toLowerCase() === value.expectedTargetCodeHash.toLowerCase();
}

function inputTargetMatches(action: GuardAction, target: string): boolean {
  return "target" in action && sameAddress(action.target, target);
}

function expectedMatchesAction(action: GuardAction, expected: ExpectedPostcondition): boolean {
  switch (action.kind) {
    case "pause": return expected.kind === "paused" && inputTargetMatches(action, expected.target) && expected.paused;
    case "unpause": return expected.kind === "paused" && inputTargetMatches(action, expected.target) && !expected.paused;
    case "setEntry": return expected.kind === "registryEntry" && inputTargetMatches(action, expected.target)
      && sameAddress(action.account, expected.account) && action.enabled === expected.enabled;
    case "registerPauseTarget": return expected.kind === "targetRegistered" && expected.targetKind === "pause"
      && inputTargetMatches(action, expected.target) && action.expectedTargetCodeHash.toLowerCase() === expected.runtimeCodeHash.toLowerCase();
    case "registerRegistryTarget": return expected.kind === "targetRegistered" && expected.targetKind === "registry"
      && inputTargetMatches(action, expected.target) && action.expectedTargetCodeHash.toLowerCase() === expected.runtimeCodeHash.toLowerCase();
    case "setThreshold": return expected.kind === "threshold" && expected.thresholdKind === action.thresholdKind && expected.threshold === action.threshold;
    case "addSigner": return expected.kind === "signerMembership" && expected.registered && sameAddress(action.signer, expected.signer)
      && expected.fingerprint?.toLowerCase() === action.expectedFingerprint.toLowerCase();
    case "removeSigner": return expected.kind === "signerMembership" && !expected.registered && sameAddress(action.signer, expected.signer);
    case "replaceSigner": return expected.kind === "signerReplacement"
      && sameAddress(action.signer, expected.removedSigner) && sameAddress(action.replacement, expected.replacementSigner)
      && expected.fingerprint.toLowerCase() === action.expectedFingerprint.toLowerCase();
    case "cancel": return expected.kind === "proposalStatus" && expected.status === "cancelled"
      && /^0x[0-9a-fA-F]{64}$/.test(expected.proposalId) && action.cancelProposal.toLowerCase() === expected.proposalId.toLowerCase();
  }
}

function mismatchedAction(action: ActionSnapshot, expected: GuardAction): boolean {
  return !actionMatches(action, expected);
}

function canonicalStatus(input: ReconcileExecutionInput, error: unknown): ExecutionEvidence {
  const normalized = normalizeInput(input);
  return {
    status: "readback_unavailable",
    operationId: normalized.operationId,
    transactionHash: normalized.transactionHash,
    receiptBlock: null,
    proposalSnapshotBlock: null,
    postconditionSnapshotBlock: null,
    expectedPostcondition: input.expectedPostcondition,
    observedPostcondition: null,
    reason: error instanceof ChainReadError ? error.message : "Diana readback failed; execution is not confirmed",
  };
}

export async function reconcileExecution(
  reader: ExecutionChainReader,
  gateway: ExecutionGateway,
  input: ReconcileExecutionInput,
): Promise<ExecutionEvidence> {
  const { guard, executor, operationId, transactionHash, guardCodeHash } = normalizeInput(input);
  let receiptEvidence: BlockSnapshot | null = null;
  let proposalEvidence: BlockSnapshot | null = null;
  let postconditionEvidence: BlockSnapshot | null = null;
  let observedEvidence: unknown = null;
  if (!expectedMatchesAction(input.action, input.expectedPostcondition)) {
    return { status: "mismatch", operationId, transactionHash, receiptBlock: null, proposalSnapshotBlock: null, postconditionSnapshotBlock: null, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "expected postcondition does not correspond to the typed operation" };
  }
  try {
    if (await reader.getChainId() !== DIANA_CHAIN_ID) {
      return { status: "mismatch", operationId, transactionHash, receiptBlock: null, proposalSnapshotBlock: null, postconditionSnapshotBlock: null, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "wrong network; expected Diana EVM chain 9800" };
    }
    const [transaction, receipt] = await Promise.all([reader.getTransaction(transactionHash), reader.getReceipt(transactionHash)]);
    if (!transaction && !receipt) return { status: "unknown", operationId, transactionHash, receiptBlock: null, proposalSnapshotBlock: null, postconditionSnapshotBlock: null, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "transaction and receipt are not known by the reader" };
    if (!transaction) return { status: "readback_unavailable", operationId, transactionHash, receiptBlock: null, proposalSnapshotBlock: null, postconditionSnapshotBlock: null, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "receipt exists but the transaction body is unavailable" };

    const executeData = encodeFunctionData({ abi: executeAbi, functionName: "execute", args: [operationId] });
    if (transaction.hash.toLowerCase() !== transactionHash.toLowerCase()
      || transaction.chainId !== DIANA_CHAIN_ID || transaction.to === null || !sameAddress(transaction.to, guard)
      || !isAddress(transaction.to) || !isAddress(transaction.from) || !sameAddress(transaction.from, executor)
      || transaction.input.toLowerCase() !== executeData.toLowerCase() || transaction.value !== 0n) {
      return { status: "mismatch", operationId, transactionHash, receiptBlock: null, proposalSnapshotBlock: null, postconditionSnapshotBlock: null, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "transaction does not match the expected Diana guard execute(operationId) call" };
    }
    if (!receipt) return { status: "pending", operationId, transactionHash, receiptBlock: null, proposalSnapshotBlock: null, postconditionSnapshotBlock: null, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "matching execute transaction is known but has no receipt" };
    if (receipt.transactionHash.toLowerCase() !== transactionHash.toLowerCase()) {
      return { status: "mismatch", operationId, transactionHash, receiptBlock: null, proposalSnapshotBlock: null, postconditionSnapshotBlock: null, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "receipt transaction hash does not match the requested hash" };
    }
    const receiptBlock: BlockSnapshot = await reader.getBlock(receipt.blockNumber);
    receiptEvidence = receiptBlock;
    if (!/^0x[0-9a-fA-F]{64}$/.test(receipt.blockHash) || receipt.blockNumber < 0n
      || receiptBlock.number !== receipt.blockNumber || receiptBlock.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
      return { status: "mismatch", operationId, transactionHash, receiptBlock, proposalSnapshotBlock: null, postconditionSnapshotBlock: null, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "receipt block is not canonical" };
    }
    if (receipt.status !== "success" && receipt.status !== "reverted") {
      return { status: "readback_unavailable", operationId, transactionHash, receiptBlock, proposalSnapshotBlock: null, postconditionSnapshotBlock: null, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "receipt has an unknown status; execution is not confirmed" };
    }
    if (receipt.status === "reverted") return { status: "reverted", operationId, transactionHash, receiptBlock, proposalSnapshotBlock: null, postconditionSnapshotBlock: null, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "guard execute transaction reverted" };

    const [proposal, workspace] = await Promise.all([gateway.getProposal(operationId), gateway.getWorkspace()]);
    proposalEvidence = proposal.block;
    if (proposal.block.number < receipt.blockNumber || workspace.block.number < receipt.blockNumber) {
      return { status: "readback_unavailable", operationId, transactionHash, receiptBlock, proposalSnapshotBlock: proposal.block, postconditionSnapshotBlock: workspace.block, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "proposal or workspace readback predates the receipt" };
    }
    if (proposal.chainId !== DIANA_CHAIN_ID || workspace.chainId !== DIANA_CHAIN_ID
      || !sameAddress(workspace.guard.address, guard) || !sameAddress(workspace.guard.workspaceId, guard)
      || !sameAddress(workspace.guard.executor, executor)
      || workspace.guard.runtimeCodeHash.toLowerCase() !== guardCodeHash.toLowerCase()) {
      return { status: "mismatch", operationId, transactionHash, receiptBlock, proposalSnapshotBlock: proposal.block, postconditionSnapshotBlock: workspace.block, expectedPostcondition: input.expectedPostcondition, observedPostcondition: null, reason: "guard identity, authorized executor, or trusted runtime pin does not match readback" };
    }
    if (proposal.proposalId.toLowerCase() !== operationId.toLowerCase() || proposal.status !== "executed" || mismatchedAction(proposal.action, input.action)) {
      return { status: "mismatch", operationId, transactionHash, receiptBlock, proposalSnapshotBlock: proposal.block, postconditionSnapshotBlock: workspace.block, expectedPostcondition: input.expectedPostcondition, observedPostcondition: { status: proposal.status, action: proposal.action }, reason: "on-chain proposal is not executed with the expected typed action" };
    }

    const observed = await readExpectedPostcondition(gateway, workspace, proposal, input.expectedPostcondition);
    postconditionEvidence = observed.block;
    observedEvidence = observed.value;
    if (observed.block.number < receipt.blockNumber) {
      return { status: "readback_unavailable", operationId, transactionHash, receiptBlock, proposalSnapshotBlock: proposal.block, postconditionSnapshotBlock: observed.block, expectedPostcondition: input.expectedPostcondition, observedPostcondition: observed.value, reason: "target postcondition readback predates the receipt" };
    }
    if (!observed.matches) {
      return { status: "mismatch", operationId, transactionHash, receiptBlock, proposalSnapshotBlock: proposal.block, postconditionSnapshotBlock: observed.block, expectedPostcondition: input.expectedPostcondition, observedPostcondition: observed.value, reason: observed.reason };
    }
    for (const evidenceBlock of [receiptBlock, proposal.block, workspace.block, observed.block]) {
      const canonical = await reader.getBlock(evidenceBlock.number);
      if (canonical.number !== evidenceBlock.number || canonical.hash.toLowerCase() !== evidenceBlock.hash.toLowerCase()
        || canonical.timestamp !== evidenceBlock.timestamp) {
        return { status: "mismatch", operationId, transactionHash, receiptBlock, proposalSnapshotBlock: proposal.block, postconditionSnapshotBlock: observed.block, expectedPostcondition: input.expectedPostcondition, observedPostcondition: observed.value, reason: "receipt or readback block was reorganized during reconciliation" };
      }
    }
    return { status: "confirmed", operationId, transactionHash, receiptBlock, proposalSnapshotBlock: proposal.block, postconditionSnapshotBlock: observed.block, expectedPostcondition: input.expectedPostcondition, observedPostcondition: observed.value, reason: "canonical receipt, executed proposal, and typed target postcondition agree" };
  } catch (error) {
    return {
      ...canonicalStatus(input, error),
      receiptBlock: receiptEvidence,
      proposalSnapshotBlock: proposalEvidence,
      postconditionSnapshotBlock: postconditionEvidence,
      observedPostcondition: observedEvidence,
    };
  }
}

async function readExpectedPostcondition(
  gateway: ExecutionGateway,
  workspace: WorkspaceSnapshot,
  proposal: ProposalSnapshot,
  expected: ExpectedPostcondition,
): Promise<{ block: BlockSnapshot; value: unknown; matches: boolean; reason: string }> {
  if (expected.kind === "paused" || expected.kind === "registryEntry" || expected.kind === "targetRegistered") {
    const targetAddress = normalizeAddress(expected.target, "postcondition target");
    const targetKind = expected.kind === "targetRegistered" ? expected.targetKind : expected.kind === "paused" ? "pause" : "registry";
    const target = workspace.targets.find((candidate) => candidate.kind === targetKind && sameAddress(candidate.address, targetAddress));
    if (!target || !target.registered || !sameAddress(target.guard, workspace.guard.address)) {
      return { block: workspace.block, value: { registered: false, target: targetAddress }, matches: false, reason: "target registration or guard wiring readback does not match" };
    }
    if (expected.kind === "targetRegistered") {
      const matches = target.runtimeCodeHash.toLowerCase() === expected.runtimeCodeHash.toLowerCase();
      return { block: workspace.block, value: { registered: target.registered, runtimeCodeHash: target.runtimeCodeHash, proxySafety: target.proxySafety }, matches, reason: "registered target runtime hash does not match expected postcondition" };
    }
    if (expected.kind === "paused") {
      const matches = target.paused === expected.paused;
      return { block: workspace.block, value: { paused: target.paused, runtimeCodeHash: target.runtimeCodeHash, proxySafety: target.proxySafety }, matches, reason: "pause target readback does not match expected state" };
    }
    const result = await gateway.readRegistryEntry(targetAddress, normalizeAddress(expected.account, "registry account"));
    return { block: result.block, value: { enabled: result.enabled, targetCodeHash: result.target.runtimeCodeHash, proxySafety: result.target.proxySafety }, matches: result.enabled === expected.enabled && result.block.number >= workspace.block.number, reason: "registry target readback does not match expected state" };
  }
  if (expected.kind === "threshold") {
    const field = expected.thresholdKind === "pause" ? "pause" : expected.thresholdKind === "unpause" ? "unpause" : expected.thresholdKind;
    const observed = workspace.policy[field];
    return { block: workspace.block, value: { [expected.thresholdKind]: observed }, matches: observed === expected.threshold, reason: "policy threshold readback does not match expected value" };
  }
  if (expected.kind === "signerMembership") {
    const address = normalizeAddress(expected.signer, "signer postcondition");
    const signer = workspace.signers.find((candidate) => sameAddress(candidate.address, address));
    const registered = Boolean(signer);
    const fingerprintMatches = expected.fingerprint === undefined || signer?.keyFingerprint?.toLowerCase() === expected.fingerprint.toLowerCase();
    const matches = registered === expected.registered && fingerprintMatches;
    return { block: workspace.block, value: { registered, keyFingerprint: signer?.keyFingerprint ?? null, eligible: signer?.eligible ?? false }, matches, reason: "signer membership or fingerprint readback does not match" };
  }
  if (expected.kind === "signerReplacement") {
    const removedAddress = normalizeAddress(expected.removedSigner, "removed signer");
    const replacementAddress = normalizeAddress(expected.replacementSigner, "replacement signer");
    const oldStillRegistered = workspace.signers.some((signer) => sameAddress(signer.address, removedAddress));
    const replacement = workspace.signers.find((signer) => sameAddress(signer.address, replacementAddress));
    const matches = !oldStillRegistered && Boolean(replacement)
      && replacement?.keyFingerprint?.toLowerCase() === expected.fingerprint.toLowerCase();
    return { block: workspace.block, value: { removedSignerRegistered: oldStillRegistered, replacementSignerRegistered: Boolean(replacement), replacementFingerprint: replacement?.keyFingerprint ?? null }, matches, reason: "signer replacement readback does not show old signer removed and expected replacement registered" };
  }
  const cancelled = await gateway.getProposal(expected.proposalId);
  return { block: cancelled.block, value: { status: cancelled.status }, matches: cancelled.status === "cancelled", reason: "cancelled proposal status readback does not match" };
}

import { getAddress, isAddress, type Address, type Hex } from "viem";
import {
  addSignerAction,
  cancelAction,
  pauseAction,
  prepareExecuteRequest,
  registerPauseTargetAction,
  registerRegistryTargetAction,
  removeSignerAction,
  replaceSignerAction,
  setEntryAction,
  setThresholdAction,
  unpauseAction,
  type GuardAction,
  type UnsignedDianaTransactionRequest,
} from "./actions.ts";
import {
  DIANA_CHAIN_ID,
  type ActionSnapshot,
  type BlockSnapshot,
  type ProposalSnapshot,
  type WorkspaceSnapshot,
} from "./index.ts";
import {
  reconcileExecution,
  type ExecutionChainReader,
  type ExecutionEvidence,
  type ExecutionGateway,
  type ExpectedPostcondition,
} from "./execution.ts";
import type { SessionIdentity } from "./session-auth.ts";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO32 = `0x${"0".repeat(64)}`;

export type LiveExecutionErrorCode = "INVALID_REQUEST" | "UNAUTHORIZED" | "WRONG_WORKSPACE" | "WRONG_NETWORK" | "PROPOSAL_NOT_EXECUTABLE" | "STALE_SNAPSHOT" | "TARGET_NOT_TRUSTED" | "CHAIN_UNAVAILABLE";

export class LiveExecutionError extends Error {
  readonly code: LiveExecutionErrorCode;
  constructor(code: LiveExecutionErrorCode, message: string) {
    super(message);
    this.name = "LiveExecutionError";
    this.code = code;
  }
}

export interface LiveExecutionGateway extends ExecutionGateway {
  getProposal(id: string): Promise<ProposalSnapshot>;
  getWorkspace(): Promise<WorkspaceSnapshot>;
}

export interface LiveExecutionConfig {
  /** Server-owned Diana workspace. */
  guardAddress: string;
  expectedGuardRuntimeCodeHash: string;
  /** The designated contract executor, distinct from ordinary workspace signers. */
  expectedExecutor: string;
  /** Operator-maintained pins for targets whose implementations are independently verified immutable. */
  trustedImmutableTargetRuntimeHashes: Readonly<Record<string, string>>;
  gateway: LiveExecutionGateway;
  transactionReader: ExecutionChainReader;
}

export interface LiveExecutionIdentity {
  identity: SessionIdentity;
}

export interface PrepareLiveExecutionRequest extends LiveExecutionIdentity {
  proposalId: string;
}

export interface ReconcileLiveExecutionRequest extends PrepareLiveExecutionRequest {
  transactionHash: string;
}

function fail(code: LiveExecutionErrorCode, message: string): never {
  throw new LiveExecutionError(code, message);
}

function checkedAddress(value: unknown, label: string): Address {
  if (typeof value !== "string" || !isAddress(value)) fail("INVALID_REQUEST", `${label} is invalid`);
  return getAddress(value);
}

function checkedHash(value: unknown, label: string): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value) || value.toLowerCase() === ZERO32) {
    fail("INVALID_REQUEST", `${label} is invalid`);
  }
  return value as Hex;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail("INVALID_REQUEST", "request fields are invalid");
  }
}

function sameBlock(a: BlockSnapshot, b: BlockSnapshot): boolean {
  return a.number === b.number && a.hash.toLowerCase() === b.hash.toLowerCase() && a.timestamp === b.timestamp;
}

function mapAction(action: ActionSnapshot): GuardAction {
  try {
    switch (action.kind) {
      case 0: return pauseAction(action.target);
      case 1: return unpauseAction(action.target);
      case 2: return setEntryAction(action.target, action.account, action.flag);
      case 3: return registerPauseTargetAction(action.target, action.expectedTargetCodeHash);
      case 4: return registerRegistryTargetAction(action.target, action.expectedTargetCodeHash);
      case 5: {
        const kind = (["pause", "unpause", "registry", "governance"] as const)[action.thresholdKind];
        if (!kind) fail("PROPOSAL_NOT_EXECUTABLE", "proposal threshold action is malformed");
        return setThresholdAction(kind, action.threshold);
      }
      case 6: return addSignerAction(action.signer, action.expectedFingerprint);
      case 7: return removeSignerAction(action.signer);
      case 8: return replaceSignerAction(action.signer, action.replacement, action.expectedFingerprint);
      case 9: return cancelAction(action.cancelProposal);
      default: return fail("PROPOSAL_NOT_EXECUTABLE", "proposal action kind is unsupported");
    }
  } catch (error) {
    if (error instanceof LiveExecutionError) throw error;
    fail("PROPOSAL_NOT_EXECUTABLE", "proposal action is malformed");
  }
}

function postcondition(action: GuardAction): ExpectedPostcondition {
  switch (action.kind) {
    case "pause": return { kind: "paused", target: action.target, paused: true };
    case "unpause": return { kind: "paused", target: action.target, paused: false };
    case "setEntry": return { kind: "registryEntry", target: action.target, account: action.account, enabled: action.enabled };
    case "registerPauseTarget": return { kind: "targetRegistered", target: action.target, targetKind: "pause", runtimeCodeHash: action.expectedTargetCodeHash };
    case "registerRegistryTarget": return { kind: "targetRegistered", target: action.target, targetKind: "registry", runtimeCodeHash: action.expectedTargetCodeHash };
    case "setThreshold": return { kind: "threshold", thresholdKind: action.thresholdKind, threshold: action.threshold };
    case "addSigner": return { kind: "signerMembership", signer: action.signer, registered: true, fingerprint: action.expectedFingerprint };
    case "removeSigner": return { kind: "signerMembership", signer: action.signer, registered: false };
    case "replaceSigner": return { kind: "signerReplacement", removedSigner: action.signer, replacementSigner: action.replacement, fingerprint: action.expectedFingerprint };
    case "cancel": return { kind: "proposalStatus", proposalId: action.cancelProposal, status: "cancelled" };
  }
}

function targetForAction(action: GuardAction): { address: string; kind: "pause" | "registry"; candidateHash?: string } | null {
  switch (action.kind) {
    case "pause":
    case "unpause": return { address: action.target, kind: "pause" };
    case "setEntry": return { address: action.target, kind: "registry" };
    case "registerPauseTarget": return { address: action.target, kind: "pause", candidateHash: action.expectedTargetCodeHash };
    case "registerRegistryTarget": return { address: action.target, kind: "registry", candidateHash: action.expectedTargetCodeHash };
    default: return null;
  }
}

function assertPinnedTarget(action: GuardAction, workspace: WorkspaceSnapshot, pins: Readonly<Record<string, string>>, allowUnregisteredCandidate: boolean): void {
  const target = targetForAction(action);
  if (!target) return;
  const address = target.address.toLowerCase();
  const trustedHash = pins[address]?.toLowerCase();
  if (!trustedHash || !/^0x[0-9a-f]{64}$/.test(trustedHash)) {
    fail("TARGET_NOT_TRUSTED", "proposal target has no server-owned immutable runtime pin");
  }
  if (target.candidateHash) {
    if (target.candidateHash.toLowerCase() !== trustedHash) {
      fail("TARGET_NOT_TRUSTED", "candidate target hash does not match the server-owned immutable runtime pin");
    }
    const deployed = workspace.targets.find((item) => item.address.toLowerCase() === address && item.kind === target.kind);
    if (!deployed && allowUnregisteredCandidate) return;
    if (!deployed || !deployed.registered || deployed.guard.toLowerCase() !== workspace.guard.address.toLowerCase()
      || deployed.runtimeCodeHash.toLowerCase() !== trustedHash || deployed.compatibilityAssurance !== "caller-pinned-runtime-match") {
      fail("TARGET_NOT_TRUSTED", "registered candidate target does not match its trusted immutable runtime pin");
    }
    return;
  }
  const current = workspace.targets.find((item) => item.address.toLowerCase() === address && item.kind === target.kind);
  if (!current || !current.registered || current.guard.toLowerCase() !== workspace.guard.address.toLowerCase()
    || current.runtimeCodeHash.toLowerCase() !== trustedHash || current.compatibilityAssurance !== "caller-pinned-runtime-match") {
    fail("TARGET_NOT_TRUSTED", "registered target does not match its trusted immutable runtime pin");
  }
}

function assertIdentity(identity: SessionIdentity, guard: Address, executor: Address): void {
  if (!identity || typeof identity !== "object") fail("INVALID_REQUEST", "session identity is invalid");
  exactKeys(identity as unknown as Record<string, unknown>, ["address", "workspaceId", "chainId"]);
  if (identity.chainId !== DIANA_CHAIN_ID) fail("WRONG_NETWORK", "session is not scoped to Diana");
  if (typeof identity.workspaceId !== "string" || identity.workspaceId.toLowerCase() !== guard.toLowerCase()) {
    fail("WRONG_WORKSPACE", "session belongs to another workspace");
  }
  if (checkedAddress(identity.address, "session account").toLowerCase() !== executor.toLowerCase()) {
    fail("UNAUTHORIZED", "session account is not the configured executor");
  }
}

export function createLiveExecutionService(config: LiveExecutionConfig) {
  const guard = checkedAddress(config.guardAddress, "configured guard");
  const executor = checkedAddress(config.expectedExecutor, "configured executor");
  const guardHash = checkedHash(config.expectedGuardRuntimeCodeHash, "configured guard runtime hash");
  const pins: Record<string, string> = {};
  for (const [addressText, hashText] of Object.entries(config.trustedImmutableTargetRuntimeHashes)) {
    const normalized = checkedAddress(addressText, "trusted target address").toLowerCase();
    if (Object.hasOwn(pins, normalized)) fail("INVALID_REQUEST", "duplicate trusted target address");
    pins[normalized] = checkedHash(hashText, "trusted target runtime hash").toLowerCase();
  }

  function assertFreshWorkspace(workspace: WorkspaceSnapshot): void {
    if (workspace.chainId !== DIANA_CHAIN_ID) fail("WRONG_NETWORK", "workspace is not on Diana");
    if (workspace.guard.address.toLowerCase() !== guard.toLowerCase()
      || workspace.guard.workspaceId.toLowerCase() !== guard.toLowerCase()
      || workspace.guard.executor.toLowerCase() !== executor.toLowerCase()
      || workspace.guard.runtimeCodeHash.toLowerCase() !== guardHash.toLowerCase()) {
      fail("WRONG_WORKSPACE", "fresh workspace does not match the configured guard and executor");
    }
  }

  async function canonical(block: BlockSnapshot): Promise<void> {
    try {
      if (await config.transactionReader.getChainId() !== DIANA_CHAIN_ID) {
        fail("WRONG_NETWORK", "transaction reader is not connected to Diana");
      }
      const current = await config.transactionReader.getBlock(block.number);
      if (!sameBlock(current, block)) fail("STALE_SNAPSHOT", "proposal snapshot is no longer canonical");
    } catch (error) {
      if (error instanceof LiveExecutionError) throw error;
      fail("CHAIN_UNAVAILABLE", "canonical Diana block is unavailable");
    }
  }

  async function readFresh(proposalId: Hex): Promise<{ proposal: ProposalSnapshot; workspace: WorkspaceSnapshot; action: GuardAction }> {
    let proposal: ProposalSnapshot;
    let workspace: WorkspaceSnapshot;
    try {
      [proposal, workspace] = await Promise.all([config.gateway.getProposal(proposalId), config.gateway.getWorkspace()]);
    } catch {
      fail("CHAIN_UNAVAILABLE", "fresh Diana proposal state is unavailable");
    }
    if (!sameBlock(proposal.block, workspace.block)) fail("STALE_SNAPSHOT", "proposal and workspace reads do not share one snapshot");
    await canonical(proposal.block);
    assertFreshWorkspace(workspace);
    if (proposal.chainId !== DIANA_CHAIN_ID || proposal.proposalId.toLowerCase() !== proposalId.toLowerCase()) {
      fail("WRONG_NETWORK", "proposal identity does not match Diana request");
    }
    const action = mapAction(proposal.action);
    assertPinnedTarget(action, workspace, pins, true);
    return { proposal, workspace, action };
  }

  return Object.freeze({
    async prepare(input: PrepareLiveExecutionRequest): Promise<UnsignedDianaTransactionRequest> {
      if (!input || typeof input !== "object") fail("INVALID_REQUEST", "execution request is invalid");
      exactKeys(input as unknown as Record<string, unknown>, ["identity", "proposalId"]);
      assertIdentity(input.identity, guard, executor);
      const proposalId = checkedHash(input.proposalId, "proposal id");
      const { proposal, workspace } = await readFresh(proposalId);
      if (proposal.status !== "pending" || !proposal.quorumMet || proposal.validApprovalCount < proposal.requiredApprovals
        || proposal.requiredApprovals < 1 || proposal.expiredAtSnapshot || proposal.staleAtSnapshot
        || proposal.expiry <= proposal.block.timestamp || proposal.policyEpoch !== workspace.policy.epoch) {
        fail("PROPOSAL_NOT_EXECUTABLE", "proposal is not currently eligible for execution");
      }
      return prepareExecuteRequest(guard, proposalId);
    },

    async reconcile(input: ReconcileLiveExecutionRequest): Promise<ExecutionEvidence> {
      if (!input || typeof input !== "object") fail("INVALID_REQUEST", "execution receipt request is invalid");
      exactKeys(input as unknown as Record<string, unknown>, ["identity", "proposalId", "transactionHash"]);
      assertIdentity(input.identity, guard, executor);
      const proposalId = checkedHash(input.proposalId, "proposal id");
      const transactionHash = checkedHash(input.transactionHash, "transaction hash");
      const { action } = await readFresh(proposalId);
      const expectedPostcondition = postcondition(action);
      const checkedGateway: LiveExecutionGateway = {
        getProposal: id => config.gateway.getProposal(id),
        readRegistryEntry: async (target, account) => {
          const result = await config.gateway.readRegistryEntry(target, account);
          const trustedHash = pins[target.toLowerCase()];
          if (!trustedHash || result.target.address.toLowerCase() !== target.toLowerCase()
            || !result.target.registered || result.target.guard.toLowerCase() !== guard.toLowerCase()
            || result.target.runtimeCodeHash.toLowerCase() !== trustedHash
            || result.target.compatibilityAssurance !== "caller-pinned-runtime-match") {
            fail("TARGET_NOT_TRUSTED", "registry readback target does not match its trusted immutable runtime pin");
          }
          return result;
        },
        getWorkspace: async () => {
          const workspace = await config.gateway.getWorkspace();
          assertFreshWorkspace(workspace);
          assertPinnedTarget(action, workspace, pins, false);
          return workspace;
        },
      };
      try {
        return await reconcileExecution(config.transactionReader, checkedGateway, {
          guard,
          trustedGuardRuntimeCodeHash: guardHash,
          operationId: proposalId,
          transactionHash,
          expectedExecutor: executor,
          action,
          expectedPostcondition,
        });
      } catch {
        fail("CHAIN_UNAVAILABLE", "Diana execution receipt could not be reconciled");
      }
    },
  });
}

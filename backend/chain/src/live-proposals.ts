import { getAddress, isAddress, type Address, type Hex } from "viem";
import {
  addSignerAction,
  cancelAction,
  pauseAction,
  prepareProposeRequest,
  registerPauseTargetAction,
  registerRegistryTargetAction,
  removeSignerAction,
  replaceSignerAction,
  setEntryAction,
  setThresholdAction,
  unpauseAction,
  type GuardAction,
  type ThresholdActionKind,
  type UnsignedDianaTransactionRequest,
} from "./actions.ts";
import { ChainReadError, DIANA_CHAIN_ID, type ProposalSnapshot, type WorkspaceSnapshot } from "./index.ts";
import type { SessionIdentity } from "./session-auth.ts";
import { CandidateOnboardingError, type CandidateOnboardingInspector } from "./candidate-onboarding.ts";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO32 = `0x${"0".repeat(64)}`;
const THRESHOLD_KINDS = new Set<ThresholdActionKind>(["pause", "unpause", "registry", "governance"]);

export type LiveProposalErrorCode =
  | "INVALID_REQUEST"
  | "UNAUTHORIZED"
  | "WRONG_WORKSPACE"
  | "WRONG_NETWORK"
  | "UNSUPPORTED_ACTION"
  | "TARGET_NOT_REGISTERED"
  | "INVALID_POLICY"
  | "PROPOSAL_NOT_PENDING"
  | "STALE_SNAPSHOT"
  | "CHAIN_UNAVAILABLE";

export class LiveProposalError extends Error {
  readonly code: LiveProposalErrorCode;

  constructor(code: LiveProposalErrorCode, message: string) {
    super(message);
    this.name = "LiveProposalError";
    this.code = code;
  }
}

export interface LiveProposalGateway {
  getWorkspace(): Promise<WorkspaceSnapshot>;
  getProposal(id: string): Promise<ProposalSnapshot>;
}

export interface LiveProposalRequest {
  /** Must be the identity produced by fresh server-session authorization, never request JSON. */
  identity: SessionIdentity;
  action: GuardAction;
  /** Decimal Unix seconds or bigint. JSON callers must use decimal text to avoid precision loss. */
  expiry: string | bigint;
}

export interface LiveProposalConfig {
  /** Server-owned guard and workspace identity. Caller input cannot select either. */
  guardAddress: string;
  expectedGuardRuntimeCodeHash: string;
  /** Independently reviewed immutable target address -> runtime hash, not a proxy-shell pin. */
  immutableTargets: Readonly<Record<string, string>>;
  gateway: LiveProposalGateway;
  /** When supplied, candidate actions are inspected again against fresh chain state before encoding. */
  candidateOnboarding?: CandidateOnboardingInspector;
}

function fail(code: LiveProposalErrorCode, message: string): never {
  throw new LiveProposalError(code, message);
}

function address(value: unknown, label: string): Address {
  if (typeof value !== "string" || !isAddress(value)) fail("INVALID_REQUEST", `${label} is invalid`);
  return getAddress(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail("INVALID_REQUEST", "action fields do not match the selected typed action");
  }
}

function parseAction(value: unknown): GuardAction {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("INVALID_REQUEST", "action must be a typed action object");
  const action = value as Record<string, unknown>;
  switch (action.kind) {
    case "pause":
      exactKeys(action, ["kind", "target"]);
      return pauseAction(String(action.target));
    case "unpause":
      exactKeys(action, ["kind", "target"]);
      return unpauseAction(String(action.target));
    case "setEntry":
      exactKeys(action, ["kind", "target", "account", "enabled"]);
      if (typeof action.enabled !== "boolean") fail("INVALID_REQUEST", "enabled must be boolean");
      return setEntryAction(String(action.target), String(action.account), action.enabled);
    case "setThreshold":
      exactKeys(action, ["kind", "thresholdKind", "threshold"]);
      if (typeof action.thresholdKind !== "string" || !THRESHOLD_KINDS.has(action.thresholdKind as ThresholdActionKind)) {
        fail("INVALID_REQUEST", "threshold kind is invalid");
      }
      if (typeof action.threshold !== "number" || !Number.isSafeInteger(action.threshold)) {
        fail("INVALID_REQUEST", "threshold must be an integer");
      }
      return setThresholdAction(action.thresholdKind as ThresholdActionKind, action.threshold);
    case "removeSigner":
      exactKeys(action, ["kind", "signer"]);
      return removeSignerAction(String(action.signer));
    case "registerPauseTarget":
      exactKeys(action, ["kind", "target", "expectedTargetCodeHash"]);
      return registerPauseTargetAction(String(action.target), String(action.expectedTargetCodeHash));
    case "registerRegistryTarget":
      exactKeys(action, ["kind", "target", "expectedTargetCodeHash"]);
      return registerRegistryTargetAction(String(action.target), String(action.expectedTargetCodeHash));
    case "addSigner":
      exactKeys(action, ["kind", "signer", "expectedFingerprint"]);
      return addSignerAction(String(action.signer), String(action.expectedFingerprint));
    case "replaceSigner":
      exactKeys(action, ["kind", "signer", "replacement", "expectedFingerprint"]);
      return replaceSignerAction(String(action.signer), String(action.replacement), String(action.expectedFingerprint));
    case "cancel":
      exactKeys(action, ["kind", "cancelProposal"]);
      return cancelAction(String(action.cancelProposal));
    default:
      fail("UNSUPPORTED_ACTION", "unsupported live proposal action");
  }
}

function parseExpiry(value: unknown): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) fail("INVALID_REQUEST", "expiry must be a nonnegative Unix timestamp");
    return value;
  }
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) {
    fail("INVALID_REQUEST", "expiry must be decimal Unix seconds");
  }
  return BigInt(value);
}

function currentMember(snapshot: WorkspaceSnapshot, identity: SessionIdentity): boolean {
  const actor = identity.address.toLowerCase();
  return snapshot.guard.workspaceId.toLowerCase() === identity.workspaceId.toLowerCase()
    && (snapshot.guard.executor.toLowerCase() === actor
      || snapshot.signers.some(signer => signer.address.toLowerCase() === actor));
}

function matchingTarget(snapshot: WorkspaceSnapshot, target: Address, kind: "pause" | "registry", immutableTargets: Readonly<Record<string, string>>): void {
  const found = snapshot.targets.some(candidate => candidate.address.toLowerCase() === target.toLowerCase()
    && candidate.kind === kind && candidate.registered === true
    && candidate.compatibilityAssurance === "caller-pinned-runtime-match"
    && immutableTargets[target.toLowerCase()]?.toLowerCase() === candidate.runtimeCodeHash.toLowerCase()
    && candidate.guard.toLowerCase() === snapshot.guard.address.toLowerCase());
  if (!found) fail("TARGET_NOT_REGISTERED", `target is not a registered ${kind} target for this guard`);
}

function validatePolicyAction(action: GuardAction, snapshot: WorkspaceSnapshot, immutableTargets: Readonly<Record<string, string>>): void {
  if (action.kind === "pause" || action.kind === "unpause") {
    matchingTarget(snapshot, action.target, "pause", immutableTargets);
    return;
  }
  if (action.kind === "setEntry") {
    matchingTarget(snapshot, action.target, "registry", immutableTargets);
    return;
  }
  if (action.kind === "setThreshold") {
    const { threshold } = action;
    const { pause, unpause, registry, governance } = snapshot.policy;
    if (threshold > snapshot.signers.length) fail("INVALID_POLICY", "threshold exceeds the current signer count");
    if (action.thresholdKind === "governance" && threshold < Math.max(pause, unpause, registry)) {
      fail("INVALID_POLICY", "governance threshold cannot be lower than an affected policy threshold");
    }
    if (action.thresholdKind !== "governance" && governance < threshold) {
      fail("INVALID_POLICY", "governance threshold cannot be lower than the proposed policy threshold");
    }
    return;
  }
  if (action.kind === "removeSigner") {
    if (!snapshot.signers.some(signer => signer.address.toLowerCase() === action.signer.toLowerCase())) {
      fail("INVALID_POLICY", "signer is not currently a workspace member");
    }
    if (snapshot.signers.length <= 2 || snapshot.policy.governance > snapshot.signers.length - 1) {
      fail("INVALID_POLICY", "removing this signer would make the current governance quorum unreachable");
    }
  }
}

function assertSameSnapshot(workspace: WorkspaceSnapshot, proposal: ProposalSnapshot): void {
  if (proposal.chainId !== DIANA_CHAIN_ID
    || workspace.block.number !== proposal.block.number
    || workspace.block.hash.toLowerCase() !== proposal.block.hash.toLowerCase()
    || workspace.block.timestamp !== proposal.block.timestamp) {
    fail("STALE_SNAPSHOT", "proposal and workspace reads do not share the same canonical snapshot");
  }
}

async function inspectCandidate<T>(inspect: Promise<T> | undefined): Promise<T> {
  if (!inspect) fail("UNSUPPORTED_ACTION", "candidate inspection is not configured for this deployment");
  try {
    return await inspect;
  } catch (error) {
    if (!(error instanceof CandidateOnboardingError)) throw error;
    if (error.code === "CHAIN_UNAVAILABLE") fail("CHAIN_UNAVAILABLE", "candidate state is unavailable");
    if (error.code === "STALE_SNAPSHOT") fail("STALE_SNAPSHOT", "candidate state changed during inspection");
    if (error.code === "WRONG_NETWORK") fail("WRONG_NETWORK", "candidate reader is not on Diana");
    if (error.code === "WRONG_WORKSPACE") fail("WRONG_WORKSPACE", "candidate belongs to another workspace");
    if (error.code === "UNAUTHORIZED") fail("UNAUTHORIZED", "account is no longer a workspace member");
    if (error.code === "TARGET_NOT_TRUSTED") fail("TARGET_NOT_REGISTERED", "candidate target is not trusted by this deployment");
    fail("INVALID_POLICY", "candidate does not satisfy onboarding requirements");
  }
}

/**
 * Prepares only supported, typed OrrivGuard proposal requests. It never broadcasts,
 * signs, accepts calldata, or accepts guard/workspace selection from request input.
 */
export function createLiveProposalService(config: LiveProposalConfig) {
  const guard = address(config.guardAddress, "configured guard");
  const runtimeCodeHash = config.expectedGuardRuntimeCodeHash.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(runtimeCodeHash)) fail("INVALID_REQUEST", "configured guard runtime hash is invalid");
  const immutableTargets: Record<string, string> = {};
  for (const [target, hash] of Object.entries(config.immutableTargets ?? {})) {
    const normalized = address(target, "immutable target").toLowerCase();
    if (typeof hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(hash) || immutableTargets[normalized]) fail("INVALID_REQUEST", "immutable target evidence is invalid");
    immutableTargets[normalized] = hash.toLowerCase();
  }

  return Object.freeze({
    async prepare(input: LiveProposalRequest): Promise<UnsignedDianaTransactionRequest> {
      if (!input || typeof input !== "object") fail("INVALID_REQUEST", "proposal request is invalid");
      exactKeys(input as unknown as Record<string, unknown>, ["identity", "action", "expiry"]);
      const identity = input.identity;
      if (!identity || identity.chainId !== DIANA_CHAIN_ID) fail("WRONG_NETWORK", "session is not scoped to Diana");
      exactKeys(identity as unknown as Record<string, unknown>, ["address", "workspaceId", "chainId"]);
      if (identity.workspaceId.toLowerCase() !== guard.toLowerCase()) fail("WRONG_WORKSPACE", "session belongs to another workspace");
      const actor = address(identity.address, "session account");
      const action = parseAction(input.action);
      const expiry = parseExpiry(input.expiry);

      let snapshot: WorkspaceSnapshot;
      try {
        snapshot = await config.gateway.getWorkspace();
      } catch {
        fail("CHAIN_UNAVAILABLE", "fresh Diana workspace state is unavailable");
      }
      if (snapshot.chainId !== DIANA_CHAIN_ID) fail("WRONG_NETWORK", "workspace is not on Diana");
      if (snapshot.guard.address.toLowerCase() !== guard.toLowerCase()
        || snapshot.guard.workspaceId.toLowerCase() !== guard.toLowerCase()
        || snapshot.guard.runtimeCodeHash.toLowerCase() !== runtimeCodeHash) {
        fail("WRONG_WORKSPACE", "fresh workspace does not match the configured guard");
      }
      const authorizedIdentity: SessionIdentity = { address: actor, workspaceId: guard, chainId: DIANA_CHAIN_ID };
      if (!currentMember(snapshot, authorizedIdentity)) fail("UNAUTHORIZED", "account is no longer a workspace member");

      validatePolicyAction(action, snapshot, immutableTargets);
      if (action.kind === "addSigner") {
        const candidate = await inspectCandidate(config.candidateOnboarding?.inspectSigner(identity, action.signer));
        if (candidate.address.toLowerCase() !== action.signer.toLowerCase() || candidate.algorithmId !== 1
          || candidate.possessionProven !== true || candidate.keyFingerprint.toLowerCase() !== action.expectedFingerprint.toLowerCase()) {
          fail("INVALID_POLICY", "candidate signer fingerprint changed during preparation");
        }
      } else if (action.kind === "replaceSigner") {
        const candidate = await inspectCandidate(config.candidateOnboarding?.inspectReplacement(identity, action.signer, action.replacement));
        if (candidate.address.toLowerCase() !== action.replacement.toLowerCase() || candidate.algorithmId !== 1
          || candidate.possessionProven !== true || candidate.keyFingerprint.toLowerCase() !== action.expectedFingerprint.toLowerCase()) {
          fail("INVALID_POLICY", "replacement signer fingerprint changed during preparation");
        }
      } else if (action.kind === "registerPauseTarget" || action.kind === "registerRegistryTarget") {
        const kind = action.kind === "registerPauseTarget" ? "pause" : "registry";
        const candidate = await inspectCandidate(config.candidateOnboarding?.inspectTarget(identity, action.target, kind));
        if (candidate.address.toLowerCase() !== action.target.toLowerCase() || candidate.kind !== kind
          || candidate.guard.toLowerCase() !== guard.toLowerCase()
          || candidate.runtimeCodeHash.toLowerCase() !== action.expectedTargetCodeHash.toLowerCase()) {
          fail("INVALID_POLICY", "candidate target runtime changed during preparation");
        }
      }
      if (action.kind === "cancel") {
        let proposal: ProposalSnapshot;
        try {
          proposal = await config.gateway.getProposal(action.cancelProposal);
        } catch {
          fail("CHAIN_UNAVAILABLE", "current proposal state is unavailable");
        }
        assertSameSnapshot(snapshot, proposal);
        if (proposal.proposalId.toLowerCase() !== action.cancelProposal.toLowerCase() || proposal.status !== "pending") {
          fail("PROPOSAL_NOT_PENDING", "only a currently pending proposal can be cancelled");
        }
      }

      try {
        return prepareProposeRequest(guard, action, expiry, snapshot.block.timestamp);
      } catch (error) {
        if (error instanceof TypeError) fail("INVALID_REQUEST", error.message);
        throw error;
      }
    },
  });
}

export type { GuardAction };

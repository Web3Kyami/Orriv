import {
  addSignerAction,
  prepareProposeRequest,
  registerPauseTargetAction,
  registerRegistryTargetAction,
  replaceSignerAction,
  type UnsignedDianaTransactionRequest,
} from "./actions.ts";
import {
  ChainReadError,
  DIANA_CHAIN_ID,
  MAX_SIGNERS,
  MAX_TARGETS_PER_KIND,
  ML_DSA_87,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  type BlockSnapshot,
  type ChainReader,
  type SignerSnapshot,
  type WorkspaceSnapshot,
} from "./index.ts";
import { getAddress, isAddress, keccak256, type Address, type Hex } from "viem";
import type { SessionIdentity } from "./session-auth.ts";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO32 = `0x${"0".repeat(64)}`;

export type CandidateOnboardingErrorCode = "INVALID_REQUEST" | "UNAUTHORIZED" | "WRONG_NETWORK" | "WRONG_WORKSPACE" | "STALE_SNAPSHOT" | "CHAIN_UNAVAILABLE" | "INVALID_SIGNER_CANDIDATE" | "INELIGIBLE_KEY" | "DUPLICATE_SIGNER" | "INVALID_TARGET_CANDIDATE" | "TARGET_NOT_TRUSTED" | "CAPACITY" | "INVALID_POLICY";

export class CandidateOnboardingError extends Error {
  readonly code: CandidateOnboardingErrorCode;
  constructor(code: CandidateOnboardingErrorCode, message: string) {
    super(message);
    this.name = "CandidateOnboardingError";
    this.code = code;
  }
}

export interface CandidateOnboardingGateway {
  getWorkspace(): Promise<WorkspaceSnapshot>;
}

export interface CandidateOnboardingConfig {
  guardAddress: string;
  expectedGuardRuntimeCodeHash: string;
  /** Server-owned pins for target addresses reviewed as immutable and compatible. */
  immutableTargetRuntimeHashes: Readonly<Record<string, string>>;
  gateway: CandidateOnboardingGateway;
  reader: ChainReader;
}

export interface CandidateSignerInspection {
  readonly address: Address;
  readonly keyFingerprint: Hex;
  readonly algorithmId: typeof ML_DSA_87;
  readonly possessionProven: true;
  readonly block: BlockSnapshot;
}

export interface CandidateTargetInspection {
  readonly address: Address;
  readonly kind: "pause" | "registry";
  readonly runtimeCodeHash: Hex;
  readonly guard: Address;
  readonly block: BlockSnapshot;
}

export interface CandidateOnboardingInspector {
  inspectSigner(identity: SessionIdentity, candidateText: string): Promise<CandidateSignerInspection>;
  inspectReplacement(identity: SessionIdentity, currentText: string, candidateText: string): Promise<CandidateSignerInspection>;
  inspectTarget(identity: SessionIdentity, candidateText: string, kind: "pause" | "registry"): Promise<CandidateTargetInspection>;
}

function fail(code: CandidateOnboardingErrorCode, message: string): never {
  throw new CandidateOnboardingError(code, message);
}

function checkedAddress(value: unknown, label: string): Address {
  if (typeof value !== "string" || !isAddress(value)) fail("INVALID_REQUEST", `${label} is invalid`);
  const normalized = getAddress(value);
  if (normalized.toLowerCase() === ZERO_ADDRESS) fail("INVALID_REQUEST", `${label} cannot be zero`);
  return normalized;
}

function sameBlock(a: BlockSnapshot, b: BlockSnapshot): boolean {
  return a.number === b.number && a.timestamp === b.timestamp && a.hash.toLowerCase() === b.hash.toLowerCase();
}

function asTuple(value: unknown, length: number, label: string): unknown[] {
  if (!Array.isArray(value) || value.length !== length) fail("CHAIN_UNAVAILABLE", `${label} is unavailable or malformed`);
  return value;
}

function asBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") fail("CHAIN_UNAVAILABLE", `${label} is unavailable or malformed`);
  return value;
}

function currentMember(snapshot: WorkspaceSnapshot, identity: SessionIdentity): boolean {
  const actor = identity.address.toLowerCase();
  return snapshot.guard.workspaceId.toLowerCase() === identity.workspaceId.toLowerCase()
    && (snapshot.guard.executor.toLowerCase() === actor || snapshot.signers.some((signer) => signer.address.toLowerCase() === actor));
}

function parseExpiry(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) fail("INVALID_REQUEST", "expiry must be decimal Unix seconds");
  return BigInt(value);
}

function assertThresholdsReachable(snapshot: WorkspaceSnapshot, signerCount = snapshot.signers.length): void {
  const thresholds = [snapshot.policy.pause, snapshot.policy.unpause, snapshot.policy.registry, snapshot.policy.governance];
  if (signerCount > MAX_SIGNERS || thresholds.some((value) => value < 1 || value > signerCount)) {
    fail("INVALID_POLICY", "current workspace quorum is invalid or unreachable");
  }
}

export function createCandidateOnboardingService(config: CandidateOnboardingConfig) {
  const guard = checkedAddress(config.guardAddress, "configured guard");
  if (!/^0x[0-9a-fA-F]{64}$/.test(config.expectedGuardRuntimeCodeHash)) fail("INVALID_REQUEST", "configured guard runtime hash is invalid");
  const guardHash = config.expectedGuardRuntimeCodeHash.toLowerCase();
  const targetPins: Record<string, string> = {};
  for (const [addressText, hashText] of Object.entries(config.immutableTargetRuntimeHashes)) {
    const address = checkedAddress(addressText, "trusted target address").toLowerCase();
    if (Object.hasOwn(targetPins, address) || !/^0x[0-9a-fA-F]{64}$/.test(hashText)) fail("INVALID_REQUEST", "trusted target pin is invalid");
    targetPins[address] = hashText.toLowerCase();
  }

  async function fresh(identity: SessionIdentity): Promise<WorkspaceSnapshot> {
    if (!identity || typeof identity !== "object" || typeof identity.address !== "string" || typeof identity.workspaceId !== "string") {
      fail("INVALID_REQUEST", "session identity is malformed");
    }
    if (identity.chainId !== DIANA_CHAIN_ID) fail("WRONG_NETWORK", "session is not scoped to Diana");
    const actor = checkedAddress(identity.address, "session account");
    const workspaceId = checkedAddress(identity.workspaceId, "session workspace");
    if (workspaceId.toLowerCase() !== guard.toLowerCase()) fail("WRONG_WORKSPACE", "session belongs to another workspace");
    let snapshot: WorkspaceSnapshot;
    try {
      snapshot = await config.gateway.getWorkspace();
      if (await config.reader.getChainId() !== DIANA_CHAIN_ID) fail("WRONG_NETWORK", "candidate reader is not connected to Diana");
      const canonical = await config.reader.getBlock(snapshot.block.number);
      if (!sameBlock(canonical, snapshot.block)) fail("STALE_SNAPSHOT", "workspace snapshot is no longer canonical");
    } catch (error) {
      if (error instanceof CandidateOnboardingError) throw error;
      if (error instanceof ChainReadError && error.code === "WRONG_NETWORK") fail("WRONG_NETWORK", "candidate reader is not connected to Diana");
      fail("CHAIN_UNAVAILABLE", "fresh Diana workspace state is unavailable");
    }
    if (snapshot.chainId !== DIANA_CHAIN_ID) fail("WRONG_NETWORK", "workspace is not on Diana");
    if (snapshot.guard.address.toLowerCase() !== guard.toLowerCase() || snapshot.guard.workspaceId.toLowerCase() !== guard.toLowerCase()
      || snapshot.guard.runtimeCodeHash.toLowerCase() !== guardHash) fail("WRONG_WORKSPACE", "workspace does not match the configured guard");
    if (!currentMember(snapshot, { ...identity, address: actor, workspaceId })) fail("UNAUTHORIZED", "account is no longer a workspace member");
    assertThresholdsReachable(snapshot);
    return snapshot;
  }

  async function confirmCanonical(block: BlockSnapshot): Promise<void> {
    try {
      const current = await config.reader.getBlock(block.number);
      if (!sameBlock(current, block)) fail("STALE_SNAPSHOT", "candidate inspection snapshot is no longer canonical");
    } catch (error) {
      if (error instanceof CandidateOnboardingError) throw error;
      fail("CHAIN_UNAVAILABLE", "candidate inspection could not confirm its canonical snapshot");
    }
  }

  async function inspectSignerAt(address: Address, snapshot: WorkspaceSnapshot, excludedSigner?: Address): Promise<CandidateSignerInspection> {
    if (address.toLowerCase() === excludedSigner?.toLowerCase()) fail("DUPLICATE_SIGNER", "replacement signer must differ from the current signer");
    if (snapshot.signers.some((signer) => signer.address.toLowerCase() === address.toLowerCase())) fail("DUPLICATE_SIGNER", "candidate is already a workspace signer");
    if (!excludedSigner && snapshot.signers.length >= MAX_SIGNERS) fail("CAPACITY", "workspace has reached the signer limit");
    if (snapshot.signers.some((signer) => signer.address.toLowerCase() !== excludedSigner?.toLowerCase()
      && (!signer.eligible || !signer.registered || !signer.possessionProven || signer.algorithmId !== ML_DSA_87 || !signer.keyFingerprint))) {
      fail("INELIGIBLE_KEY", "an existing signer key cannot pass the guard's uniqueness check");
    }
    try {
      const [memberRaw, eligibilityRaw, statusRaw] = await Promise.all([
        config.reader.readGuard(guard, "isSigner", [address], snapshot.block),
        config.reader.readGuard(guard, "signerEligibility", [address], snapshot.block),
        config.reader.readKeyStatus(address, snapshot.block),
      ]);
      const member = asBoolean(memberRaw, "candidate signer membership");
      const eligibility = asTuple(eligibilityRaw, 3, "candidate signer eligibility");
      if (member || asBoolean(eligibility[0], "candidate membership tuple")) fail("DUPLICATE_SIGNER", "candidate is already a workspace signer");
      if (asBoolean(eligibility[1], "candidate eligibility tuple") || eligibility[2] !== ZERO32) fail("CHAIN_UNAVAILABLE", "candidate membership reads disagree");
      const [registeredRaw, algorithmRaw, keyRaw, possessionRaw] = asTuple(statusRaw, 4, "candidate PQ key status");
      const registered = asBoolean(registeredRaw, "candidate key registration");
      const possessionProven = asBoolean(possessionRaw, "candidate key possession proof");
      if (!registered || algorithmRaw !== ML_DSA_87 || !possessionProven || typeof keyRaw !== "string"
        || !/^0x(?:[0-9a-fA-F]{2})+$/.test(keyRaw) || keyRaw.length !== 2 + ML_DSA_87_PUBLIC_KEY_BYTES * 2) {
        fail("INELIGIBLE_KEY", "candidate does not have a registered possession-proven ML-DSA-87 key");
      }
      const fingerprint = keccak256(keyRaw as Hex);
      if (snapshot.signers.some((signer) => signer.address.toLowerCase() !== excludedSigner?.toLowerCase()
        && signer.keyFingerprint?.toLowerCase() === fingerprint.toLowerCase())) {
        fail("DUPLICATE_SIGNER", "candidate PQ key is already assigned to a workspace signer");
      }
      await confirmCanonical(snapshot.block);
      return Object.freeze({ address, keyFingerprint: fingerprint, algorithmId: ML_DSA_87, possessionProven: true, block: snapshot.block });
    } catch (error) {
      if (error instanceof CandidateOnboardingError) throw error;
      fail("CHAIN_UNAVAILABLE", "candidate PQ key state is unavailable");
    }
  }

  async function inspectTargetAt(address: Address, kind: "pause" | "registry", snapshot: WorkspaceSnapshot): Promise<CandidateTargetInspection> {
    const trustedHash = targetPins[address.toLowerCase()];
    if (!trustedHash) fail("TARGET_NOT_TRUSTED", "candidate target is not on the server-owned immutable target allowlist");
    const sameAddress = (candidate: string) => candidate.toLowerCase() === address.toLowerCase();
    if (snapshot.targets.some((target) => sameAddress(target.address))) fail("INVALID_TARGET_CANDIDATE", "candidate address is already registered as a workspace target");
    if (snapshot.targets.filter((target) => target.kind === kind).length >= MAX_TARGETS_PER_KIND) fail("CAPACITY", "workspace has reached the target limit for this kind");
    try {
      const [code, targetGuardRaw, ifaceRaw, alreadyPauseRaw, alreadyRegistryRaw] = await Promise.all([
        config.reader.getBytecode(address, snapshot.block),
        config.reader.readTarget(address, "guard", [], snapshot.block),
        kind === "pause"
          ? config.reader.readTarget(address, "paused", [], snapshot.block)
          : config.reader.readTarget(address, "isEntryEnabled", [ZERO_ADDRESS], snapshot.block),
        config.reader.readGuard(guard, "isPauseTarget", [address], snapshot.block),
        config.reader.readGuard(guard, "isRegistryTarget", [address], snapshot.block),
      ]);
      if (!code || code === "0x") fail("INVALID_TARGET_CANDIDATE", "candidate target has no runtime code");
      const runtimeCodeHash = keccak256(code);
      if (runtimeCodeHash.toLowerCase() !== trustedHash) fail("TARGET_NOT_TRUSTED", "candidate runtime does not match its server-owned immutable pin");
      if (typeof targetGuardRaw !== "string" || !isAddress(targetGuardRaw) || getAddress(targetGuardRaw).toLowerCase() !== guard.toLowerCase()) {
        fail("INVALID_TARGET_CANDIDATE", "candidate target is not wired to this guard");
      }
      if (typeof ifaceRaw !== "boolean") fail("INVALID_TARGET_CANDIDATE", "candidate target does not implement the required typed interface");
      if (asBoolean(alreadyPauseRaw, "pause target registration") || asBoolean(alreadyRegistryRaw, "registry target registration")) {
        fail("INVALID_TARGET_CANDIDATE", "candidate is already registered with the guard");
      }
      await confirmCanonical(snapshot.block);
      return Object.freeze({ address, kind, runtimeCodeHash, guard, block: snapshot.block });
    } catch (error) {
      if (error instanceof CandidateOnboardingError) throw error;
      fail("CHAIN_UNAVAILABLE", "candidate target inspection is unavailable");
    }
  }

  return Object.freeze({
    async inspectSigner(identity: SessionIdentity, candidateText: string): Promise<CandidateSignerInspection> {
      const candidate = checkedAddress(candidateText, "candidate signer");
      const snapshot = await fresh(identity);
      return inspectSignerAt(candidate, snapshot);
    },

    async inspectReplacement(identity: SessionIdentity, currentText: string, candidateText: string): Promise<CandidateSignerInspection> {
      const current = checkedAddress(currentText, "current signer");
      const candidate = checkedAddress(candidateText, "replacement signer");
      const snapshot = await fresh(identity);
      if (!snapshot.signers.some((signer) => signer.address.toLowerCase() === current.toLowerCase())) {
        fail("INVALID_SIGNER_CANDIDATE", "source signer is not currently registered");
      }
      if (snapshot.signers.length < 2 || snapshot.policy.governance > snapshot.signers.length) {
        fail("INVALID_POLICY", "current governance quorum is unreachable");
      }
      return inspectSignerAt(candidate, snapshot, current);
    },

    async inspectTarget(identity: SessionIdentity, candidateText: string, kind: "pause" | "registry"): Promise<CandidateTargetInspection> {
      const candidate = checkedAddress(candidateText, "candidate target");
      if (kind !== "pause" && kind !== "registry") fail("INVALID_REQUEST", "target kind is invalid");
      const snapshot = await fresh(identity);
      return inspectTargetAt(candidate, kind, snapshot);
    },

    async prepareAddSigner(identity: SessionIdentity, candidateText: string, expiryInput: string | bigint): Promise<UnsignedDianaTransactionRequest> {
      const candidate = checkedAddress(candidateText, "candidate signer");
      const snapshot = await fresh(identity);
      const inspected = await inspectSignerAt(candidate, snapshot);
      return prepareProposeRequest(guard, addSignerAction(candidate, inspected.keyFingerprint), parseExpiry(expiryInput), snapshot.block.timestamp);
    },

    async prepareReplaceSigner(identity: SessionIdentity, currentText: string, candidateText: string, expiryInput: string | bigint): Promise<UnsignedDianaTransactionRequest> {
      const current = checkedAddress(currentText, "current signer");
      const candidate = checkedAddress(candidateText, "replacement signer");
      const snapshot = await fresh(identity);
      const inspected = await inspectSignerAt(candidate, snapshot, current);
      if (!snapshot.signers.some((signer) => signer.address.toLowerCase() === current.toLowerCase())) fail("INVALID_SIGNER_CANDIDATE", "source signer is not currently registered");
      if (snapshot.signers.length < 2 || snapshot.policy.governance > snapshot.signers.length) fail("INVALID_POLICY", "current governance quorum is unreachable");
      return prepareProposeRequest(guard, replaceSignerAction(current, candidate, inspected.keyFingerprint), parseExpiry(expiryInput), snapshot.block.timestamp);
    },

    async prepareTargetRegistration(identity: SessionIdentity, candidateText: string, kind: "pause" | "registry", expiryInput: string | bigint): Promise<UnsignedDianaTransactionRequest> {
      const candidate = checkedAddress(candidateText, "candidate target");
      if (kind !== "pause" && kind !== "registry") fail("INVALID_REQUEST", "target kind is invalid");
      const snapshot = await fresh(identity);
      const inspected = await inspectTargetAt(candidate, kind, snapshot);
      const action = kind === "pause"
        ? registerPauseTargetAction(candidate, inspected.runtimeCodeHash)
        : registerRegistryTargetAction(candidate, inspected.runtimeCodeHash);
      return prepareProposeRequest(guard, action, parseExpiry(expiryInput), snapshot.block.timestamp);
    },
  });
}

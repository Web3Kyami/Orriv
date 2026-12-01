import type {
  ContractListRecord,
  SignerRecord,
  WorkspaceStatusLabel,
} from "../../components/WorkspaceLists";

/** Structural input contract, matching the chain gateway without importing its server runtime. */
export type DianaWorkspaceSnapshot = {
  chainId: 9800;
  block: { number: bigint; hash: string; timestamp: bigint };
  guard: { address: string; workspaceId: string; workspaceName: string; executor: string; runtimeCodeHash: string };
  policy: { epoch: bigint; pause: number; unpause: number; registry: number; governance: number };
  signers: readonly { address: string; eligible: boolean; registered: boolean; possessionProven: boolean; algorithmId: number; keyFingerprint: string | null }[];
  targets: readonly {
    kind: "pause" | "registry";
    address: string;
    registered: true;
    guard: string;
    runtimeCodeHash: string;
    compatibilityAssurance: "caller-pinned-runtime-match" | "unverified";
    proxySafety: "unverified";
    paused?: boolean;
    registryReadbackAvailable: boolean;
  }[];
};

/**
 * A read-only presentation projection of a successful Diana gateway snapshot.
 * It contains no user/session identity and grants no authority to act.
 */
export type LiveWorkspacePresentation = {
  chainId: number;
  block: { number: string; hash: string; timestamp: string };
  workspace: { name: string; address: string; executor: string; runtimeCodeHash: string };
  policy: {
    epoch: string;
    pause: number;
    unpause: number;
    registry: number;
    governance: number;
  };
  signers: readonly SignerRecord[];
  targets: readonly (ContractListRecord & {
    kind: "pause" | "registry";
    runtimeCodeHash: string;
    compatibilityAssurance: "caller-pinned-runtime-match" | "unverified";
    proxySafety: "unverified";
    registryReadbackAvailable: boolean;
  })[];
};

export class LiveWorkspaceMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveWorkspaceMappingError";
  }
}

const status = (label: string, tone: WorkspaceStatusLabel["tone"]): WorkspaceStatusLabel => ({ label, tone });
const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

function assertSnapshot(snapshot: DianaWorkspaceSnapshot): void {
  if (!snapshot || snapshot.chainId !== 9800) throw new LiveWorkspaceMappingError("Expected a Diana chain workspace snapshot.");
  if (!snapshot.block || typeof snapshot.block.number !== "bigint" || snapshot.block.number < BigInt(0) ||
      typeof snapshot.block.timestamp !== "bigint" || snapshot.block.timestamp < BigInt(0) ||
      typeof snapshot.block.hash !== "string" || !/^0x[\da-f]{64}$/i.test(snapshot.block.hash)) {
    throw new LiveWorkspaceMappingError("Workspace snapshot has no valid pinned block.");
  }
  if (!snapshot.guard || snapshot.guard.address !== snapshot.guard.workspaceId ||
      !snapshot.guard.workspaceName?.trim() || !snapshot.guard.executor ||
      !/^0x[\da-f]{64}$/i.test(snapshot.guard.runtimeCodeHash)) {
    throw new LiveWorkspaceMappingError("Workspace snapshot has incomplete guard identity evidence.");
  }
  if (!snapshot.policy || [snapshot.policy.pause, snapshot.policy.unpause, snapshot.policy.registry, snapshot.policy.governance]
      .some((threshold) => !Number.isSafeInteger(threshold) || threshold < 1) || typeof snapshot.policy.epoch !== "bigint" || snapshot.policy.epoch < BigInt(0)) {
    throw new LiveWorkspaceMappingError("Workspace snapshot has invalid policy data.");
  }
  if (!Array.isArray(snapshot.signers) || !Array.isArray(snapshot.targets)) {
    throw new LiveWorkspaceMappingError("Workspace snapshot is incomplete.");
  }
  for (const signer of snapshot.signers) {
    if (!signer.address || typeof signer.eligible !== "boolean" || typeof signer.registered !== "boolean" ||
        typeof signer.possessionProven !== "boolean" || !Number.isSafeInteger(signer.algorithmId) ||
        (signer.keyFingerprint !== null && !/^0x[\da-f]{64}$/i.test(signer.keyFingerprint))) {
      throw new LiveWorkspaceMappingError("Workspace snapshot contains malformed signer evidence.");
    }
  }
  for (const target of snapshot.targets) {
    if (!target.address || target.registered !== true || target.guard !== snapshot.guard.address ||
        !/^0x[\da-f]{64}$/i.test(target.runtimeCodeHash) ||
        !["caller-pinned-runtime-match", "unverified"].includes(target.compatibilityAssurance) ||
        target.proxySafety !== "unverified") {
      throw new LiveWorkspaceMappingError("Workspace snapshot contains incomplete target authority evidence.");
    }
  }
}

/** hrefForTarget is caller-owned navigation only; this adapter does not create routes. */
export function toLiveWorkspacePresentation(
  snapshot: DianaWorkspaceSnapshot,
  hrefForTarget: (address: string) => string,
): LiveWorkspacePresentation {
  assertSnapshot(snapshot);
  if (typeof hrefForTarget !== "function") throw new LiveWorkspaceMappingError("A target navigation mapper is required.");

  return {
    chainId: snapshot.chainId,
    block: {
      number: snapshot.block.number.toString(),
      hash: snapshot.block.hash,
      timestamp: snapshot.block.timestamp.toString(),
    },
    workspace: {
      name: snapshot.guard.workspaceName,
      address: snapshot.guard.address,
      executor: snapshot.guard.executor,
      runtimeCodeHash: snapshot.guard.runtimeCodeHash,
    },
    policy: {
      epoch: snapshot.policy.epoch.toString(),
      pause: snapshot.policy.pause,
      unpause: snapshot.policy.unpause,
      registry: snapshot.policy.registry,
      governance: snapshot.policy.governance,
    },
    signers: snapshot.signers.map((signer) => ({
      id: signer.address,
      label: shortAddress(signer.address),
      eligibility: signer.eligible ? status("Eligible", "green") : status("Not eligible", "amber"),
      keyReference: signer.keyFingerprint,
      keyStatus: signer.registered && signer.possessionProven && signer.keyFingerprint
        ? status("Registered · proof verified", "green")
        : status("Key status unverified", "muted"),
      eligibleOperations: null,
      acceptedApprovals: null,
    })),
    targets: snapshot.targets.map((target) => ({
      id: target.address,
      href: hrefForTarget(target.address),
      name: `${target.kind === "pause" ? "Pause" : "Registry"} target ${shortAddress(target.address)}`,
      authority: status("Registered · guard linked", "green"),
      state: target.kind === "pause" && typeof target.paused === "boolean"
        ? status(target.paused ? "Paused" : "Active", target.paused ? "amber" : "green")
        : status("State not verified", "muted"),
      operationCount: null,
      kind: target.kind,
      runtimeCodeHash: target.runtimeCodeHash,
      compatibilityAssurance: target.compatibilityAssurance,
      proxySafety: target.proxySafety,
      registryReadbackAvailable: target.registryReadbackAvailable,
    })),
  };
}

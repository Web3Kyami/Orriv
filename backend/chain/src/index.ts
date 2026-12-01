import {
  createPublicClient,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  keccak256,
  parseAbi,
  parseAbiParameters,
  type Address,
  type Hex,
} from "viem";
import { defineChain } from "viem";

export const DIANA_CHAIN_ID = 9800;
export const DIANA_RPC_URL = "https://evm-testnet.qore.host";
export const ML_DSA_87 = 1;
export const ML_DSA_87_PUBLIC_KEY_BYTES = 2592;
export const MAX_SIGNERS = 16;
export const MAX_TARGETS_PER_KIND = 8;
export const MAX_REGISTRATION_LOG_SCAN_BLOCKS = 20_000n;
const REGISTRATION_LOG_CHUNK_BLOCKS = 1_000n;
const KEY_STATUS_PRECOMPILE = "0x0000000000000000000000000000000000000a02" as Address;
const ZERO32 = `0x${"0".repeat(64)}` as Hex;
const MAX_PARALLEL_WORKSPACE_ITEMS = 4;
const MAX_CONCURRENT_GATEWAY_READS = 4;

async function mapConcurrent<T, R>(items: readonly T[], limit: number, mapper: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

const guardAbi = parseAbi([
  "function workspaceId() view returns (address)",
  "function workspaceName() view returns (string)",
  "function authorizedExecutor() view returns (address)",
  "function policyEpoch() view returns (uint64)",
  "function pauseThreshold() view returns (uint8)",
  "function unpauseThreshold() view returns (uint8)",
  "function registryThreshold() view returns (uint8)",
  "function governanceThreshold() view returns (uint8)",
  "function signerCount() view returns (uint256)",
  "function signerAt(uint256) view returns (address)",
  "function isSigner(address) view returns (bool)",
  "function signerEligibility(address) view returns (bool member, bool currentEligible, bytes32 currentFingerprint)",
  "function pauseTargetCount() view returns (uint256)",
  "function pauseTargetAt(uint256) view returns (address)",
  "function registryTargetCount() view returns (uint256)",
  "function registryTargetAt(uint256) view returns (address)",
  "function isPauseTarget(address) view returns (bool)",
  "function isRegistryTarget(address) view returns (bool)",
  "function proposalStatus(bytes32) view returns (uint8)",
  "function proposal(bytes32) view returns ((address proposer,uint256 nonce,uint64 expiry,uint64 epoch,uint8 approvals,uint8 required,uint8 status,(uint8 kind,address target,address account,bool flag,uint8 thresholdKind,uint8 threshold,address signer,address replacement,bytes32 cancelProposal,bytes32 expectedFingerprint,bytes32 expectedTargetCodeHash) action))",
  "function approvalFingerprint(bytes32,address) view returns (bytes32)",
]);

const targetAbi = parseAbi([
  "function guard() view returns (address)",
  "function paused() view returns (bool)",
  "function isEntryEnabled(address) view returns (bool)",
]);

const registryAbi = parseAbi([
  "function pqcKeyStatus(address) view returns (bool registered,uint8 algorithmId,bytes pubkey,bool possessionProven)",
]);
const registrationEventAbi = parseAbi(["event TargetRegistered(address indexed target,uint8 targetKind,bytes32 codeHash)"]);

const actionParameters = parseAbiParameters(
  "uint8 kind,address target,address account,bool flag,uint8 thresholdKind,uint8 threshold,address signer,address replacement,bytes32 cancelProposal,bytes32 expectedFingerprint,bytes32 expectedTargetCodeHash",
);
const proposalIdParameters = parseAbiParameters(
  "uint256 chainId,address guard,uint64 epoch,uint256 nonce,uint64 expiry,address proposer,bytes32 actionHash",
);

export type GuardReadName =
  | "workspaceId" | "authorizedExecutor" | "policyEpoch"
  | "pauseThreshold" | "unpauseThreshold" | "registryThreshold" | "governanceThreshold"
  | "signerCount" | "signerAt" | "isSigner" | "signerEligibility"
  | "pauseTargetCount" | "pauseTargetAt" | "registryTargetCount" | "registryTargetAt"
  | "isPauseTarget" | "isRegistryTarget" | "proposalStatus" | "proposal" | "approvalFingerprint";
export type TargetReadName = "guard" | "paused" | "isEntryEnabled";

export interface ChainReader {
  getChainId(): Promise<number>;
  getBlockNumber(): Promise<bigint>;
  getBlock(blockNumber: bigint): Promise<{ number: bigint; hash: Hex; timestamp: bigint }>;
  getBytecode(address: Address, block: BlockSnapshot): Promise<Hex | undefined>;
  readWorkspaceNameRaw(address: Address, block: BlockSnapshot): Promise<Hex>;
  readGuard(address: Address, name: GuardReadName, args: readonly unknown[], block: BlockSnapshot): Promise<unknown>;
  readTarget(address: Address, name: TargetReadName, args: readonly unknown[], block: BlockSnapshot): Promise<unknown>;
  readKeyStatus(address: Address, block: BlockSnapshot): Promise<unknown>;
  readTargetRegistrationCodeHash(address: Address, kind: "pause" | "registry", block: BlockSnapshot): Promise<unknown>;
}

export class ChainReadError extends Error {
  readonly code: "WRONG_NETWORK" | "INVALID_INPUT" | "NOT_FOUND" | "MALFORMED_CHAIN_DATA" | "CHAIN_UNAVAILABLE";
  constructor(code: ChainReadError["code"], message: string) {
    super(message);
    this.name = "ChainReadError";
    this.code = code;
  }
}

export interface BlockSnapshot {
  number: bigint;
  hash: Hex;
  timestamp: bigint;
}

export interface SignerSnapshot {
  address: Address;
  eligible: boolean;
  registered: boolean;
  possessionProven: boolean;
  algorithmId: number;
  keyFingerprint: Hex | null;
}

export interface TargetSnapshot {
  kind: "pause" | "registry";
  address: Address;
  registered: true;
  guard: Address;
  runtimeCodeHash: Hex;
  compatibilityAssurance: "caller-pinned-runtime-match" | "unverified";
  proxySafety: "unverified";
  paused?: boolean;
  registryReadbackAvailable: boolean;
}

export interface WorkspaceSnapshot {
  chainId: typeof DIANA_CHAIN_ID;
  block: BlockSnapshot;
  guard: { address: Address; workspaceId: Address; workspaceName: string; executor: Address; runtimeCodeHash: Hex };
  policy: { epoch: bigint; pause: number; unpause: number; registry: number; governance: number };
  signers: SignerSnapshot[];
  targets: TargetSnapshot[];
}

export interface ActionSnapshot {
  kind: number;
  kindName: string;
  target: Address;
  account: Address;
  flag: boolean;
  thresholdKind: number;
  threshold: number;
  signer: Address;
  replacement: Address;
  cancelProposal: Hex;
  expectedFingerprint: Hex;
  expectedTargetCodeHash: Hex;
}

export interface ProposalSnapshot {
  chainId: typeof DIANA_CHAIN_ID;
  block: BlockSnapshot;
  proposalId: Hex;
  proposer: Address;
  nonce: bigint;
  expiry: bigint;
  policyEpoch: bigint;
  rawApprovalCount: number;
  requiredApprovals: number;
  validApprovalCount: number;
  status: "pending" | "executed" | "cancelled";
  expiredAtSnapshot: boolean;
  staleAtSnapshot: boolean;
  quorumMet: boolean;
  action: ActionSnapshot;
}

function fail(code: ChainReadError["code"], message: string): never {
  throw new ChainReadError(code, message);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("MALFORMED_CHAIN_DATA", `malformed ${label}`);
  }
  return value as Record<string, unknown>;
}

function asTuple(value: unknown, length: number, label: string): unknown[] {
  if (!Array.isArray(value) || value.length !== length) fail("MALFORMED_CHAIN_DATA", `malformed ${label}`);
  return value;
}

function asBigInt(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  fail("MALFORMED_CHAIN_DATA", `malformed ${label}`);
}

function asSmallInt(value: unknown, label: string, max = 255): number {
  const n = asBigInt(value, label);
  if (n > BigInt(max)) fail("MALFORMED_CHAIN_DATA", `malformed ${label}`);
  return Number(n);
}

function asBool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") fail("MALFORMED_CHAIN_DATA", `malformed ${label}`);
  return value;
}

function asAddress(value: unknown, label: string): Address {
  if (typeof value !== "string" || !isAddress(value)) fail("MALFORMED_CHAIN_DATA", `malformed ${label}`);
  return getAddress(value);
}

function asHex32(value: unknown, label: string): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    fail("MALFORMED_CHAIN_DATA", `malformed ${label}`);
  }
  return value as Hex;
}

function isValidWorkspaceName(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }

  const bytes = new TextEncoder().encode(value);
  if (bytes.length < 1 || bytes.length > 1024) return false;
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)
      || codePoint === 0x061c || codePoint === 0x200e || codePoint === 0x200f
      || (codePoint >= 0x202a && codePoint <= 0x202e)
      || codePoint === 0x2028 || codePoint === 0x2029
      || (codePoint >= 0x2066 && codePoint <= 0x2069)) return false;
  }
  return true;
}

function malformedWorkspaceName(): never {
  fail("MALFORMED_CHAIN_DATA", "malformed workspace name ABI or UTF-8 data");
}

function decodeWorkspaceNameReturn(data: unknown): string {
  if (typeof data !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(data)) return malformedWorkspaceName();
  const hex = data.slice(2);
  if (hex.length > 2 * (64 + 1024 + 31)) return malformedWorkspaceName();

  const word = (byteOffset: number): bigint => {
    const value = hex.slice(byteOffset * 2, byteOffset * 2 + 64);
    if (value.length !== 64) return malformedWorkspaceName();
    return BigInt("0x" + value);
  };
  if (word(0) !== 32n) return malformedWorkspaceName();
  const lengthBigInt = word(32);
  if (lengthBigInt < 1n || lengthBigInt > 1024n) return malformedWorkspaceName();
  const length = Number(lengthBigInt);
  const paddedLength = Math.ceil(length / 32) * 32;
  const expectedByteLength = 64 + paddedLength;
  if (hex.length !== expectedByteLength * 2) return malformedWorkspaceName();

  const bodyHex = hex.slice(128, 128 + length * 2);
  const paddingHex = hex.slice(128 + length * 2);
  if (/[^0]/.test(paddingHex)) return malformedWorkspaceName();
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = Number.parseInt(bodyHex.slice(i * 2, i * 2 + 2), 16);
  let value: string;
  try {
    value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return malformedWorkspaceName();
  }
  const roundTrip = new TextEncoder().encode(value);
  if (roundTrip.length !== bytes.length || roundTrip.some((byte, i) => byte !== bytes[i]) || !isValidWorkspaceName(value)) {
    return malformedWorkspaceName();
  }
  return value;
}

function addressInput(value: string): Address {
  if (!isAddress(value)) fail("INVALID_INPUT", "address must be a 20-byte EVM address");
  return getAddress(value);
}

function proposalInput(value: string): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) fail("INVALID_INPUT", "proposal id must be bytes32");
  return value as Hex;
}

function statusName(status: number): ProposalSnapshot["status"] {
  if (status === 1) return "pending";
  if (status === 2) return "executed";
  if (status === 3) return "cancelled";
  fail("MALFORMED_CHAIN_DATA", "proposal has an invalid terminal status");
}

export function forwardRegistrationLogRanges(
  fromBlock: bigint,
  toBlock: bigint,
  maxBlocks: bigint = MAX_REGISTRATION_LOG_SCAN_BLOCKS,
): Array<{ fromBlock: bigint; toBlock: bigint }> {
  if (fromBlock < 0n || toBlock < fromBlock || maxBlocks <= 0n) {
    fail("INVALID_INPUT", "invalid target registration scan range");
  }
  const boundedToBlock = toBlock - fromBlock + 1n > maxBlocks ? fromBlock + maxBlocks - 1n : toBlock;
  const ranges: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
  let next = fromBlock;
  while (next <= boundedToBlock) {
    const end = next + REGISTRATION_LOG_CHUNK_BLOCKS - 1n < boundedToBlock
      ? next + REGISTRATION_LOG_CHUNK_BLOCKS - 1n
      : boundedToBlock;
    ranges.push({ fromBlock: next, toBlock: end });
    next = end + 1n;
  }
  return ranges;
}

export interface TargetRegistrationLog {
  targetKind: number;
  codeHash: Hex;
}

export async function findTargetRegistrationHash(
  kind: "pause" | "registry",
  deploymentBlock: bigint,
  snapshotBlock: bigint,
  readLogs: (range: { fromBlock: bigint; toBlock: bigint }) => Promise<TargetRegistrationLog[]>,
  maxBlocks: bigint = MAX_REGISTRATION_LOG_SCAN_BLOCKS,
): Promise<Hex> {
  const wantedKind = kind === "pause" ? 3 : 4;
  for (const range of forwardRegistrationLogRanges(deploymentBlock, snapshotBlock, maxBlocks)) {
    const logs = await readLogs(range);
    for (const log of logs) {
      if (log.targetKind !== wantedKind) continue;
      // OrrivGuard never removes or re-registers a target of the same kind.
      // The first chronologically ordered matching event is therefore the stored pin.
      return asHex32(log.codeHash, "target registration code hash");
    }
  }
  const scannedThrough = deploymentBlock + maxBlocks - 1n < snapshotBlock
    ? deploymentBlock + maxBlocks - 1n
    : snapshotBlock;
  if (scannedThrough < snapshotBlock) {
    fail("CHAIN_UNAVAILABLE", "target registration was not found within the bounded scan; history is incomplete");
  }
  fail("MALFORMED_CHAIN_DATA", "registered target has no corresponding guard registration event");
}

const kindNames = ["pause", "unpause", "setEntry", "registerPauseTarget", "registerRegistryTarget", "setThreshold", "addSigner", "removeSigner", "replaceSigner", "cancel"] as const;

function decodeAction(value: unknown): ActionSnapshot {
  const a = asRecord(value, "proposal action");
  const kind = asSmallInt(a.kind, "action kind", 9);
  return {
    kind,
    kindName: kindNames[kind],
    target: asAddress(a.target, "action target"),
    account: asAddress(a.account, "action account"),
    flag: asBool(a.flag, "action flag"),
    thresholdKind: asSmallInt(a.thresholdKind, "threshold kind", 3),
    threshold: asSmallInt(a.threshold, "threshold"),
    signer: asAddress(a.signer, "action signer"),
    replacement: asAddress(a.replacement, "action replacement"),
    cancelProposal: asHex32(a.cancelProposal, "cancel proposal id"),
    expectedFingerprint: asHex32(a.expectedFingerprint, "expected key fingerprint"),
    expectedTargetCodeHash: asHex32(a.expectedTargetCodeHash, "expected target code hash"),
  };
}

function proposalActionHash(action: ActionSnapshot): Hex {
  return keccak256(encodeAbiParameters(actionParameters, [
    action.kind, action.target, action.account, action.flag, action.thresholdKind, action.threshold,
    action.signer, action.replacement, action.cancelProposal, action.expectedFingerprint, action.expectedTargetCodeHash,
  ]));
}

function recomputeProposalId(guard: Address, p: Omit<ProposalSnapshot, "chainId" | "block" | "proposalId" | "rawApprovalCount" | "validApprovalCount" | "expiredAtSnapshot" | "staleAtSnapshot" | "quorumMet" | "status"> & { action: ActionSnapshot }): Hex {
  const encoded = encodeAbiParameters(proposalIdParameters, [
    BigInt(DIANA_CHAIN_ID), guard, p.policyEpoch, p.nonce, p.expiry, p.proposer, proposalActionHash(p.action),
  ]);
  return keccak256(encoded);
}

export function createDianaGateway(
  reader: ChainReader,
  guardText: string,
  expectedGuardRuntimeCodeHash: string,
  callerPinnedImmutableTargetRuntimeHashes: Readonly<Record<string, string>> = {},
) {
  const guard = addressInput(guardText);
  const expectedGuardHash = asHex32(expectedGuardRuntimeCodeHash, "trusted guard runtime hash");
  let activeReads = 0;
  const readQueue: Array<() => void> = [];
  const limitRead = <T>(read: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    const execute = async (): Promise<void> => {
      activeReads++;
      try {
        resolve(await read());
      } catch (error) {
        reject(error);
      } finally {
        activeReads--;
        readQueue.shift()?.();
      }
    };
    if (activeReads < MAX_CONCURRENT_GATEWAY_READS) void execute();
    else readQueue.push(() => { void execute(); });
  });
  // This gateway-wide semaphore covers nested Promise.all calls and concurrent callers.
  const boundedReader: ChainReader = {
    getChainId: () => limitRead(() => reader.getChainId()),
    getBlockNumber: () => limitRead(() => reader.getBlockNumber()),
    getBlock: number => limitRead(() => reader.getBlock(number)),
    getBytecode: (address, block) => limitRead(() => reader.getBytecode(address, block)),
    readWorkspaceNameRaw: (address, block) => limitRead(() => reader.readWorkspaceNameRaw(address, block)),
    readGuard: (address, name, args, block) => limitRead(() => reader.readGuard(address, name, args, block)),
    readTarget: (address, name, args, block) => limitRead(() => reader.readTarget(address, name, args, block)),
    readKeyStatus: (address, block) => limitRead(() => reader.readKeyStatus(address, block)),
    readTargetRegistrationCodeHash: (address, kind, block) => limitRead(() => reader.readTargetRegistrationCodeHash(address, kind, block)),
  };

  async function blockSnapshot(): Promise<BlockSnapshot> {
    try {
      const chainId = await boundedReader.getChainId();
      if (chainId !== DIANA_CHAIN_ID) fail("WRONG_NETWORK", `expected Diana EVM chain ${DIANA_CHAIN_ID}`);
      const number = await boundedReader.getBlockNumber();
      const block = await boundedReader.getBlock(number);
      if (block.number !== number || !/^0x[0-9a-fA-F]{64}$/.test(block.hash) || block.timestamp < 0n) {
        fail("MALFORMED_CHAIN_DATA", "malformed Diana block snapshot");
      }
      return block;
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", "Diana chain read failed; no snapshot is available");
    }
  }

  async function assertCanonical(block: BlockSnapshot): Promise<void> {
    try {
      const current = await boundedReader.getBlock(block.number);
      if (current.hash.toLowerCase() !== block.hash.toLowerCase()) {
        fail("CHAIN_UNAVAILABLE", "snapshot block was reorganized during the read; retry the snapshot");
      }
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", "snapshot canonicality could not be confirmed");
    }
  }

  async function readGuard<T>(name: GuardReadName, args: readonly unknown[], block: BlockSnapshot): Promise<T> {
    try {
      return await boundedReader.readGuard(guard, name, args, block) as T;
    } catch {
      fail("CHAIN_UNAVAILABLE", `Diana guard read failed: ${name}`);
    }
  }

  async function readWorkspaceName(block: BlockSnapshot): Promise<string> {
    try {
      return decodeWorkspaceNameReturn(await boundedReader.readWorkspaceNameRaw(guard, block));
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", "Diana workspace name read failed");
    }
  }

  async function readCode(address: Address, block: BlockSnapshot): Promise<{ code: Hex; hash: Hex }> {
    try {
      const code = await boundedReader.getBytecode(address, block);
      if (!code || code === "0x") fail("MALFORMED_CHAIN_DATA", `no runtime code at ${address}`);
      return { code, hash: keccak256(code) };
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", `Diana runtime code read failed at ${address}`);
    }
  }

  async function assertGuardRuntime(block: BlockSnapshot): Promise<Hex> {
    const { hash } = await readCode(guard, block);
    if (hash.toLowerCase() !== expectedGuardHash.toLowerCase()) {
      fail("MALFORMED_CHAIN_DATA", "deployed guard runtime differs from the trusted runtime pin");
    }
    return hash;
  }

  async function readSigner(address: Address, block: BlockSnapshot): Promise<SignerSnapshot> {
    let status: unknown;
    try {
      const [memberRaw, eligibilityRaw, statusRaw] = await Promise.all([
        readGuard("isSigner", [address], block),
        readGuard("signerEligibility", [address], block),
        boundedReader.readKeyStatus(address, block),
      ]);
      status = statusRaw;
      const member = asBool(memberRaw, "signer membership");
      const eligibility = asTuple(eligibilityRaw, 3, "signer eligibility");
      const eligibilityMember = asBool(eligibility[0], "signer eligibility membership");
      const eligibleFromGuard = asBool(eligibility[1], "signer eligibility");
      const guardFingerprint = asHex32(eligibility[2], "guard signer fingerprint");
      if (!member || !eligibilityMember) fail("MALFORMED_CHAIN_DATA", "signer list and guard membership disagree");
      const [registeredRaw, algorithmRaw, keyRaw, possessionRaw] = asTuple(status, 4, "key status");
      const registered = asBool(registeredRaw, "key registration");
      const algorithmId = asSmallInt(algorithmRaw, "key algorithm");
      const possessionProven = asBool(possessionRaw, "key possession status");
      if (typeof keyRaw !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(keyRaw)) {
        fail("MALFORMED_CHAIN_DATA", "malformed key status public key");
      }
      const eligible = registered && algorithmId === ML_DSA_87 && possessionProven && keyRaw.length === 2 + ML_DSA_87_PUBLIC_KEY_BYTES * 2;
      const fingerprint = eligible ? keccak256(keyRaw as Hex) : null;
      if (eligible !== eligibleFromGuard || (eligible && fingerprint !== guardFingerprint) || (!eligible && guardFingerprint !== ZERO32)) {
        fail("MALFORMED_CHAIN_DATA", "registry and guard signer eligibility disagree");
      }
      return { address, eligible, registered, possessionProven, algorithmId, keyFingerprint: fingerprint };
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", `Diana signer evidence read failed for ${address}`);
    }
  }

  async function inspectTarget(kind: "pause" | "registry", address: Address, block: BlockSnapshot): Promise<TargetSnapshot> {
    const registeredName = kind === "pause" ? "isPauseTarget" : "isRegistryTarget";
    const registered = asBool(await readGuard(registeredName, [address], block), "target registration");
    if (!registered) fail("MALFORMED_CHAIN_DATA", `listed ${kind} target is not registered`);
    const [codeEvidence, targetGuard, targetState, rawEventHash] = await Promise.all([
      readCode(address, block),
      boundedReader.readTarget(address, "guard", [], block).catch(() => fail("CHAIN_UNAVAILABLE", `target guard read failed at ${address}`)),
      kind === "pause"
        ? boundedReader.readTarget(address, "paused", [], block).catch(() => fail("CHAIN_UNAVAILABLE", `pause state read failed at ${address}`))
        : Promise.resolve(undefined),
      readRegistrationPin(address, kind, block),
    ]);
    const hash = codeEvidence.hash;
    const wiredGuard = asAddress(targetGuard, "target guard");
    if (wiredGuard !== guard) fail("MALFORMED_CHAIN_DATA", `target guard wiring differs at ${address}`);
    const eventHash = asHex32(rawEventHash, "target registration code hash");
    if (eventHash.toLowerCase() !== hash.toLowerCase()) fail("MALFORMED_CHAIN_DATA", `registered ${kind} target runtime changed at ${address}`);
    const trustedHash = callerPinnedImmutableTargetRuntimeHashes[address.toLowerCase()];
    const compatibilityAssurance = typeof trustedHash === "string" && trustedHash.toLowerCase() === hash.toLowerCase()
      ? "caller-pinned-runtime-match" : "unverified";
    return {
      kind, address, registered: true, guard: wiredGuard, runtimeCodeHash: hash,
      compatibilityAssurance, proxySafety: "unverified",
      ...(kind === "pause" ? { paused: asBool(targetState, "pause state") } : {}),
      registryReadbackAvailable: false,
    };
  }

  async function readRegistrationPin(address: Address, kind: "pause" | "registry", block: BlockSnapshot): Promise<unknown> {
    try {
      return await boundedReader.readTargetRegistrationCodeHash(address, kind, block);
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", `target registration evidence read failed at ${address}`);
    }
  }

  async function getWorkspace(): Promise<WorkspaceSnapshot> {
    const block = await blockSnapshot();
    try {
      const [guardHash, workspaceIdRaw, workspaceName, executorRaw, epochRaw, pauseRaw, unpauseRaw, registryRaw, governanceRaw, signerCountRaw] = await Promise.all([
        assertGuardRuntime(block),
        readGuard("workspaceId", [], block),
        readWorkspaceName(block),
        readGuard("authorizedExecutor", [], block),
        readGuard("policyEpoch", [], block),
        readGuard("pauseThreshold", [], block),
        readGuard("unpauseThreshold", [], block),
        readGuard("registryThreshold", [], block),
        readGuard("governanceThreshold", [], block),
        readGuard("signerCount", [], block),
      ]);
      const workspaceId = asAddress(workspaceIdRaw, "workspace id");
      if (workspaceId !== guard) fail("MALFORMED_CHAIN_DATA", "workspace identity differs from the guard address");
      const executor = asAddress(executorRaw, "authorized executor");
      const epoch = asBigInt(epochRaw, "policy epoch");
      const pause = asSmallInt(pauseRaw, "pause threshold");
      const unpause = asSmallInt(unpauseRaw, "unpause threshold");
      const registry = asSmallInt(registryRaw, "registry threshold");
      const governance = asSmallInt(governanceRaw, "governance threshold");
      const signerCount = asBigInt(signerCountRaw, "signer count");
      if (signerCount < 2n || signerCount > BigInt(MAX_SIGNERS)) fail("MALFORMED_CHAIN_DATA", "invalid signer count");
      if ([pause, unpause, registry, governance].some((threshold) => threshold === 0 || BigInt(threshold) > signerCount) || governance < Math.max(pause, unpause, registry)) {
        fail("MALFORMED_CHAIN_DATA", "guard policy thresholds are invalid or unreachable");
      }
      const signerIndexes = Array.from({ length: Number(signerCount) }, (_, index) => BigInt(index));
      const signerAddresses = await mapConcurrent(signerIndexes, MAX_PARALLEL_WORKSPACE_ITEMS, async index =>
        asAddress(await readGuard("signerAt", [index], block), "signer address"));
      const seenSigners = new Set<Address>();
      for (const signer of signerAddresses) {
        if (seenSigners.has(signer)) fail("MALFORMED_CHAIN_DATA", "duplicate signer address in guard list");
        seenSigners.add(signer);
      }
      const signers = await mapConcurrent(signerAddresses, MAX_PARALLEL_WORKSPACE_ITEMS, signer => readSigner(signer, block));
      const [pauseCountRaw, registryCountRaw] = await Promise.all([
        readGuard("pauseTargetCount", [], block),
        readGuard("registryTargetCount", [], block),
      ]);
      const pauseCount = asBigInt(pauseCountRaw, "pause target count");
      const registryCount = asBigInt(registryCountRaw, "registry target count");
      if (pauseCount > BigInt(MAX_TARGETS_PER_KIND) || registryCount > BigInt(MAX_TARGETS_PER_KIND)) {
        fail("MALFORMED_CHAIN_DATA", "invalid target count");
      }
      const targetEntries = [
        ...Array.from({ length: Number(pauseCount) }, (_, index) => ({ kind: "pause" as const, index: BigInt(index) })),
        ...Array.from({ length: Number(registryCount) }, (_, index) => ({ kind: "registry" as const, index: BigInt(index) })),
      ];
      const targets = await mapConcurrent(targetEntries, MAX_PARALLEL_WORKSPACE_ITEMS, async ({ kind, index }) => {
        const readName = kind === "pause" ? "pauseTargetAt" : "registryTargetAt";
        const target = asAddress(await readGuard(readName, [index], block), `${kind} target address`);
        return inspectTarget(kind, target, block);
      });
      await assertCanonical(block);
      return {
        chainId: DIANA_CHAIN_ID,
        block,
        guard: { address: guard, workspaceId, workspaceName, executor, runtimeCodeHash: guardHash },
        policy: { epoch, pause, unpause, registry, governance },
        signers,
        targets,
      };
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", "Diana workspace read failed; no partial workspace is available");
    }
  }

  async function getProposal(idText: string): Promise<ProposalSnapshot> {
    const id = proposalInput(idText);
    const block = await blockSnapshot();
    try {
      await assertGuardRuntime(block);
      const record = asRecord(await readGuard("proposal", [id], block), "proposal");
      const action = decodeAction(record.action);
      const proposer = asAddress(record.proposer, "proposal proposer");
      const nonce = asBigInt(record.nonce, "proposal nonce");
      const expiry = asBigInt(record.expiry, "proposal expiry");
      const policyEpoch = asBigInt(record.epoch, "proposal policy epoch");
      const rawApprovalCount = asSmallInt(record.approvals, "raw approval count", MAX_SIGNERS);
      const requiredApprovals = asSmallInt(record.required, "required approval count", MAX_SIGNERS);
      const status = statusName(asSmallInt(record.status, "proposal status", 3));
      if (requiredApprovals < 1) fail("MALFORMED_CHAIN_DATA", "proposal quorum is invalid");
      const getterStatus = asSmallInt(await readGuard("proposalStatus", [id], block), "proposal status getter", 3);
      if (getterStatus !== asSmallInt(record.status, "proposal status", 3)) fail("MALFORMED_CHAIN_DATA", "proposal status reads disagree");
      const candidate = { proposer, nonce, expiry, policyEpoch, requiredApprovals, status, action };
      if (recomputeProposalId(guard, candidate) !== id.toLowerCase()) fail("MALFORMED_CHAIN_DATA", "proposal id does not match its immutable fields");
      const currentEpoch = asBigInt(await readGuard("policyEpoch", [], block), "policy epoch");
      const signerCount = asBigInt(await readGuard("signerCount", [], block), "signer count");
      if (signerCount < 2n || signerCount > BigInt(MAX_SIGNERS)) fail("MALFORMED_CHAIN_DATA", "invalid signer count");
      const currentSigners: SignerSnapshot[] = [];
      const seen = new Set<Address>();
      for (let i = 0n; i < signerCount; i++) {
        const signer = asAddress(await readGuard("signerAt", [i], block), "signer address");
        if (seen.has(signer)) fail("MALFORMED_CHAIN_DATA", "duplicate signer address in guard list");
        seen.add(signer);
        currentSigners.push(await readSigner(signer, block));
      }
      const approvedFingerprints = new Set<string>();
      let validApprovalCount = 0;
      for (const signer of currentSigners) {
        const recorded = asHex32(await readGuard("approvalFingerprint", [id, signer.address], block), "approval fingerprint");
        if (recorded === ZERO32 || !signer.eligible || signer.keyFingerprint === null || signer.keyFingerprint.toLowerCase() !== recorded.toLowerCase()) continue;
        const fingerprintKey = signer.keyFingerprint.toLowerCase();
        if (approvedFingerprints.has(fingerprintKey)) continue;
        approvedFingerprints.add(fingerprintKey);
        validApprovalCount++;
      }
      const expiredAtSnapshot = block.timestamp > expiry;
      const staleAtSnapshot = policyEpoch !== currentEpoch;
      await assertCanonical(block);
      return {
        chainId: DIANA_CHAIN_ID, block, proposalId: id, proposer, nonce, expiry, policyEpoch,
        rawApprovalCount, requiredApprovals, validApprovalCount, status, expiredAtSnapshot, staleAtSnapshot,
        quorumMet: status === "pending" && !expiredAtSnapshot && !staleAtSnapshot && validApprovalCount >= requiredApprovals,
        action,
      };
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", "Diana proposal read failed; no partial proposal is available");
    }
  }

  async function readRegistryEntry(targetText: string, accountText: string): Promise<{ block: BlockSnapshot; target: TargetSnapshot; account: Address; enabled: boolean }> {
    const target = addressInput(targetText);
    const account = addressInput(accountText);
    const block = await blockSnapshot();
    await assertGuardRuntime(block);
    const evidence = await inspectTarget("registry", target, block);
    try {
      const enabled = asBool(await boundedReader.readTarget(target, "isEntryEnabled", [account], block), "registry entry state");
      await assertCanonical(block);
      return { block, target: { ...evidence, registryReadbackAvailable: true }, account, enabled };
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", `registry entry read failed at ${target}`);
    }
  }

  return { getWorkspace, getProposal, readRegistryEntry };
}

const dianaChain = defineChain({
  id: DIANA_CHAIN_ID,
  name: "QoreChain Diana",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: [DIANA_RPC_URL] } },
});

export function createDianaHttpReader(
  guardText: string,
  guardDeploymentBlock: bigint,
  rpcUrl: string = DIANA_RPC_URL,
  maxRegistrationScanBlocks: bigint = MAX_REGISTRATION_LOG_SCAN_BLOCKS,
): ChainReader {
  const guardAddressForReader = addressInput(guardText);
  let client;
  try {
    if (!/^https?:\/\//i.test(rpcUrl) || /[\\\s]/.test(rpcUrl)) fail("INVALID_INPUT", "RPC URL must use an unambiguous HTTP(S) URL");
    const parsed = new URL(rpcUrl);
    if (parsed.username || parsed.password) fail("INVALID_INPUT", "RPC URL must not contain credentials");
    const localHttp = parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    if (parsed.protocol !== "https:" && !localHttp) {
      fail("INVALID_INPUT", "RPC URL must use HTTPS except for exact localhost or 127.0.0.1 HTTP endpoints");
    }
    client = createPublicClient({ chain: dianaChain, transport: http(rpcUrl, { timeout: 12_000 }) });
  } catch (error) {
    if (error instanceof ChainReadError) throw error;
    fail("INVALID_INPUT", "RPC URL is invalid");
  }
  return {
    getChainId: () => client.getChainId(),
    getBlockNumber: () => client.getBlockNumber(),
    getBlock: async (blockNumber) => {
      const block = await client.getBlock({ blockNumber });
      if (!block.hash) fail("MALFORMED_CHAIN_DATA", "Diana returned a block without a hash");
      return { number: block.number, hash: block.hash, timestamp: block.timestamp };
    },
    getBytecode: (address, block) => client.getBytecode({ address, blockHash: block.hash, requireCanonical: true }),
    readWorkspaceNameRaw: async (address, block) => {
      const data = encodeFunctionData({ abi: guardAbi, functionName: "workspaceName" });
      const result = await client.call({ to: address, data, blockHash: block.hash, requireCanonical: true } as never);
      if (!result.data) fail("MALFORMED_CHAIN_DATA", "workspace name getter returned no ABI data");
      return result.data;
    },
    readGuard: (address, name, args, block) => client.readContract({ address, abi: guardAbi, functionName: name, args, blockHash: block.hash, requireCanonical: true } as never),
    readTarget: (address, name, args, block) => client.readContract({ address, abi: targetAbi, functionName: name, args, blockHash: block.hash, requireCanonical: true } as never),
    readKeyStatus: async (address, block) => {
      const data = encodeFunctionData({ abi: registryAbi, functionName: "pqcKeyStatus", args: [address] });
      const result = await client.call({ to: KEY_STATUS_PRECOMPILE, data, blockHash: block.hash, requireCanonical: true });
      if (!result.data) fail("MALFORMED_CHAIN_DATA", "Diana key registry returned no data");
      return decodeFunctionResult({ abi: registryAbi, functionName: "pqcKeyStatus", data: result.data });
    },
    readTargetRegistrationCodeHash: async (target, kind, block) => {
      if (block.number < guardDeploymentBlock) fail("MALFORMED_CHAIN_DATA", "snapshot predates the configured guard deployment block");
      return findTargetRegistrationHash(kind, guardDeploymentBlock, block.number, async (range) => {
        const logs = await client.getLogs({
          address: guardAddressForReader,
          event: registrationEventAbi[0],
          args: { target },
          ...range,
        });
        return logs.map((log) => {
          if (typeof log.args.targetKind !== "number" || typeof log.args.codeHash !== "string") {
            fail("MALFORMED_CHAIN_DATA", "malformed target registration log");
          }
          return { targetKind: log.args.targetKind, codeHash: log.args.codeHash as Hex };
        });
      }, maxRegistrationScanBlocks);
    },
  };
}

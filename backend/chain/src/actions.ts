import {
  encodeFunctionData,
  getAddress,
  isAddress,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
// @ts-ignore Node's strip-types runner requires explicit TypeScript extensions.
import { DIANA_CHAIN_ID, MAX_SIGNERS } from "./index.ts";

export const MAX_EXPIRY_SECONDS = 30n * 24n * 60n * 60n;
export const ML_DSA_87_SIGNATURE_BYTES = 4627;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
const ZERO32 = `0x${"0".repeat(64)}` as Hex;
const UINT64_MAX = (1n << 64n) - 1n;

const guardActionAbi = parseAbi([
  "function propose((uint8 kind,address target,address account,bool flag,uint8 thresholdKind,uint8 threshold,address signer,address replacement,bytes32 cancelProposal,bytes32 expectedFingerprint,bytes32 expectedTargetCodeHash) action,uint64 expiry) returns (bytes32 proposalId)",
  "function approve(bytes32 proposalId,address signer,bytes signature)",
  "function execute(bytes32 proposalId)",
  "function withdraw(bytes32 proposalId)",
]);

/** These constructors produce scoped OrrivGuard actions, never arbitrary calldata. */
export type GuardAction =
  | { kind: "pause" | "unpause"; target: Address }
  | { kind: "setEntry"; target: Address; account: Address; enabled: boolean }
  | { kind: "registerPauseTarget" | "registerRegistryTarget"; target: Address; expectedTargetCodeHash: Hex }
  | { kind: "setThreshold"; thresholdKind: "pause" | "unpause" | "registry" | "governance"; threshold: number }
  | { kind: "addSigner"; signer: Address; expectedFingerprint: Hex }
  | { kind: "removeSigner"; signer: Address }
  | { kind: "replaceSigner"; signer: Address; replacement: Address; expectedFingerprint: Hex }
  | { kind: "cancel"; cancelProposal: Hex };
export type ThresholdActionKind = "pause" | "unpause" | "registry" | "governance";

/**
 * Unsigned transport data only. Constructing one does not prove authorization,
 * policy eligibility, target compatibility, quorum, expiry on-chain, or preflight.
 */
export interface UnsignedDianaTransactionRequest {
  readonly chainId: typeof DIANA_CHAIN_ID;
  readonly to: Address;
  readonly value: 0n;
  readonly data: Hex;
}

type SolidityAction = {
  kind: number;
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
};

function fail(message: string): never {
  throw new TypeError(message);
}

function checkedAddress(value: unknown, label: string): Address {
  if (typeof value !== "string" || !isAddress(value)) fail(`${label} must be a 20-byte address`);
  const address = getAddress(value);
  if (address === ZERO_ADDRESS) fail(`${label} must not be zero`);
  return address;
}

function checkedBytes32(value: unknown, label: string, allowZero = false): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) fail(`${label} must be bytes32`);
  const hex = value as Hex;
  if (!allowZero && hex.toLowerCase() === ZERO32) fail(`${label} must not be zero`);
  return hex;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, i) => key !== wanted[i])) {
    fail("action fields do not match the selected typed action");
  }
}

function checkedAction(value: unknown): SolidityAction {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("action must be a typed action object");
  const action = value as Record<string, unknown>;
  if (typeof action.kind !== "string") fail("action kind is required");
  const zero = {
    target: ZERO_ADDRESS,
    account: ZERO_ADDRESS,
    flag: false,
    thresholdKind: 0,
    threshold: 0,
    signer: ZERO_ADDRESS,
    replacement: ZERO_ADDRESS,
    cancelProposal: ZERO32,
    expectedFingerprint: ZERO32,
    expectedTargetCodeHash: ZERO32,
  };
  switch (action.kind) {
    case "pause":
    case "unpause":
      exactKeys(action, ["kind", "target"]);
      return { ...zero, kind: action.kind === "pause" ? 0 : 1, target: checkedAddress(action.target, "target") };
    case "setEntry":
      exactKeys(action, ["kind", "target", "account", "enabled"]);
      if (typeof action.enabled !== "boolean") fail("enabled must be boolean");
      return { ...zero, kind: 2, target: checkedAddress(action.target, "target"), account: checkedAddress(action.account, "account"), flag: action.enabled };
    case "registerPauseTarget":
    case "registerRegistryTarget":
      exactKeys(action, ["kind", "target", "expectedTargetCodeHash"]);
      return {
        ...zero,
        kind: action.kind === "registerPauseTarget" ? 3 : 4,
        target: checkedAddress(action.target, "target"),
        expectedTargetCodeHash: checkedBytes32(action.expectedTargetCodeHash, "expected target code hash"),
      };
    case "setThreshold": {
      exactKeys(action, ["kind", "thresholdKind", "threshold"]);
      const kinds = ["pause", "unpause", "registry", "governance"];
      if (typeof action.thresholdKind !== "string") fail("threshold kind is invalid");
      const thresholdKind = kinds.indexOf(action.thresholdKind);
      if (thresholdKind < 0) fail("threshold kind is invalid");
      if (!Number.isSafeInteger(action.threshold) || Number(action.threshold) < 1 || Number(action.threshold) > MAX_SIGNERS) {
        fail("threshold must be between 1 and 16");
      }
      return { ...zero, kind: 5, thresholdKind, threshold: Number(action.threshold) };
    }
    case "addSigner":
      exactKeys(action, ["kind", "signer", "expectedFingerprint"]);
      return { ...zero, kind: 6, signer: checkedAddress(action.signer, "signer"), expectedFingerprint: checkedBytes32(action.expectedFingerprint, "expected key fingerprint") };
    case "removeSigner":
      exactKeys(action, ["kind", "signer"]);
      return { ...zero, kind: 7, signer: checkedAddress(action.signer, "signer") };
    case "replaceSigner": {
      exactKeys(action, ["kind", "signer", "replacement", "expectedFingerprint"]);
      const signer = checkedAddress(action.signer, "signer");
      const replacement = checkedAddress(action.replacement, "replacement");
      if (signer === replacement) fail("replacement must differ from the source signer");
      return {
        ...zero,
        kind: 8,
        signer,
        replacement,
        expectedFingerprint: checkedBytes32(action.expectedFingerprint, "expected key fingerprint"),
      };
    }
    case "cancel":
      exactKeys(action, ["kind", "cancelProposal"]);
      return { ...zero, kind: 9, cancelProposal: checkedBytes32(action.cancelProposal, "proposal id") };
    default:
      return fail("unsupported OrrivGuard action kind");
  }
}

function actionConstructor(value: Record<string, unknown>): GuardAction {
  checkedAction(value);
  return value as unknown as GuardAction;
}

export function pauseAction(target: string): GuardAction {
  return actionConstructor({ kind: "pause", target: checkedAddress(target, "target") });
}
export function unpauseAction(target: string): GuardAction {
  return actionConstructor({ kind: "unpause", target: checkedAddress(target, "target") });
}
export function setEntryAction(target: string, account: string, enabled: boolean): GuardAction {
  if (typeof enabled !== "boolean") fail("enabled must be boolean");
  return actionConstructor({ kind: "setEntry", target: checkedAddress(target, "target"), account: checkedAddress(account, "account"), enabled });
}
export function registerPauseTargetAction(target: string, expectedTargetCodeHash: string): GuardAction {
  return actionConstructor({ kind: "registerPauseTarget", target: checkedAddress(target, "target"), expectedTargetCodeHash: checkedBytes32(expectedTargetCodeHash, "expected target code hash") });
}
export function registerRegistryTargetAction(target: string, expectedTargetCodeHash: string): GuardAction {
  return actionConstructor({ kind: "registerRegistryTarget", target: checkedAddress(target, "target"), expectedTargetCodeHash: checkedBytes32(expectedTargetCodeHash, "expected target code hash") });
}
export function setThresholdAction(thresholdKind: ThresholdActionKind, threshold: number): GuardAction {
  return actionConstructor({ kind: "setThreshold", thresholdKind, threshold });
}
export function addSignerAction(signer: string, expectedFingerprint: string): GuardAction {
  return actionConstructor({ kind: "addSigner", signer: checkedAddress(signer, "signer"), expectedFingerprint: checkedBytes32(expectedFingerprint, "expected key fingerprint") });
}
export function removeSignerAction(signer: string): GuardAction {
  return actionConstructor({ kind: "removeSigner", signer: checkedAddress(signer, "signer") });
}
export function replaceSignerAction(signer: string, replacement: string, expectedFingerprint: string): GuardAction {
  return actionConstructor({ kind: "replaceSigner", signer: checkedAddress(signer, "signer"), replacement: checkedAddress(replacement, "replacement"), expectedFingerprint: checkedBytes32(expectedFingerprint, "expected key fingerprint") });
}
export function cancelAction(cancelProposal: string): GuardAction {
  return actionConstructor({ kind: "cancel", cancelProposal: checkedBytes32(cancelProposal, "proposal id") });
}

function request(to: string, data: Hex): UnsignedDianaTransactionRequest {
  return Object.freeze({ chainId: DIANA_CHAIN_ID, to: checkedAddress(to, "guard"), value: 0n, data });
}

/**
 * Encodes an unsigned propose request after local shape and timestamp-bound checks.
 * The timestamp is a caller-provided chain snapshot hint, not authorization or a
 * replacement for the guard's on-chain expiry and policy checks.
 */
export function prepareProposeRequest(
  guard: string,
  action: GuardAction,
  expiry: bigint,
  snapshotTimestamp: bigint,
): UnsignedDianaTransactionRequest {
  if (snapshotTimestamp < 0n || snapshotTimestamp > UINT64_MAX) fail("snapshot timestamp is outside uint64 bounds");
  if (expiry < 0n || expiry > UINT64_MAX) fail("expiry is outside uint64 bounds");
  if (expiry <= snapshotTimestamp || expiry > snapshotTimestamp + MAX_EXPIRY_SECONDS) {
    fail("expiry must be after the supplied snapshot and within 30 days");
  }
  const tuple = checkedAction(action);
  const data = encodeFunctionData({ abi: guardActionAbi, functionName: "propose", args: [tuple, expiry] } as never);
  return request(guard, data);
}

/** Returns an unsigned request only. It does not validate a signature or authorize approval. */
export function prepareApproveRequest(
  guard: string,
  proposalId: string,
  signer: string,
  signature: string,
): UnsignedDianaTransactionRequest {
  const id = checkedBytes32(proposalId, "proposal id");
  const account = checkedAddress(signer, "signer");
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(signature) || signature.length !== 2 + ML_DSA_87_SIGNATURE_BYTES * 2) {
    fail("signature must contain exactly 4627 bytes");
  }
  const data = encodeFunctionData({ abi: guardActionAbi, functionName: "approve", args: [id, account, signature as Hex] });
  return request(guard, data);
}

/** Returns an unsigned executor call request; the guard remains the authority. */
export function prepareExecuteRequest(guard: string, proposalId: string): UnsignedDianaTransactionRequest {
  const id = checkedBytes32(proposalId, "proposal id");
  return request(guard, encodeFunctionData({ abi: guardActionAbi, functionName: "execute", args: [id] }));
}

/** Returns an unsigned proposer-withdrawal request; the guard checks proposer ownership. */
export function prepareWithdrawRequest(guard: string, proposalId: string): UnsignedDianaTransactionRequest {
  const id = checkedBytes32(proposalId, "proposal id");
  return request(guard, encodeFunctionData({ abi: guardActionAbi, functionName: "withdraw", args: [id] }));
}

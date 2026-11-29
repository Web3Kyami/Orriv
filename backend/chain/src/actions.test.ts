import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, parseAbiParameters, type Address, type Hex } from "viem";
import {
  addSignerAction,
  cancelAction,
  prepareApproveRequest,
  prepareExecuteRequest,
  prepareProposeRequest,
  prepareWithdrawRequest,
  registerPauseTargetAction,
  registerRegistryTargetAction,
  removeSignerAction,
  replaceSignerAction,
  setEntryAction,
  setThresholdAction,
  pauseAction,
  unpauseAction,
} from "./actions.ts";

const guard = "0x6268EB922444274C3Ee73d7F475a328f52c35c0F";
const target = "0x973Db53F7A99C8FD3B19790dd37A814C48367ca9";
const account = "0x4E6813745cf00A054D4F4C40C252C0D9B1faB5B8";
const signer = "0x00000000000000000000000000000000000000a1";
const replacement = "0x00000000000000000000000000000000000000b2";
const fingerprint = `0x${"12".repeat(32)}` as Hex;
const codeHash = `0x${"34".repeat(32)}` as Hex;
const proposalId = `0x${"56".repeat(32)}` as Hex;
const signature = `0x${"ab".repeat(4627)}` as Hex;
const snapshotTimestamp = 1_800_000_000n;
const expiry = snapshotTimestamp + 60n;

const tupleParameters = parseAbiParameters(
  "(uint8 kind,address target,address account,bool flag,uint8 thresholdKind,uint8 threshold,address signer,address replacement,bytes32 cancelProposal,bytes32 expectedFingerprint,bytes32 expectedTargetCodeHash) action,uint64 expiry",
);
const zero = "0x0000000000000000000000000000000000000000" as Address;
const zero32 = `0x${"0".repeat(64)}` as Hex;

function expectedTuple(kind: number, overrides: Partial<{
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
}> = {}) {
  return {
    kind,
    target: zero,
    account: zero,
    flag: false,
    thresholdKind: 0,
    threshold: 0,
    signer: zero,
    replacement: zero,
    cancelProposal: zero32,
    expectedFingerprint: zero32,
    expectedTargetCodeHash: zero32,
    ...overrides,
  };
}

test("typed proposal constructors encode the exact guard Action tuple and fixed selector", () => {
  const cases = [
    [pauseAction(target), expectedTuple(0, { target })],
    [unpauseAction(target), expectedTuple(1, { target })],
    [setEntryAction(target, account, true), expectedTuple(2, { target, account, flag: true })],
    [registerPauseTargetAction(target, codeHash), expectedTuple(3, { target, expectedTargetCodeHash: codeHash })],
    [registerRegistryTargetAction(target, codeHash), expectedTuple(4, { target, expectedTargetCodeHash: codeHash })],
    [setThresholdAction("governance", 2), expectedTuple(5, { thresholdKind: 3, threshold: 2 })],
    [addSignerAction(signer, fingerprint), expectedTuple(6, { signer, expectedFingerprint: fingerprint })],
    [removeSignerAction(signer), expectedTuple(7, { signer })],
    [replaceSignerAction(signer, replacement, fingerprint), expectedTuple(8, { signer, replacement, expectedFingerprint: fingerprint })],
    [cancelAction(proposalId), expectedTuple(9, { cancelProposal: proposalId })],
  ] as const;

  for (const [action, expectedAction] of cases) {
    const request = prepareProposeRequest(guard, action, expiry, snapshotTimestamp);
    const expectedArguments = encodeAbiParameters(tupleParameters, [expectedAction, expiry]);
    assert.equal(request.chainId, 9800);
    assert.equal(request.to, guard);
    assert.equal(request.value, 0n);
    assert.equal(request.data.slice(0, 10), "0x273a6e6c"); // keccak selector of the Solidity propose signature
    assert.equal(request.data.slice(10), expectedArguments.slice(2));
    assert.deepEqual(Object.keys(request).sort(), ["chainId", "data", "to", "value"]);
  }
});

test("propose expiry is bounded by supplied snapshot and uint64 contract limits", () => {
  assert.throws(() => prepareProposeRequest(guard, pauseAction(target), snapshotTimestamp, snapshotTimestamp), /expiry must be after/);
  assert.throws(() => prepareProposeRequest(guard, pauseAction(target), snapshotTimestamp + 30n * 86400n + 1n, snapshotTimestamp), /within 30 days/);
  assert.throws(() => prepareProposeRequest(guard, pauseAction(target), 1n << 64n, snapshotTimestamp), /uint64 bounds/);
  assert.throws(() => prepareProposeRequest(guard, pauseAction(target), 2n, -1n), /snapshot timestamp/);
});

test("constructors reject zero addresses, malformed hashes, enums, and out-of-range thresholds", () => {
  assert.throws(() => pauseAction(zero), /must not be zero/);
  assert.throws(() => setEntryAction(target, zero, true), /must not be zero/);
  assert.throws(() => registerPauseTargetAction(target, zero32), /must not be zero/);
  assert.throws(() => addSignerAction(signer, zero32), /must not be zero/);
  assert.throws(() => cancelAction(zero32), /must not be zero/);
  assert.throws(() => setThresholdAction("governance", 0), /between 1 and 16/);
  assert.throws(() => setThresholdAction("pause", 17), /between 1 and 16/);
  assert.throws(() => setThresholdAction("other" as never, 2), /threshold kind is invalid/);
});

test("runtime encoder rejects extra hidden fields and aliased signer replacements", () => {
  const withExtra = { ...pauseAction(target), arbitraryCalldata: "0xdeadbeef" };
  assert.throws(() => prepareProposeRequest(guard, withExtra as never, expiry, snapshotTimestamp), /fields do not match/);
  assert.throws(() => prepareProposeRequest(guard, replaceSignerAction(signer, signer, fingerprint), expiry, snapshotTimestamp), /replacement/);
});

test("approval, execution, and withdrawal builders expose only exact unsigned guard calls", () => {
  const approve = prepareApproveRequest(guard, proposalId, signer, signature);
  const approveArgs = encodeAbiParameters(parseAbiParameters("bytes32 proposalId,address signer,bytes signature"), [proposalId, signer, signature]);
  assert.equal(approve.data.slice(0, 10), "0xa4b33584");
  assert.equal(approve.data.slice(10), approveArgs.slice(2));
  assert.equal(approve.chainId, 9800);
  assert.equal(approve.value, 0n);

  const execute = prepareExecuteRequest(guard, proposalId);
  assert.equal(execute.data, `0xe751f271${proposalId.slice(2)}`);
  const withdraw = prepareWithdrawRequest(guard, proposalId);
  assert.equal(withdraw.data, `0x8e19899e${proposalId.slice(2)}`);
  for (const request of [approve, execute, withdraw]) {
    assert.equal(request.to, guard);
    assert.deepEqual(Object.keys(request).sort(), ["chainId", "data", "to", "value"]);
  }
});

test("approval request requires exact ML-DSA-87 signature length and valid identities", () => {
  assert.throws(() => prepareApproveRequest(guard, proposalId, signer, "0x01"), /exactly 4627 bytes/);
  assert.throws(() => prepareApproveRequest(guard, "0x01", signer, signature), /proposal id must be bytes32/);
  assert.throws(() => prepareApproveRequest(guard, proposalId, zero, signature), /must not be zero/);
  assert.throws(() => prepareExecuteRequest(guard, zero32), /must not be zero/);
  assert.throws(() => prepareWithdrawRequest(zero, proposalId), /guard must not be zero/);
});


import assert from "node:assert/strict";
import test from "node:test";
import { getAddress, keccak256, type Hex } from "viem";
import { addSignerAction, prepareProposeRequest, registerPauseTargetAction, registerRegistryTargetAction } from "./actions.ts";
import { DIANA_CHAIN_ID, ML_DSA_87, type BlockSnapshot, type ChainReader, type WorkspaceSnapshot } from "./index.ts";
import { CandidateOnboardingError, createCandidateOnboardingService } from "./candidate-onboarding.ts";
import type { SessionIdentity } from "./session-auth.ts";

const guard = getAddress("0x6268EB922444274C3Ee73d7F475a328f52c35c0F");
const executor = getAddress("0x8d49a12c60Dd950B083bDf1fD0b14CA5e7304B4C");
const signerA = getAddress("0x00000000000000000000000000000000000000a1");
const signerB = getAddress("0x00000000000000000000000000000000000000b2");
const candidateSigner = getAddress("0x00000000000000000000000000000000000000c3");
const candidateTarget = getAddress("0x973Db53F7A99C8FD3B19790dd37A814C48367ca9");
const other = getAddress("0x00000000000000000000000000000000000000f0");
const zero32 = `0x${"0".repeat(64)}` as Hex;
const hashA = `0x${"a".repeat(64)}` as Hex;
const hashB = `0x${"b".repeat(64)}` as Hex;
const candidateKey = `0x${"5a".repeat(2592)}` as Hex;
const candidateFingerprint = keccak256(candidateKey);
const targetCode = "0x6001600055" as Hex;
const targetHash = keccak256(targetCode);
const block: BlockSnapshot = { number: 100n, hash: hashA, timestamp: 1_800_000_000n };
const identity: SessionIdentity = { address: signerA, workspaceId: guard, chainId: DIANA_CHAIN_ID };
const expiry = block.timestamp + 60n;

function signer(address: string, fingerprint: Hex) {
  return { address: getAddress(address), eligible: true, registered: true, possessionProven: true, algorithmId: ML_DSA_87, keyFingerprint: fingerprint };
}

function workspace(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    chainId: DIANA_CHAIN_ID,
    block,
    guard: { address: guard, workspaceId: guard, workspaceName: "Orriv", executor, runtimeCodeHash: hashB },
    policy: { epoch: 7n, pause: 1, unpause: 1, registry: 1, governance: 1 },
    signers: [signer(signerA, hashA), signer(signerB, hashB)],
    targets: [],
    ...overrides,
  };
}

function setup(options: {
  workspace?: () => Promise<WorkspaceSnapshot>;
  readKeyStatus?: ChainReader["readKeyStatus"];
  readGuard?: ChainReader["readGuard"];
  getBytecode?: ChainReader["getBytecode"];
  readTarget?: ChainReader["readTarget"];
  getBlock?: ChainReader["getBlock"];
} = {}) {
  const reader: ChainReader = {
    getChainId: async () => DIANA_CHAIN_ID,
    getBlockNumber: async () => block.number,
    getBlock: options.getBlock ?? (async number => ({ ...block, number })),
    getBytecode: options.getBytecode ?? (async address => address.toLowerCase() === candidateTarget.toLowerCase() ? targetCode : undefined),
    readWorkspaceNameRaw: async () => "0x",
    readGuard: options.readGuard ?? (async (_address, name) => {
      if (name === "signerEligibility") return [false, false, zero32];
      if (name === "isPauseTarget" || name === "isRegistryTarget" || name === "isSigner") return false;
      throw new Error("unexpected guard read");
    }),
    readTarget: options.readTarget ?? (async (_address, name) => name === "guard" ? guard : false),
    readKeyStatus: options.readKeyStatus ?? (async address => [true, ML_DSA_87, candidateKey, true]),
    readTargetRegistrationCodeHash: async () => targetHash,
  };
  const service = createCandidateOnboardingService({
    guardAddress: guard,
    expectedGuardRuntimeCodeHash: hashB,
    immutableTargetRuntimeHashes: { [candidateTarget]: targetHash },
    gateway: { getWorkspace: options.workspace ?? (async () => workspace()) },
    reader,
  });
  return { service, reader };
}

async function expectCode(promise: Promise<unknown>, code: CandidateOnboardingError["code"]): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof CandidateOnboardingError && error.code === code);
}

test("candidate signer requires fresh membership, registered possession proof, and unique key bytes", async () => {
  const { service } = setup();
  const inspected = await service.inspectSigner(identity, candidateSigner);
  assert.equal(inspected.address, candidateSigner);
  assert.equal(inspected.algorithmId, ML_DSA_87);
  assert.equal(inspected.keyFingerprint, candidateFingerprint);
  assert.equal(inspected.possessionProven, true);
  const tx = await service.prepareAddSigner(identity, candidateSigner, expiry.toString());
  assert.deepEqual(tx, prepareProposeRequest(guard, addSignerAction(candidateSigner, candidateFingerprint), expiry, block.timestamp));

  const ineligible = setup({ readKeyStatus: async () => [true, ML_DSA_87, candidateKey, false] });
  await expectCode(ineligible.service.inspectSigner(identity, candidateSigner), "INELIGIBLE_KEY");
  const missing = setup({ readKeyStatus: async () => [false, ML_DSA_87, "0x", false] });
  await expectCode(missing.service.inspectSigner(identity, candidateSigner), "INELIGIBLE_KEY");
  const alreadyMember = setup({ readGuard: async (_address, name) => name === "signerEligibility" ? [true, true, hashA] : true });
  await expectCode(alreadyMember.service.inspectSigner(identity, candidateSigner), "DUPLICATE_SIGNER");
});

test("candidate signer key fingerprint must not duplicate any current signer key", async () => {
  const { service } = setup({ workspace: async () => workspace({ signers: [signer(signerA, candidateFingerprint), signer(signerB, hashB)] }) });
  await expectCode(service.inspectSigner(identity, candidateSigner), "DUPLICATE_SIGNER");
  const ineligibleExisting = setup({ workspace: async () => workspace({ signers: [
    { ...signer(signerA, hashA), eligible: false }, signer(signerB, hashB),
  ] }) });
  await expectCode(ineligibleExisting.service.inspectSigner(identity, candidateSigner), "INELIGIBLE_KEY");
});

test("replacement proposal checks current source, candidate key, and produces only typed guard calldata", async () => {
  const { service } = setup();
  const tx = await service.prepareReplaceSigner(identity, signerA, candidateSigner, expiry);
  assert.equal(tx.to, guard);
  assert.deepEqual(Object.keys(tx).sort(), ["chainId", "data", "to", "value"]);
  const missingSource = setup();
  const context = setup({ workspace: async () => workspace({ signers: [signer(signerB, hashB)] }) });
  await expectCode(context.service.prepareReplaceSigner({ ...identity, address: executor }, signerA, candidateSigner, expiry), "INVALID_SIGNER_CANDIDATE");
  await expectCode(missingSource.service.prepareReplaceSigner(identity, signerA, signerA, expiry), "DUPLICATE_SIGNER");
});

test("candidate target requires matching immutable pin, guard wiring, interface readback, and free slot", async () => {
  const { service } = setup({ readTarget: async (_address, name) => name === "guard" ? guard : true });
  const inspected = await service.inspectTarget(identity, candidateTarget, "pause");
  assert.equal(inspected.address, candidateTarget);
  assert.equal(inspected.runtimeCodeHash, targetHash);
  const tx = await service.prepareTargetRegistration(identity, candidateTarget, "pause", expiry);
  assert.deepEqual(tx, prepareProposeRequest(guard, registerPauseTargetAction(candidateTarget, targetHash), expiry, block.timestamp));

  const registry = setup({ readTarget: async (_address, name) => name === "guard" ? guard : false });
  const registryTx = await registry.service.prepareTargetRegistration(identity, candidateTarget, "registry", expiry);
  assert.deepEqual(registryTx, prepareProposeRequest(guard, registerRegistryTargetAction(candidateTarget, targetHash), expiry, block.timestamp));

  const wrongHash = setup({ getBytecode: async () => "0x6002" });
  await expectCode(wrongHash.service.inspectTarget(identity, candidateTarget, "pause"), "TARGET_NOT_TRUSTED");
  const wrongGuard = setup({ readTarget: async () => other });
  await expectCode(wrongGuard.service.inspectTarget(identity, candidateTarget, "pause"), "INVALID_TARGET_CANDIDATE");
  const missingInterface = setup({ readTarget: async (_address, name) => name === "guard" ? guard : "false" });
  await expectCode(missingInterface.service.inspectTarget(identity, candidateTarget, "pause"), "INVALID_TARGET_CANDIDATE");
});

test("candidate target is rejected without a server pin, when already registered, or when capacity is full", async () => {
  const noPin = createCandidateOnboardingService({
    guardAddress: guard, expectedGuardRuntimeCodeHash: hashB, immutableTargetRuntimeHashes: {},
    gateway: { getWorkspace: async () => workspace() }, reader: setup().reader,
  });
  await expectCode(noPin.inspectTarget(identity, candidateTarget, "pause"), "TARGET_NOT_TRUSTED");
  const registered = setup({ workspace: async () => workspace({ targets: [{ kind: "pause", address: candidateTarget, registered: true, guard,
    runtimeCodeHash: targetHash, compatibilityAssurance: "caller-pinned-runtime-match", proxySafety: "unverified", paused: false, registryReadbackAvailable: false }] }) });
  await expectCode(registered.service.inspectTarget(identity, candidateTarget, "pause"), "INVALID_TARGET_CANDIDATE");
  const full = setup({ workspace: async () => workspace({ targets: Array.from({ length: 8 }, (_, i) => ({ kind: "pause" as const,
    address: getAddress(`0x${(i + 10).toString(16).padStart(40, "0")}`), registered: true as const, guard, runtimeCodeHash: targetHash,
    compatibilityAssurance: "unverified" as const, proxySafety: "unverified" as const, paused: false, registryReadbackAvailable: false })) }) });
  await expectCode(full.service.inspectTarget(identity, candidateTarget, "pause"), "CAPACITY");
});

test("candidate inspection fails closed for nonmembers, wrong network, stale snapshot, and malformed expiry", async () => {
  const { service } = setup();
  await expectCode(service.inspectSigner({ ...identity, address: other }, candidateSigner), "UNAUTHORIZED");
  await expectCode(service.inspectTarget({ ...identity, chainId: 1 as never }, candidateTarget, "pause"), "WRONG_NETWORK");
  const stale = setup({ getBlock: async number => ({ ...block, number, hash: `0x${"f".repeat(64)}` as Hex }) });
  await expectCode(stale.service.inspectSigner(identity, candidateSigner), "STALE_SNAPSHOT");
  await assert.rejects(service.prepareAddSigner(identity, candidateSigner, "not-a-timestamp"), CandidateOnboardingError);
});

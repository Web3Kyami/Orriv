import assert from "node:assert/strict";
import test from "node:test";
import { toLiveWorkspacePresentation } from "./workspace-presentation.ts";

const guard = "0x0000000000000000000000000000000000000098";
const signer = "0x00000000000000000000000000000000000000a1";
const pause = "0x00000000000000000000000000000000000000b2";
const hash = `0x${"1".repeat(64)}`;

function snapshot() {
  return {
    chainId: 9800,
    block: { number: 123n, hash, timestamp: 1_800_000_000n },
    guard: { address: guard, workspaceId: guard, workspaceName: "Orriv Diana", executor: signer, runtimeCodeHash: hash },
    policy: { epoch: 4n, pause: 1, unpause: 2, registry: 2, governance: 2 },
    signers: [{ address: signer, eligible: true, registered: true, possessionProven: true, algorithmId: 1, keyFingerprint: hash }],
    targets: [
      { kind: "pause", address: pause, registered: true, guard, runtimeCodeHash: hash, compatibilityAssurance: "unverified", proxySafety: "unverified", paused: false, registryReadbackAvailable: false },
      { kind: "registry", address: signer, registered: true, guard, runtimeCodeHash: hash, compatibilityAssurance: "caller-pinned-runtime-match", proxySafety: "unverified", registryReadbackAvailable: false },
    ],
  };
}

test("maps only pinned gateway facts and preserves unknown authority/state", () => {
  const view = toLiveWorkspacePresentation(snapshot(), (address) => `/provided/${address}`);
  assert.deepEqual(view.block, { number: "123", hash, timestamp: "1800000000" });
  assert.equal(view.workspace.address, guard);
  assert.equal(view.policy.epoch, "4");
  assert.equal(view.signers[0].eligibility.label, "Eligible");
  assert.equal(view.signers[0].acceptedApprovals, null);
  assert.equal(view.targets[0].authority.label, "Registered · guard linked");
  assert.equal(view.targets[0].compatibilityAssurance, "unverified");
  assert.equal(view.targets[0].proxySafety, "unverified");
  assert.equal(view.targets[0].state.label, "Active");
  assert.equal(view.targets[1].state.label, "State not verified");
  assert.equal(view.targets[1].registryReadbackAvailable, false);
  assert.equal(view.targets[0].href, `/provided/${pause}`);
  assert.equal("session" in view, false);
  assert.equal("wallet" in view, false);
});

test("marks incomplete key evidence unknown instead of claiming proof", () => {
  const data = snapshot();
  data.signers[0] = { ...data.signers[0], eligible: false, registered: true, possessionProven: false, keyFingerprint: null };
  const view = toLiveWorkspacePresentation(data, () => "");
  assert.equal(view.signers[0].eligibility.label, "Not eligible");
  assert.equal(view.signers[0].keyStatus.label, "Key status unverified");
  assert.equal(view.signers[0].keyReference, null);
});

test("rejects wrong network, missing block pin, and inconsistent target linkage", () => {
  const wrongNetwork = snapshot();
  wrongNetwork.chainId = 1;
  assert.throws(() => toLiveWorkspacePresentation(wrongNetwork, () => ""), /Diana chain/);

  const missingPin = snapshot();
  missingPin.block.hash = "0x12";
  assert.throws(() => toLiveWorkspacePresentation(missingPin, () => ""), /pinned block/);

  const badTarget = snapshot();
  badTarget.targets[0].guard = signer;
  assert.throws(() => toLiveWorkspacePresentation(badTarget, () => ""), /target authority/);
});

test("rejects partial or invalid policy evidence rather than synthesizing values", () => {
  const badPolicy = snapshot();
  badPolicy.policy.governance = 0;
  assert.throws(() => toLiveWorkspacePresentation(badPolicy, () => ""), /invalid policy/);
  assert.throws(() => toLiveWorkspacePresentation(snapshot(), undefined), /navigation mapper/);
});

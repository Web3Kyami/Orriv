import test from "node:test";
import assert from "node:assert/strict";
import { parseCandidateSigner, parseCandidateTarget } from "./candidate-inspection.ts";

const address = "0x00000000000000000000000000000000000000c3";
const guard = "0x00000000000000000000000000000000000000aa";
const hash = `0x${"1".repeat(64)}`;
const block = { number: "23", hash, timestamp: "1700000000" };

test("signer inspection accepts only the requested possession-proven ML-DSA-87 candidate", () => {
  const valid = { address, keyFingerprint: hash, algorithmId: 1, possessionProven: true, block };
  assert.equal(parseCandidateSigner(valid, address)?.keyFingerprint, hash);
  assert.equal(parseCandidateSigner({ ...valid, address: guard }, address), null);
  assert.equal(parseCandidateSigner({ ...valid, algorithmId: 0 }, address), null);
  assert.equal(parseCandidateSigner({ ...valid, possessionProven: false }, address), null);
  assert.equal(parseCandidateSigner({ ...valid, keyFingerprint: "0x12" }, address), null);
  assert.equal(parseCandidateSigner({ ...valid, block: { ...block, number: "02" } }, address), null);
});

test("target inspection requires the requested kind, address, and configured guard", () => {
  const valid = { address, kind: "pause", runtimeCodeHash: hash, guard, block };
  assert.equal(parseCandidateTarget(valid, address, "pause", guard)?.runtimeCodeHash, hash);
  assert.equal(parseCandidateTarget({ ...valid, kind: "registry" }, address, "pause", guard), null);
  assert.equal(parseCandidateTarget({ ...valid, address: guard }, address, "pause", guard), null);
  assert.equal(parseCandidateTarget({ ...valid, guard: address }, address, "pause", guard), null);
  assert.equal(parseCandidateTarget({ ...valid, runtimeCodeHash: "0x00" }, address, "pause", guard), null);
});

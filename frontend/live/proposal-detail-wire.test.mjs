import test from "node:test";
import assert from "node:assert/strict";
import { describeProposalAction, parseProposalDetailResponse } from "./proposal-detail-wire.ts";

const id = `0x${"a".repeat(64)}`;
const zero = `0x${"0".repeat(64)}`;
const address = "0x00000000000000000000000000000000000000a1";
const base = {
  chainId: 9800,
  block: { number: "11036338", hash: `0x${"1".repeat(64)}`, timestamp: "1796053632" },
  proposalId: id, proposer: address, nonce: "7", expiry: "1797000000", policyEpoch: "2",
  rawApprovalCount: 1, requiredApprovals: 2, validApprovalCount: 1,
  status: "pending", expiredAtSnapshot: false, staleAtSnapshot: false, quorumMet: false,
  action: { kind: 6, kindName: "addSigner", target: address, account: address, flag: false, thresholdKind: 0, threshold: 0, signer: address, replacement: address, cancelProposal: zero, expectedFingerprint: `0x${"2".repeat(64)}`, expectedTargetCodeHash: zero },
};

test("parses only a canonical direct proposal matching the requested Diana ID", () => {
  const proposal = parseProposalDetailResponse({ proposal: base }, id);
  assert.equal(proposal.chainId, 9800);
  assert.equal(proposal.proposalId, id);
  assert.equal(proposal.action.kindName, "addSigner");
  assert.deepEqual(describeProposalAction(proposal.action), [
    { label: "Action", value: "addSigner" },
    { label: "Signer", value: address },
    { label: "Expected key fingerprint", value: `0x${"2".repeat(64)}` },
  ]);
});

test("rejects mismatched IDs, invalid chain, malformed action discriminants and inconsistent quorum", () => {
  assert.throws(() => parseProposalDetailResponse({ proposal: { ...base, proposalId: `0x${"b".repeat(64)}` } }, id));
  assert.throws(() => parseProposalDetailResponse({ proposal: { ...base, chainId: 1 } }, id));
  assert.throws(() => parseProposalDetailResponse({ proposal: { ...base, action: { ...base.action, kindName: "pause" } } }, id));
  assert.throws(() => parseProposalDetailResponse({ proposal: { ...base, quorumMet: true } }, id));
});

test("accepts terminal proposals whose raw valid approval count meets quorum while execution quorum is closed", () => {
  const executed = { ...base, status: "executed", rawApprovalCount: 2, validApprovalCount: 2, quorumMet: false };
  assert.equal(parseProposalDetailResponse({ proposal: executed }, id).quorumMet, false);
  const expired = { ...base, expiredAtSnapshot: true, rawApprovalCount: 2, validApprovalCount: 2, quorumMet: false };
  assert.equal(parseProposalDetailResponse({ proposal: expired }, id).quorumMet, false);
});

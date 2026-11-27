import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approveOperation,
  cancelOperation,
  createDemoSession,
  executeOperation,
  expireOperation,
  getApprovalCount,
  getOperationQuorum,
  proposeOperation,
  serializeDemoSession,
  validateDemoSession,
} from './demo-model.ts';

const NOW = 1_800_000_000;

function proposal(state = createDemoSession('session-test', NOW), input = {
  contractId: 'pause-contract', action: 'unpause', value: false, expiresAt: NOW + 100,
}) {
  const result = proposeOperation(state, 'executor', input, NOW);
  if (!result.ok) throw new Error(result.reason);
  return { state: result.state, id: result.operation.id };
}
function approve(state, id, role, at) {
  const result = approveOperation(state, id, role, at);
  if (!result.ok) throw new Error(result.reason);
  return result.state;
}

test('seed is deterministic with two contracts, three signer roles and three scoped operations', () => {
  const first = createDemoSession('same', NOW);
  assert.deepEqual(first, createDemoSession('same', NOW));
  assert.deepEqual(first.contracts.map((c) => c.id), ['registry-contract', 'pause-contract']);
  assert.deepEqual(first.signers.map((s) => s.role), ['signer-a', 'signer-b', 'signer-c', 'executor']);
  assert.deepEqual(first.operations.map((op) => op.title), [
    'Unpause Application contract', 'Pause Registry contract', 'Update Registry contract policy',
  ]);
  assert.deepEqual(first.operations.map((op) => [op.approvals.length, getOperationQuorum(first, op.id)?.required]), [[1, 2], [1, 1], [0, 2]]);
  assert.deepEqual(first.policies.map((p) => p.threshold), [1, 2, 1, 2]);
});

test('proposal, independent approval and executor execution share one target and activity state', () => {
  const { state, id } = proposal();
  let approved = approve(state, id, 'signer-a', NOW + 1);
  approved = approve(approved, id, 'signer-b', NOW + 2);
  assert.equal(approved.operations.find((op) => op.id === id)?.approvals.length, 2);
  const attempted = executeOperation(approved, id, 'executor', NOW + 3);
  if (!attempted.ok) throw new Error(attempted.reason);
  assert.equal(attempted.state.contracts.find((c) => c.id === 'pause-contract')?.paused, false);
  assert.equal(attempted.state.operations.find((op) => op.id === id)?.status, 'executed');
  assert.equal(attempted.state.operations.find((op) => op.id === id)?.executedAt, NOW + 3);
  assert.equal(getApprovalCount(attempted.state, 'signer-a'), 3);
  assert.deepEqual(getOperationQuorum(attempted.state, id), { approvals: 2, required: 2, met: true });
  assert.deepEqual(attempted.state.operations.find((op) => op.id === id)?.activity, ['Proposal created', 'signer-a approved', 'signer-b approved', 'Operation executed']);
});

test('approvals must be distinct and cannot come from proposer or execution account', () => {
  const { state, id } = proposal();
  assert.equal(approveOperation(state, id, 'signer-a', NOW + 1).ok, true);
  const duplicate = approveOperation(approve(state, id, 'signer-a', NOW + 1), id, 'signer-a', NOW + 2);
  assert.equal(duplicate.ok, false);
  const proposer = proposeOperation(state, 'signer-a', { contractId: 'pause-contract', action: 'pause', expiresAt: NOW + 20 }, NOW);
  assert.equal(proposer.ok, true);
  if (proposer.ok) assert.equal(approveOperation(proposer.state, proposer.operation.id, 'signer-a', NOW + 1).ok, false);
  assert.equal(approveOperation(state, id, 'executor', NOW + 1).ok, false);
  assert.equal(executeOperation(state, id, 'signer-a', NOW + 1).ok, false);
});

test('guarded policy update requires two distinct signers and stales existing operations', () => {
  const initial = createDemoSession('governance', NOW);
  const governance = proposeOperation(initial, 'executor', {
    contractId: 'registry-contract', action: 'updatePolicy', policyAction: 'pause', value: 2, expiresAt: NOW + 100,
  }, NOW);
  if (!governance.ok) throw new Error(governance.reason);
  const premature = executeOperation(governance.state, governance.operation.id, 'executor', NOW + 1);
  assert.equal(premature.ok, false);
  let state = approve(governance.state, governance.operation.id, 'signer-a', NOW + 1);
  state = approve(state, governance.operation.id, 'signer-b', NOW + 2);
  const executed = executeOperation(state, governance.operation.id, 'executor', NOW + 3);
  if (!executed.ok) throw new Error(executed.reason);
  assert.equal(executed.state.policies.find((p) => p.contractId === 'registry-contract' && p.action === 'pause')?.threshold, 2);
  assert.equal(executed.state.operations.find((op) => op.id === 'demo-op-2')?.status, 'stale');
  assert.equal(executed.state.operations.find((op) => op.id === 'demo-op-2')?.approvals.length, 1);
});

test('signer revocation is guarded, cannot reduce reachable quorum, and invalidates pending approvals', () => {
  const initial = createDemoSession('signer-governance', NOW);
  const governance = proposeOperation(initial, 'executor', {
    contractId: 'registry-contract', action: 'revokeSigner', signerRole: 'signer-c', expiresAt: NOW + 100,
  }, NOW);
  if (!governance.ok) throw new Error(governance.reason);
  let state = approve(governance.state, governance.operation.id, 'signer-a', NOW + 1);
  state = approve(state, governance.operation.id, 'signer-b', NOW + 2);
  const executed = executeOperation(state, governance.operation.id, 'executor', NOW + 3);
  if (!executed.ok) throw new Error(executed.reason);
  assert.equal(executed.state.signers.find((signer) => signer.role === 'signer-c')?.active, false);
  assert.equal(executed.state.contracts.find((contract) => contract.id === 'pause-contract')?.policyVersion, 2);
  assert.equal(executed.state.operations.find((op) => op.id === 'demo-op-1')?.status, 'stale');
  const second = proposeOperation(executed.state, 'executor', {
    contractId: 'registry-contract', action: 'revokeSigner', signerRole: 'signer-b', expiresAt: NOW + 100,
  }, NOW + 4);
  assert.equal(second.ok, false);
});

test('approval action snapshot prevents changed proposal data from executing', () => {
  const { state, id } = proposal();
  let changed = approve(state, id, 'signer-a', NOW + 1);
  changed = approve(changed, id, 'signer-b', NOW + 2);
  changed.operations.find((op) => op.id === id).requestedValue = true;
  const result = executeOperation(changed, id, 'executor', NOW + 3);
  assert.equal(result.ok, false);
  assert.match(result.reason, /Action does not match approvals/);
});

test('expiry and proposer cancellation are terminal and refuse later execution', () => {
  const { state, id } = proposal(createDemoSession('life', NOW), { contractId: 'pause-contract', action: 'pause', value: true, expiresAt: NOW + 5 });
  const expired = expireOperation(state, id, NOW + 5);
  if (!expired.ok) throw new Error(expired.reason);
  assert.equal(executeOperation(expired.state, id, 'executor', NOW + 6).ok, false);
  const cancelled = cancelOperation(state, id, 'executor', NOW + 1);
  if (!cancelled.ok) throw new Error(cancelled.reason);
  assert.equal(executeOperation(cancelled.state, id, 'executor', NOW + 2).ok, false);
  assert.equal(cancelOperation(state, id, 'signer-a', NOW + 1).ok, false);
});

test('executed operation replay is refused and target remains at its single final value', () => {
  const { state, id } = proposal();
  let prepared = approve(state, id, 'signer-a', NOW + 1);
  prepared = approve(prepared, id, 'signer-b', NOW + 2);
  const first = executeOperation(prepared, id, 'executor', NOW + 3);
  if (!first.ok) throw new Error(first.reason);
  const replay = executeOperation(first.state, id, 'executor', NOW + 3);
  assert.equal(replay.ok, false);
  assert.match(replay.reason, /Replay refused/);
  assert.equal(first.state.contracts.find((c) => c.id === 'pause-contract')?.paused, false);
});

test('versioned session round-trips and rejects unsupported or malformed records', () => {
  const state = createDemoSession('persisted', NOW);
  assert.deepEqual(validateDemoSession(JSON.parse(serializeDemoSession(state))), { ok: true, state });
  assert.equal(validateDemoSession({ version: 99, sessionId: 'bad' }).ok, false);
  const malformed = JSON.parse(serializeDemoSession(state)) ;
  malformed.operations = 'not-an-array';
  assert.equal(validateDemoSession(malformed).ok, false);
  const brokenOperation = JSON.parse(serializeDemoSession(state));
  brokenOperation.operations[0].approvals = [null];
  assert.equal(validateDemoSession(brokenOperation).ok, false);
  const brokenPolicy = JSON.parse(serializeDemoSession(state));
  brokenPolicy.policies[0].threshold = 0;
  assert.equal(validateDemoSession(brokenPolicy).ok, false);
  const brokenNonce = JSON.parse(serializeDemoSession(state));
  brokenNonce.nextNonce = 1;
  assert.equal(validateDemoSession(brokenNonce).ok, false);
  const brokenRole = JSON.parse(serializeDemoSession(state));
  brokenRole.signers[0].active = 'yes';
  assert.equal(validateDemoSession(brokenRole).ok, false);
});

test('malformed lifecycle timestamps are rejected before date rendering',()=>{const s=createDemoSession('bad-time',NOW);s.operations[0].executedAt='invalid';assert.equal(validateDemoSession(s).ok,false);s.operations[0].executedAt=1e30;assert.equal(validateDemoSession(s).ok,false);});

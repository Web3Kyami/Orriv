import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approveOperation,
  cancelOperation,
  createDemoSession,
  executeOperation,
  expireOperation,
  getApprovalCount,
  getCandidateSignerKeys,
  getEligibleSignerCount,
  getGovernanceProposalInput,
  getOperationQuorum,
  getRequiredApprovalQuorum,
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
  const duplicateRegisteredKey = JSON.parse(serializeDemoSession(state));
  duplicateRegisteredKey.registeredKeyCatalog.push('Fixture signer A');
  assert.equal(validateDemoSession(duplicateRegisteredKey).ok, false);
  const changedGovernance = JSON.parse(serializeDemoSession(state));
  changedGovernance.currentGovernanceQuorum = 4;
  assert.equal(validateDemoSession(changedGovernance).ok, false);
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

test('protected changes can target application policies and require the stronger current threshold', () => {
  const initial = createDemoSession('policy-targets', NOW);
  const input = getGovernanceProposalInput(initial, 'pause-contract', 'unpause', 3, NOW + 100);
  const proposed = proposeOperation(initial, 'executor', input, NOW);
  assert.equal(proposed.ok, true);
  if (!proposed.ok) return;
  assert.equal(getRequiredApprovalQuorum(proposed.state, proposed.operation.id), 2);
  let state = approve(proposed.state, proposed.operation.id, 'signer-a', NOW + 1);
  const premature = executeOperation(state, proposed.operation.id, 'executor', NOW + 2);
  assert.equal(premature.ok, false);
  state = approve(state, proposed.operation.id, 'signer-b', NOW + 2);
  const executed = executeOperation(state, proposed.operation.id, 'executor', NOW + 3);
  assert.equal(executed.ok, true);
  if (executed.ok) {
    assert.equal(executed.state.policies.find((p) => p.contractId === 'pause-contract' && p.action === 'unpause')?.threshold, 3);
    const reloaded = validateDemoSession(JSON.parse(serializeDemoSession(executed.state)));
    assert.equal(reloaded.ok, true);
    if (reloaded.ok) assert.deepEqual(reloaded.state, executed.state);
  }
  const weakening = proposeOperation(initial, 'executor', getGovernanceProposalInput(initial, 'registry-contract', 'updatePolicy', 1, NOW + 100), NOW);
  assert.equal(weakening.ok, false);
  const staleVersion = proposeOperation(initial, 'executor', { ...input, expectedPolicyVersion: 99 }, NOW);
  assert.equal(staleVersion.ok, false);
  const higherThreshold = structuredClone(initial);
  higherThreshold.policies.find((p) => p.contractId === 'pause-contract' && p.action === 'unpause').threshold = 3;
  const lowerProposal = proposeOperation(higherThreshold, 'executor', getGovernanceProposalInput(higherThreshold, 'pause-contract', 'unpause', 2, NOW + 100), NOW);
  assert.equal(lowerProposal.ok, true);
  if (lowerProposal.ok) {
    assert.equal(getRequiredApprovalQuorum(lowerProposal.state, lowerProposal.operation.id), 3);
    let twoVotes = approve(lowerProposal.state, lowerProposal.operation.id, 'signer-a', NOW + 1);
    twoVotes = approve(twoVotes, lowerProposal.operation.id, 'signer-b', NOW + 2);
    assert.equal(executeOperation(twoVotes, lowerProposal.operation.id, 'executor', NOW + 3).ok, false);
  }
});

test('only the explicit registered Signer D candidate can be added through two approvals and executor', () => {
  const initial = createDemoSession('add-signer', NOW);
  assert.equal(getEligibleSignerCount(initial), 3);
  assert.deepEqual(getCandidateSignerKeys(initial), [{ role: 'signer-d', label: 'Signer D', publicKeyFingerprint: 'Fixture signer D' }]);
  const rejected = proposeOperation(initial, 'executor', { contractId: 'registry-contract', action: 'addSigner', signerRole: 'signer-d', signerName: '  ', expiresAt: NOW + 100 }, NOW);
  assert.equal(rejected.ok, false);
  const duplicateName = proposeOperation(initial, 'executor', { contractId: 'registry-contract', action: 'addSigner', signerRole: 'signer-d', signerName: 'Signer A', expiresAt: NOW + 100 }, NOW);
  assert.equal(duplicateName.ok, false);
  const proposalResult = proposeOperation(initial, 'executor', { contractId: 'registry-contract', action: 'addSigner', signerRole: 'signer-d', signerName: 'Research signer', expiresAt: NOW + 100 }, NOW);
  assert.equal(proposalResult.ok, true);
  if (!proposalResult.ok) return;
  assert.equal(executeOperation(proposalResult.state, proposalResult.operation.id, 'executor', NOW + 1).ok, false);
  let approved = approve(proposalResult.state, proposalResult.operation.id, 'signer-a', NOW + 1);
  approved = approve(approved, proposalResult.operation.id, 'signer-b', NOW + 2);
  const result = executeOperation(approved, proposalResult.operation.id, 'executor', NOW + 3);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(getEligibleSignerCount(result.state), 4);
    assert.deepEqual(getCandidateSignerKeys(result.state), []);
    assert.equal(result.state.signers.filter((s) => s.publicKeyFingerprint === 'Fixture signer D').length, 1);
    assert.equal(result.state.signers.find((s) => s.role === 'signer-d')?.label, 'Research signer');
    assert.equal(proposeOperation(result.state, 'executor', { contractId: 'registry-contract', action: 'addSigner', signerRole: 'signer-d', signerName: 'Duplicate D', expiresAt: NOW + 100 }, NOW + 4).ok, false);
    assert.equal(result.state.operations[0].status, 'executed');
    const reloaded = validateDemoSession(JSON.parse(serializeDemoSession(result.state)));
    assert.equal(reloaded.ok, true);
    if (reloaded.ok) assert.deepEqual(reloaded.state, result.state);
  }
});

test('protected signer change can restore a revoked registered record without adding another identity', () => {
  const initial = createDemoSession('restore-signer', NOW);
  const revoke = proposeOperation(initial, 'executor', { contractId: 'registry-contract', action: 'revokeSigner', signerRole: 'signer-c', expiresAt: NOW + 100 }, NOW);
  assert.equal(revoke.ok, true);
  if (!revoke.ok) return;
  let votes = approve(revoke.state, revoke.operation.id, 'signer-a', NOW + 1);
  votes = approve(votes, revoke.operation.id, 'signer-b', NOW + 2);
  const revoked = executeOperation(votes, revoke.operation.id, 'executor', NOW + 3);
  assert.equal(revoked.ok, true);
  if (!revoked.ok) return;
  assert.equal(getEligibleSignerCount(revoked.state), 2);
  assert.deepEqual(getCandidateSignerKeys(revoked.state), [
    { role: 'signer-c', label: 'Signer C', publicKeyFingerprint: 'Fixture signer C' },
    { role: 'signer-d', label: 'Signer D', publicKeyFingerprint: 'Fixture signer D' },
  ]);
  const restore = proposeOperation(revoked.state, 'executor', { contractId: 'registry-contract', action: 'addSigner', signerRole: 'signer-c', signerName: 'Signer C', expiresAt: NOW + 100 }, NOW + 4);
  assert.equal(restore.ok, true);
  if (!restore.ok) return;
  assert.equal(restore.operation.currentValue, 'Fixture signer C');
  let restoreVotes = approve(restore.state, restore.operation.id, 'signer-a', NOW + 5);
  restoreVotes = approve(restoreVotes, restore.operation.id, 'signer-b', NOW + 6);
  const restored = executeOperation(restoreVotes, restore.operation.id, 'executor', NOW + 7);
  assert.equal(restored.ok, true);
  if (!restored.ok) return;
  assert.equal(getEligibleSignerCount(restored.state), 3);
  assert.equal(restored.state.signers.length, initial.signers.length);
  assert.equal(restored.state.signers.filter((signer) => signer.publicKeyFingerprint === 'Fixture signer C').length, 1);
  assert.equal(restored.state.signers.find((signer) => signer.role === 'signer-c')?.active, true);
  assert.deepEqual(getCandidateSignerKeys(restored.state), [{ role: 'signer-d', label: 'Signer D', publicKeyFingerprint: 'Fixture signer D' }]);
  const reloaded = validateDemoSession(JSON.parse(serializeDemoSession(restored.state)));
  assert.equal(reloaded.ok, true);
  if (reloaded.ok) assert.deepEqual(reloaded.state, restored.state);
});

test('legacy v1 sessions migrate atomically while retaining pending approvals and history', () => {
  const current = createDemoSession('legacy-v1', NOW);
  const legacy = JSON.parse(serializeDemoSession(current));
  delete legacy.registeredKeyCatalog;
  delete legacy.currentGovernanceQuorum;
  for (const op of legacy.operations) {
    delete op.requiredQuorum;
    for (const approval of op.approvals) delete approval.actionSnapshot.requiredQuorum;
  }
  const migrated = validateDemoSession(legacy);
  assert.equal(legacy.operations[0].status, 'pending');
  assert.equal(legacy.operations[0].requiredQuorum, undefined);
  assert.equal(migrated.ok, true);
  if (migrated.ok) {
    assert.deepEqual(migrated.state.contracts, current.contracts);
    assert.equal(migrated.state.operations[0].status, 'pending');
    assert.equal(migrated.state.operations[0].invalidatedAt, undefined);
    assert.deepEqual(migrated.state.operations[0].activity, current.operations[0].activity);
    assert.equal(migrated.state.operations[0].approvals.length, 1);
    assert.equal(migrated.state.operations[1].status, 'pending');
    assert.equal(migrated.state.operations[2].status, 'pending');
    assert.equal(validateDemoSession(JSON.parse(serializeDemoSession(migrated.state))).ok, true);
  }
});

test('raising governance quorum persists across future policy, signer addition and revocation proposals', () => {
  const initial = createDemoSession('governance-upgrade', NOW);
  const raise = proposeOperation(initial, 'executor', getGovernanceProposalInput(initial, 'registry-contract', 'updatePolicy', 3, NOW + 100), NOW);
  assert.equal(raise.ok, true);
  if (!raise.ok) return;
  let state = approve(raise.state, raise.operation.id, 'signer-a', NOW + 1);
  state = approve(state, raise.operation.id, 'signer-b', NOW + 2);
  const raised = executeOperation(state, raise.operation.id, 'executor', NOW + 3);
  assert.equal(raised.ok, true);
  if (!raised.ok) return;
  state = raised.state;
  assert.equal(state.currentGovernanceQuorum, 3);
  assert.equal(getOperationQuorum(state, raise.operation.id)?.required, 2);
  const policy = proposeOperation(state, 'executor', getGovernanceProposalInput(state, 'pause-contract', 'pause', 2, NOW + 100), NOW + 4);
  assert.equal(policy.ok, true);
  if (!policy.ok) return;
  assert.equal(policy.operation.requiredQuorum, 3);
  const addition = proposeOperation(state, 'executor', { contractId: 'registry-contract', action: 'addSigner', signerRole: 'signer-d', signerName: 'New signer', expiresAt: NOW + 100 }, NOW + 4);
  assert.equal(addition.ok, true);
  if (!addition.ok) return;
  assert.equal(addition.operation.requiredQuorum, 3);
  let addState = approve(addition.state, addition.operation.id, 'signer-a', NOW + 5);
  addState = approve(addState, addition.operation.id, 'signer-b', NOW + 6);
  addState = approve(addState, addition.operation.id, 'signer-c', NOW + 7);
  const added = executeOperation(addState, addition.operation.id, 'executor', NOW + 8);
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.equal(added.state.currentGovernanceQuorum, 3);
  assert.equal(validateDemoSession(JSON.parse(serializeDemoSession(added.state))).ok, true);
  const revocation = proposeOperation(added.state, 'executor', { contractId: 'registry-contract', action: 'revokeSigner', signerRole: 'signer-d', expiresAt: NOW + 100 }, NOW + 9);
  assert.equal(revocation.ok, true);
  if (revocation.ok) assert.equal(revocation.operation.requiredQuorum, 3);
  const lower = proposeOperation(added.state, 'executor', getGovernanceProposalInput(added.state, 'registry-contract', 'updatePolicy', 2, NOW + 100), NOW + 10);
  assert.equal(lower.ok, true);
  if (!lower.ok) return;
  assert.equal(lower.operation.requiredQuorum, 3);
  let lowerVotes = approve(lower.state, lower.operation.id, 'signer-a', NOW + 11);
  lowerVotes = approve(lowerVotes, lower.operation.id, 'signer-b', NOW + 12);
  assert.equal(executeOperation(lowerVotes, lower.operation.id, 'executor', NOW + 13).ok, false);
  lowerVotes = approve(lowerVotes, lower.operation.id, 'signer-c', NOW + 13);
  const lowered = executeOperation(lowerVotes, lower.operation.id, 'executor', NOW + 14);
  assert.equal(lowered.ok, true);
  if (lowered.ok) {
    assert.equal(lowered.state.currentGovernanceQuorum, 2);
    assert.equal(validateDemoSession(JSON.parse(serializeDemoSession(lowered.state))).ok, true);
  }
});

test('reloading retains valid four-signer history after policy is lowered and Signer D is revoked', () => {
  let state = createDemoSession('history-capacity', NOW);
  const raiseGovernance = proposeOperation(state, 'executor', getGovernanceProposalInput(state, 'registry-contract', 'updatePolicy', 3, NOW + 100), NOW);
  assert.equal(raiseGovernance.ok, true);
  if (!raiseGovernance.ok) return;
  state = approve(raiseGovernance.state, raiseGovernance.operation.id, 'signer-a', NOW + 1);
  state = approve(state, raiseGovernance.operation.id, 'signer-b', NOW + 2);
  const raised = executeOperation(state, raiseGovernance.operation.id, 'executor', NOW + 3);
  assert.equal(raised.ok, true);
  if (!raised.ok) return;

  const add = proposeOperation(raised.state, 'executor', { contractId: 'registry-contract', action: 'addSigner', signerRole: 'signer-d', signerName: 'Fourth signer', expiresAt: NOW + 100 }, NOW + 4);
  assert.equal(add.ok, true);
  if (!add.ok) return;
  let addVotes = approve(add.state, add.operation.id, 'signer-a', NOW + 5);
  addVotes = approve(addVotes, add.operation.id, 'signer-b', NOW + 6);
  addVotes = approve(addVotes, add.operation.id, 'signer-c', NOW + 7);
  const added = executeOperation(addVotes, add.operation.id, 'executor', NOW + 8);
  assert.equal(added.ok, true);
  if (!added.ok) return;

  const raisePolicy = proposeOperation(added.state, 'executor', getGovernanceProposalInput(added.state, 'pause-contract', 'pause', 4, NOW + 100), NOW + 9);
  assert.equal(raisePolicy.ok, true);
  if (!raisePolicy.ok) return;
  let policyVotes = approve(raisePolicy.state, raisePolicy.operation.id, 'signer-a', NOW + 10);
  policyVotes = approve(policyVotes, raisePolicy.operation.id, 'signer-b', NOW + 11);
  policyVotes = approve(policyVotes, raisePolicy.operation.id, 'signer-c', NOW + 12);
  const policyRaised = executeOperation(policyVotes, raisePolicy.operation.id, 'executor', NOW + 13);
  assert.equal(policyRaised.ok, true);
  if (!policyRaised.ok) return;

  const action = proposeOperation(policyRaised.state, 'executor', { contractId: 'pause-contract', action: 'pause', value: true, expiresAt: NOW + 100 }, NOW + 14);
  assert.equal(action.ok, true);
  if (!action.ok) return;
  assert.equal(action.operation.requiredQuorum, 4);
  let actionVotes = approve(action.state, action.operation.id, 'signer-a', NOW + 15);
  actionVotes = approve(actionVotes, action.operation.id, 'signer-b', NOW + 16);
  actionVotes = approve(actionVotes, action.operation.id, 'signer-c', NOW + 17);
  actionVotes = approve(actionVotes, action.operation.id, 'signer-d', NOW + 18);
  const actionDone = executeOperation(actionVotes, action.operation.id, 'executor', NOW + 19);
  assert.equal(actionDone.ok, true);
  if (!actionDone.ok) return;

  const lowerPolicy = proposeOperation(actionDone.state, 'executor', getGovernanceProposalInput(actionDone.state, 'pause-contract', 'pause', 3, NOW + 100), NOW + 20);
  assert.equal(lowerPolicy.ok, true);
  if (!lowerPolicy.ok) return;
  assert.equal(lowerPolicy.operation.requiredQuorum, 4);
  let lowerVotes = approve(lowerPolicy.state, lowerPolicy.operation.id, 'signer-a', NOW + 21);
  lowerVotes = approve(lowerVotes, lowerPolicy.operation.id, 'signer-b', NOW + 22);
  lowerVotes = approve(lowerVotes, lowerPolicy.operation.id, 'signer-c', NOW + 23);
  lowerVotes = approve(lowerVotes, lowerPolicy.operation.id, 'signer-d', NOW + 24);
  const policyLowered = executeOperation(lowerVotes, lowerPolicy.operation.id, 'executor', NOW + 25);
  assert.equal(policyLowered.ok, true);
  if (!policyLowered.ok) return;

  const revoke = proposeOperation(policyLowered.state, 'executor', { contractId: 'registry-contract', action: 'revokeSigner', signerRole: 'signer-d', expiresAt: NOW + 100 }, NOW + 26);
  assert.equal(revoke.ok, true);
  if (!revoke.ok) return;
  let revokeVotes = approve(revoke.state, revoke.operation.id, 'signer-a', NOW + 27);
  revokeVotes = approve(revokeVotes, revoke.operation.id, 'signer-b', NOW + 28);
  revokeVotes = approve(revokeVotes, revoke.operation.id, 'signer-c', NOW + 29);
  const revoked = executeOperation(revokeVotes, revoke.operation.id, 'executor', NOW + 30);
  assert.equal(revoked.ok, true);
  if (!revoked.ok) return;
  assert.equal(getEligibleSignerCount(revoked.state), 3);
  assert.equal(revoked.state.operations.find((op) => op.id === action.operation.id)?.requiredQuorum, 4);
  assert.equal(revoked.state.operations.find((op) => op.id === lowerPolicy.operation.id)?.requestedValue, 3);
  const reloaded = validateDemoSession(JSON.parse(serializeDemoSession(revoked.state)));
  assert.equal(reloaded.ok, true);
  if (reloaded.ok) assert.deepEqual(reloaded.state, revoked.state);
});

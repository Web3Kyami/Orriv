/** Pure deterministic simulation state. It has no wallet, RPC, signing, or persistence side effects. */
export type DemoRole = 'executor' | 'signer-a' | 'signer-b' | 'signer-c' | 'signer-d';
export type ContractId = 'registry-contract' | 'pause-contract';
export type DemoAction = 'pause' | 'unpause' | 'setRegistryEnabled' | 'updatePolicy' | 'revokeSigner' | 'addSigner';
export type OperationStatus = 'pending' | 'executed' | 'cancelled' | 'expired' | 'stale';

export interface DemoContract {
  id: ContractId;
  name: string;
  paused: boolean;
  registryEnabled: boolean;
  policyVersion: number;
}
export interface DemoSigner {
  id: DemoRole;
  role: DemoRole;
  label: string;
  publicKeyFingerprint: string;
  active: boolean;
}
export interface DemoPolicy {
  contractId: ContractId;
  action: DemoAction;
  threshold: number;
  version: number;
}
export interface DemoApproval {
  role: Exclude<DemoRole, 'executor'>;
  at: number;
  actionSnapshot: { contractId: ContractId; action: DemoAction; policyAction?: DemoAction; signerRole?: Exclude<DemoRole, 'executor'>; signerName?: string; requiredQuorum: number; currentValue: boolean | number | string; requestedValue: boolean | number | string; policyVersion: number; nonce: number; expiresAt: number };
}
export interface DemoOperation {
  id: string;
  title: string;
  contractId: ContractId;
  action: DemoAction;
  currentValue: boolean | number | string;
  requestedValue: boolean | number | string;
  policyAction?: DemoAction;
  signerRole?: Exclude<DemoRole, 'executor'>;
  signerName?: string;
  requiredQuorum: number;
  policyVersion: number;
  nonce: number;
  expiresAt: number;
  createdAt: number;
  executedAt?: number;
  cancelledAt?: number;
  invalidatedAt?: number;
  proposer: DemoRole;
  approvals: DemoApproval[];
  status: OperationStatus;
  activity: string[];
}
export interface DemoSession {
  version: 1;
  sessionId: string;
  createdAt: number;
  contracts: DemoContract[];
  signers: DemoSigner[];
  registeredKeyCatalog: string[];
  currentGovernanceQuorum: number;
  policies: DemoPolicy[];
  operations: DemoOperation[];
  nextNonce: number;
}
export interface ProposalInput {
  contractId: ContractId;
  action: DemoAction;
  value?: boolean | number;
  policyAction?: DemoAction;
  signerRole?: Exclude<DemoRole, 'executor'>;
  signerName?: string;
  expectedPolicyVersion?: number;
  expectedGovernanceQuorum?: number;
  expiresAt: number;
}
export type TransitionResult<T = void> =
  | ({ ok: true; state: DemoSession } & (T extends void ? Record<never, never> : T))
  | { ok: false; state: DemoSession; reason: string };
export type ValidationResult = { ok: true; state: DemoSession } | { ok: false; reason: string };

const signerRoles = ['signer-a', 'signer-b', 'signer-c', 'signer-d'] as const;
const GOVERNANCE_QUORUM = 2;
const SIGNER_D_KEY = 'Fixture signer D';
const fixtureSignerKey = (role: Exclude<DemoRole, 'executor'>): string => `Fixture signer ${role.slice(-1).toUpperCase()}`;
const titleFor = (action: DemoAction, contract: DemoContract, value: boolean | number | string) => {
  if (action === 'pause') return `Pause ${contract.name}`;
  if (action === 'unpause') return `Unpause ${contract.name}`;
  if (action === 'setRegistryEnabled') return `${value ? 'Enable' : 'Disable'} ${contract.name} registry`;
  if (action === 'revokeSigner') return `Revoke ${String(value)} signer`;
  if (action === 'addSigner') return `Add ${String(value)} signer`;
  return `Update ${contract.name} policy`;
};
const contractFor = (state: DemoSession, id: ContractId) => state.contracts.find((item) => item.id === id);
const policyFor = (state: DemoSession, contractId: ContractId, action: DemoAction) => state.policies.find((item) => item.contractId === contractId && item.action === action);
const approvalAction = (action: DemoAction): DemoAction => action === 'revokeSigner' || action === 'addSigner' ? 'updatePolicy' : action;
const authorizationPolicy = (state: DemoSession, contractId: ContractId, action: DemoAction) => policyFor(state, action === 'updatePolicy' || action === 'revokeSigner' || action === 'addSigner' ? 'registry-contract' : contractId, approvalAction(action));
const currentRequiredQuorum = (state: DemoSession, op: Pick<DemoOperation, 'contractId' | 'action' | 'policyAction'>): number | undefined => {
  if (op.action === 'updatePolicy') {
    const affected = op.policyAction ? policyFor(state, op.contractId, op.policyAction) : undefined;
    return affected ? Math.max(state.currentGovernanceQuorum, affected.threshold) : undefined;
  }
  if (op.action === 'addSigner' || op.action === 'revokeSigner') return state.currentGovernanceQuorum;
  return authorizationPolicy(state, op.contractId, op.action)?.threshold;
};
const actionValue = (state: DemoSession, contract: DemoContract, action: DemoAction, policyAction?: DemoAction): boolean | number => action === 'pause' || action === 'unpause' ? contract.paused : action === 'setRegistryEnabled' ? contract.registryEnabled : state.policies.find((policy) => policy.contractId === contract.id && policy.action === (policyAction ?? 'pause'))?.threshold ?? 1;
const clone = (state: DemoSession): DemoSession => structuredClone(state);
const withActivity = (op: DemoOperation, line: string) => ({ ...op, activity: [...op.activity, line] });

export function createDemoSession(sessionId: string, now: number): DemoSession {
  const state: DemoSession = {
    version: 1,
    sessionId,
    createdAt: now,
    contracts: [
      { id: 'registry-contract', name: 'Registry contract', paused: false, registryEnabled: true, policyVersion: 1 },
      { id: 'pause-contract', name: 'Application contract', paused: true, registryEnabled: true, policyVersion: 1 },
    ],
    signers: [
      { id: 'signer-a', role: 'signer-a', label: 'Signer A', publicKeyFingerprint: 'Fixture signer A', active: true },
      { id: 'signer-b', role: 'signer-b', label: 'Signer B', publicKeyFingerprint: 'Fixture signer B', active: true },
      { id: 'signer-c', role: 'signer-c', label: 'Signer C', publicKeyFingerprint: 'Fixture signer C', active: true },
      { id: 'executor', role: 'executor', label: 'Execution account', publicKeyFingerprint: 'Fixture execution account', active: true },
    ],
    registeredKeyCatalog: ['Fixture signer A', 'Fixture signer B', 'Fixture signer C', SIGNER_D_KEY, 'Fixture execution account'],
    currentGovernanceQuorum: GOVERNANCE_QUORUM,
    policies: [
      { contractId: 'pause-contract', action: 'pause', threshold: 1, version: 1 },
      { contractId: 'pause-contract', action: 'unpause', threshold: 2, version: 1 },
      { contractId: 'registry-contract', action: 'pause', threshold: 1, version: 1 },
      { contractId: 'registry-contract', action: 'updatePolicy', threshold: 2, version: 1 },
    ],
    operations: [],
    nextNonce: 4,
  };
  const seed = [
    { contractId: 'pause-contract' as const, action: 'unpause' as const, value: false, threshold: 2, title: 'Unpause Application contract', approval: 'signer-a' as const },
    { contractId: 'registry-contract' as const, action: 'pause' as const, value: true, threshold: 1, title: 'Pause Registry contract', approval: 'signer-a' as const },
    { contractId: 'registry-contract' as const, action: 'updatePolicy' as const, policyAction: 'pause' as const, value: 2, threshold: 2, title: 'Update Registry contract policy' },
  ];
  state.operations = seed.map((item, index) => ({
    id: `demo-op-${index + 1}`, title: item.title, contractId: item.contractId, action: item.action,
    ...(item.action === 'updatePolicy' ? { policyAction: item.policyAction } : {}),
    currentValue: actionValue(state, contractFor(state, item.contractId)!, item.action) as boolean | number,
    requestedValue: item.value, requiredQuorum: item.threshold, policyVersion: 1, nonce: index + 1, expiresAt: now + 86_400,
    createdAt: now, proposer: 'executor', approvals: item.approval ? [{ role: item.approval, at: now, actionSnapshot: { contractId: item.contractId, action: item.action, requiredQuorum: item.threshold, currentValue: actionValue(state, contractFor(state, item.contractId)!, item.action), requestedValue: item.value, policyVersion: 1, nonce: index + 1, expiresAt: now + 86_400 } }] : [], status: 'pending', activity: item.approval ? ['Proposal created', `${item.approval} approved`] : ['Proposal created'],
  }));
  return state;
}

export function proposeOperation(state: DemoSession, actor: DemoRole, input: ProposalInput, now: number): TransitionResult<{ operation: DemoOperation }> {
  if (actor !== 'executor' && (!signerRoles.includes(actor) || !state.signers.some((signer) => signer.role === actor && signer.active))) return { ok: false, state, reason: 'An active registered demo role is required to propose.' };
  const contract = contractFor(state, input.contractId);
  const policy = authorizationPolicy(state, input.contractId, input.action);
  if (!contract || !policy) return { ok: false, state, reason: 'This action is not supported for the selected contract.' };
  const affectedPolicy = input.action === 'updatePolicy' && input.policyAction ? policyFor(state, input.contractId, input.policyAction) : undefined;
  if (input.action === 'updatePolicy' && !affectedPolicy) return { ok: false, state, reason: 'Choose an existing policy for this contract.' };
  if (input.expectedPolicyVersion !== undefined && input.expectedPolicyVersion !== (affectedPolicy ?? policy).version) return { ok: false, state, reason: 'The selected policy changed. Review the current policy and try again.' };
  if (input.expectedGovernanceQuorum !== undefined && input.expectedGovernanceQuorum !== (state.currentGovernanceQuorum ?? GOVERNANCE_QUORUM)) return { ok: false, state, reason: 'The governance requirement changed. Review it and try again.' };
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= now) return { ok: false, state, reason: 'Expiry must be in the future.' };
  if (input.action === 'updatePolicy' && (!input.policyAction || !policyFor(state, input.contractId, input.policyAction) || !Number.isInteger(input.value) || Number(input.value) < 1 || Number(input.value) > getEligibleSignerCount(state))) return { ok: false, state, reason: 'Choose an existing policy and a reachable threshold.' };
  if (input.action === 'updatePolicy' && input.policyAction === 'updatePolicy' && Number(input.value) < GOVERNANCE_QUORUM) return { ok: false, state, reason: 'Governance policy cannot be weakened below its protected quorum.' };
  if (input.action === 'revokeSigner' && (!input.signerRole || !state.signers.some((signer) => signer.role === input.signerRole && signer.active))) return { ok: false, state, reason: 'Select an active signer record.' };
  const addTarget = input.action === 'addSigner' && input.signerRole ? state.signers.find((signer) => signer.role === input.signerRole) : undefined;
  const addKey = input.action === 'addSigner' && input.signerRole ? addTarget?.publicKeyFingerprint ?? fixtureSignerKey(input.signerRole) : undefined;
  if (input.action === 'addSigner' && (input.signerRole === undefined || typeof input.signerName !== 'string' || !input.signerName.trim() || input.signerName.trim().length > 64 || addTarget?.active || !state.registeredKeyCatalog.includes(addKey!) || !addTarget && input.signerRole !== 'signer-d')) return { ok: false, state, reason: 'Choose an inactive registered signer and enter a name of 1 to 64 characters.' };
  if (input.action === 'addSigner' && state.signers.some((signer) => signer.role !== input.signerRole && signer.label.trim().toLowerCase() === input.signerName!.trim().toLowerCase())) return { ok: false, state, reason: 'That signer name is already in use.' };
  if (input.action === 'revokeSigner' && state.policies.some((item) => item.threshold > state.signers.filter((signer) => signer.active && signer.role !== 'executor' && signer.role !== input.signerRole).length)) return { ok: false, state, reason: 'Revoking this signer would make a policy unreachable.' };
  const requestedValue = input.action === 'revokeSigner' || input.action === 'addSigner' ? input.signerRole : input.value ?? (input.action === 'pause' ? true : input.action === 'unpause' ? false : undefined);
  if (requestedValue === undefined) return { ok: false, state, reason: 'A requested value is required.' };
  const operation: DemoOperation = {
    id: `demo-op-${state.nextNonce}`, title: input.action === 'addSigner' ? `Add ${input.signerName!.trim()} signer` : titleFor(input.action, contract, requestedValue), contractId: input.contractId,
    action: input.action, ...(input.action === 'updatePolicy' ? { policyAction: input.policyAction } : {}), ...(input.action === 'revokeSigner' || input.action === 'addSigner' ? { signerRole: input.signerRole! } : {}), ...(input.action === 'addSigner' ? { signerName: input.signerName!.trim() } : {}),
    currentValue: input.action === 'revokeSigner' || input.action === 'addSigner' ? state.signers.find((signer) => signer.role === input.signerRole)?.publicKeyFingerprint ?? addKey! : actionValue(state, contract, input.action, input.policyAction), requestedValue,
    requiredQuorum: input.action === 'updatePolicy' ? Math.max(state.currentGovernanceQuorum, policyFor(state, input.contractId, input.policyAction!)!.threshold) : input.action === 'addSigner' || input.action === 'revokeSigner' ? state.currentGovernanceQuorum : policy.threshold,
    policyVersion: contract.policyVersion, nonce: state.nextNonce, expiresAt: input.expiresAt, createdAt: now,
    proposer: actor, approvals: [], status: 'pending', activity: ['Proposal created'],
  };
  const next = clone(state); next.nextNonce += 1; next.operations.unshift(operation);
  return { ok: true, state: next, operation };
}

export function approveOperation(state: DemoSession, operationId: string, actor: DemoRole, now: number): TransitionResult {
  const op = state.operations.find((item) => item.id === operationId);
  if (!op || op.status !== 'pending') return { ok: false, state, reason: 'This operation is no longer awaiting approval.' };
  if (actor === 'executor' || !signerRoles.includes(actor)) return { ok: false, state, reason: 'A signer role is required to approve.' };
  if (!state.signers.some((signer) => signer.role === actor && signer.active)) return { ok: false, state, reason: 'This signer record is inactive.' };
  if (op.proposer === actor || op.approvals.some((approval) => approval.role === actor)) return { ok: false, state, reason: 'An independent signer has already acted on this operation.' };
  if (now >= op.expiresAt) return { ok: false, state, reason: 'This operation has expired.' };
  const policy = authorizationPolicy(state, op.contractId, op.action);
  const currentContract = contractFor(state, op.contractId);
  if (!policy || !currentContract || currentContract.policyVersion !== op.policyVersion || currentRequiredQuorum(state, op) !== op.requiredQuorum) return { ok: false, state, reason: 'The policy changed; this operation is stale.' };
  const next = clone(state); const target = next.operations.find((item) => item.id === operationId)!;
  target.approvals.push({ role: actor, at: now, actionSnapshot: { contractId: target.contractId, action: target.action, ...(target.policyAction ? { policyAction: target.policyAction } : {}), ...(target.signerRole ? { signerRole: target.signerRole } : {}), ...(target.signerName ? { signerName: target.signerName } : {}), requiredQuorum: target.requiredQuorum, currentValue: target.currentValue, requestedValue: target.requestedValue, policyVersion: target.policyVersion, nonce: target.nonce, expiresAt: target.expiresAt } }); target.activity.push(`${actor} approved`);
  return { ok: true, state: next };
}

export function executeOperation(state: DemoSession, operationId: string, actor: DemoRole, now: number): TransitionResult {
  const op = state.operations.find((item) => item.id === operationId);
  if (!op) return { ok: false, state, reason: 'Operation not found.' };
  if (op.status !== 'pending') return { ok: false, state, reason: op.status === 'executed' ? 'Replay refused.' : 'This operation is no longer executable.' };
  if (actor !== 'executor') return { ok: false, state, reason: 'The execution account is required.' };
  if (now >= op.expiresAt) return { ok: false, state, reason: 'This operation has expired.' };
  const policy = authorizationPolicy(state, op.contractId, op.action);
  const currentContract = contractFor(state, op.contractId);
  if (!policy || !currentContract || currentContract.policyVersion !== op.policyVersion || currentRequiredQuorum(state, op) !== op.requiredQuorum) return { ok: false, state, reason: 'The policy changed; this operation is stale.' };
  const validApprovals = op.approvals.filter((approval) => state.signers.some((signer) => signer.role === approval.role && signer.active));
  if (validApprovals.length < op.requiredQuorum) return { ok: false, state, reason: 'Independent approval quorum is not met.' };
  if (op.approvals.some((approval) => !sameActionSnapshot(approval.actionSnapshot, op))) return { ok: false, state, reason: 'Action does not match approvals.' };
  const next = clone(state); const contract = contractFor(next, op.contractId)!;
  if (op.action === 'pause' || op.action === 'unpause') contract.paused = Boolean(op.requestedValue);
  else if (op.action === 'setRegistryEnabled') contract.registryEnabled = Boolean(op.requestedValue);
  else if (op.action === 'updatePolicy') {
    const governed = next.policies.find((item) => item.contractId === op.contractId && item.action === op.policyAction);
    if (!governed) return { ok: false, state, reason: 'The policy target is unavailable.' };
    const remainingSigners = next.signers.filter((signer) => signer.active && signer.role !== 'executor').length;
    if (Number(op.requestedValue) < 1 || Number(op.requestedValue) > remainingSigners) return { ok: false, state, reason: 'Policy threshold would make the signer set unreachable.' };
    if (Number(op.requestedValue) < (op.policyAction === 'updatePolicy' ? GOVERNANCE_QUORUM : 1)) return { ok: false, state, reason: 'Governance policy cannot be weakened below the protected floor.' };
    governed.threshold = Number(op.requestedValue);
    if (op.contractId === 'registry-contract' && op.policyAction === 'updatePolicy') next.currentGovernanceQuorum = governed.threshold;
    for (const changed of next.contracts) changed.policyVersion += 1;
    for (const item of next.policies) item.version = contractFor(next, item.contractId)!.policyVersion;
    next.operations = next.operations.map((item) => item.id !== operationId && item.status === 'pending' ? withActivity({ ...item, status: 'stale', invalidatedAt: now }, 'Policy changed; approvals invalidated') : item);
  } else if (op.action === 'revokeSigner') {
    const target = next.signers.find((signer) => signer.role === op.signerRole);
    if (!target || !target.active) return { ok: false, state, reason: 'The selected signer record is no longer active.' };
    const remaining = next.signers.filter((signer) => signer.active && signer.role !== 'executor' && signer.role !== op.signerRole).length;
    if (next.policies.some((item) => item.threshold > remaining)) return { ok: false, state, reason: 'Revoking this signer would make a policy unreachable.' };
    target.active = false;
    for (const changed of next.contracts) changed.policyVersion += 1;
    for (const item of next.policies) item.version = contractFor(next, item.contractId)!.policyVersion;
    next.operations = next.operations.map((item) => item.id !== operationId && item.status === 'pending' ? withActivity({ ...item, status: 'stale', invalidatedAt: now }, 'Signer changed; approvals invalidated') : item);
  } else if (op.action === 'addSigner') {
    const candidate = op.signerRole ? next.signers.find((signer) => signer.role === op.signerRole) : undefined;
    const registeredKey = op.signerRole ? fixtureSignerKey(op.signerRole) : undefined;
    if (!op.signerRole || !op.signerName?.trim() || op.signerName.trim().length > 64 || candidate?.active || next.signers.some((signer) => signer.role !== op.signerRole && signer.label.trim().toLowerCase() === op.signerName!.trim().toLowerCase()) || op.currentValue !== (candidate?.publicKeyFingerprint ?? registeredKey) || !next.registeredKeyCatalog.includes(op.currentValue as string) || !candidate && op.signerRole !== 'signer-d') return { ok: false, state, reason: 'The registered signer candidate is unavailable.' };
    if (candidate) {
      candidate.active = true;
      candidate.label = op.signerName.trim();
    } else {
      next.signers.push({ id: op.signerRole, role: op.signerRole, label: op.signerName.trim(), publicKeyFingerprint: registeredKey!, active: true });
    }
    for (const changed of next.contracts) changed.policyVersion += 1;
    for (const item of next.policies) item.version = contractFor(next, item.contractId)!.policyVersion;
    next.operations = next.operations.map((item) => item.id !== operationId && item.status === 'pending' ? withActivity({ ...item, status: 'stale', invalidatedAt: now }, 'Signer set changed; approvals invalidated') : item);
  }
  const done = next.operations.find((item) => item.id === operationId)!; done.status = 'executed'; done.executedAt = now; done.activity.push('Operation executed');
  return { ok: true, state: next };
}

function sameActionSnapshot(snapshot: DemoApproval['actionSnapshot'], op: DemoOperation): boolean {
  return snapshot.contractId === op.contractId && snapshot.action === op.action && snapshot.policyAction === op.policyAction && snapshot.signerRole === op.signerRole && snapshot.signerName === op.signerName && snapshot.requiredQuorum === op.requiredQuorum && snapshot.currentValue === op.currentValue && snapshot.requestedValue === op.requestedValue && snapshot.policyVersion === op.policyVersion && snapshot.nonce === op.nonce && snapshot.expiresAt === op.expiresAt;
}

export function cancelOperation(state: DemoSession, operationId: string, actor: DemoRole, now: number): TransitionResult {
  const op = state.operations.find((item) => item.id === operationId);
  if (!op || op.status !== 'pending') return { ok: false, state, reason: 'This operation cannot be cancelled.' };
  if (actor !== op.proposer) return { ok: false, state, reason: 'Only the proposer may cancel this operation in the simulation.' };
  const next = clone(state); const target = next.operations.find((item) => item.id === operationId)!;
  target.status = 'cancelled'; target.cancelledAt = now; target.activity.push(`Cancelled at ${now}`);
  return { ok: true, state: next };
}

export function expireOperation(state: DemoSession, operationId: string, now: number): TransitionResult {
  const op = state.operations.find((item) => item.id === operationId);
  if (!op || op.status !== 'pending' || now < op.expiresAt) return { ok: false, state, reason: 'Operation is not expired.' };
  const next = clone(state); const target = next.operations.find((item) => item.id === operationId)!;
  target.status = 'expired'; target.activity.push('Expired');
  return { ok: true, state: next };
}

export function serializeDemoSession(state: DemoSession): string { return JSON.stringify(state); }
export function getApprovalCount(state: DemoSession, role: Exclude<DemoRole, 'executor'>): number {
  return state.operations.reduce((count, operation) => count + operation.approvals.filter((approval) => approval.role === role).length, 0);
}
export function getOperationQuorum(state: DemoSession, operationId: string): { approvals: number; required: number; met: boolean } | undefined {
  const operation = state.operations.find((item) => item.id === operationId);
  if (!operation) return undefined;
  const required = operation.requiredQuorum;
  if (required === undefined) return undefined;
  const approvals = operation.approvals.filter((approval) => state.signers.some((signer) => signer.role === approval.role && signer.active)).length;
  return { approvals: operation.approvals.length, required, met: (operation.status === 'pending' || operation.status === 'executed') && approvals >= required };
}
export const getRequiredApprovalQuorum = (state: DemoSession, operationId: string): number | undefined => getOperationQuorum(state, operationId)?.required;
export const getEligibleSignerCount = (state: DemoSession): number => state.signers.filter((signer) => signer.active && signer.role !== 'executor').length;
export function getCandidateSignerKeys(state: DemoSession): Array<{ role: Exclude<DemoRole, 'executor'>; label: string; publicKeyFingerprint: string }> {
  const existing = state.signers.filter((signer): signer is DemoSigner & { role: Exclude<DemoRole, 'executor'> } => signer.role !== 'executor' && !signer.active && state.registeredKeyCatalog.includes(signer.publicKeyFingerprint)).map(({ role, label, publicKeyFingerprint }) => ({ role, label, publicKeyFingerprint }));
  const hasD = state.signers.some((signer) => signer.role === 'signer-d');
  if (!hasD && state.registeredKeyCatalog.includes(SIGNER_D_KEY)) existing.push({ role: 'signer-d', label: 'Signer D', publicKeyFingerprint: SIGNER_D_KEY });
  return existing;
}
export function getGovernanceProposalInput(state: DemoSession, contractId: ContractId, policyAction: DemoAction, value: number, expiresAt: number): ProposalInput {
  const policy = policyFor(state, contractId, policyAction);
  return { contractId, action: 'updatePolicy', policyAction, value, expiresAt, ...(policy ? { expectedPolicyVersion: policy.version } : {}), expectedGovernanceQuorum: state.currentGovernanceQuorum ?? GOVERNANCE_QUORUM };
}
export function validateDemoSession(value: unknown): ValidationResult {
  const bad = (reason: string): ValidationResult => ({ ok: false, reason });
  const isRecord = (item: unknown): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item);
  if (!isRecord(value)) return bad('Session must be an object.');
  const normalized = structuredClone(value) as Record<string, unknown>;
  const s = normalized as Partial<DemoSession>;
  if (s.version !== 1 || typeof s.sessionId !== 'string' || !Number.isFinite(s.createdAt) || !Number.isInteger(s.nextNonce) || !Array.isArray(s.contracts) || !Array.isArray(s.signers) || !Array.isArray(s.policies) || !Array.isArray(s.operations)) return bad('Unsupported or malformed demo session.');
  if (s.contracts.length !== 2 || s.signers.length < 4 || s.policies.length !== 4 || !s.contracts.every(isRecord) || !s.signers.every(isRecord) || !s.policies.every(isRecord) || !s.operations.every(isRecord)) return bad('Demo session fixture shape is invalid.');
  if (!Array.isArray(s.registeredKeyCatalog)) normalized.registeredKeyCatalog = [...(s.signers as DemoSigner[]).map((item) => item.publicKeyFingerprint), SIGNER_D_KEY];
  if (s.currentGovernanceQuorum === undefined) normalized.currentGovernanceQuorum = (s.policies as DemoPolicy[]).find((p) => p.contractId === 'registry-contract' && p.action === 'updatePolicy')?.threshold ?? GOVERNANCE_QUORUM;
  for (const item of s.operations as Array<DemoOperation & Record<string, unknown>>) {
    if (!Number.isInteger(item.requiredQuorum)) {
      item.requiredQuorum = (s.policies as DemoPolicy[]).find((p) => p.contractId === item.contractId && p.action === approvalAction(item.action))?.threshold ?? GOVERNANCE_QUORUM;
    }
    for (const approval of Array.isArray(item.approvals) ? item.approvals : []) {
      if (isRecord(approval) && isRecord(approval.actionSnapshot) && !Number.isInteger(approval.actionSnapshot.requiredQuorum)) approval.actionSnapshot.requiredQuorum = item.requiredQuorum;
    }
  }
  const contracts = s.contracts as DemoContract[];
  const signers = s.signers as DemoSigner[];
  const policies = s.policies as DemoPolicy[];
  const operations = s.operations as DemoOperation[];
  if (!['registry-contract', 'pause-contract'].every((id) => contracts.some((item) => item.id === id)) || contracts.some((item) => typeof item.name !== 'string' || typeof item.paused !== 'boolean' || typeof item.registryEnabled !== 'boolean' || !Number.isInteger(item.policyVersion) || item.policyVersion < 1)) return bad('Contract record is malformed.');
  const roles = signers.map((item) => item.role);
  if (new Set(roles).size !== signers.length || !['executor', 'signer-a', 'signer-b', 'signer-c'].every((role) => roles.includes(role as DemoRole)) || roles.some((role) => !['executor', ...signerRoles].includes(role as DemoRole)) || signers.some((item) => item.id !== item.role || typeof item.label !== 'string' || typeof item.publicKeyFingerprint !== 'string' || typeof item.active !== 'boolean')) return bad('Demo roles must remain distinct.');
  if (new Set(signers.map((item) => item.publicKeyFingerprint)).size !== signers.length) return bad('Demo role references must be distinct.');
  if (!Array.isArray(s.registeredKeyCatalog)) return bad('Registered key catalog is malformed.');
  const eligibleCount = signers.filter((item) => item.active && item.role !== 'executor').length;
  const registeredSignerCapacity = s.registeredKeyCatalog.filter((key) => key !== 'Fixture execution account').length;
  const governancePolicy = policies.find((item) => item.contractId === 'registry-contract' && item.action === 'updatePolicy');
  const expectedRegisteredKeys = new Set([...signers.map((item) => item.publicKeyFingerprint), SIGNER_D_KEY, 'Fixture execution account']);
  if (!Array.isArray(s.registeredKeyCatalog) || s.registeredKeyCatalog.some((key) => typeof key !== 'string' || !key.trim()) || new Set(s.registeredKeyCatalog).size !== s.registeredKeyCatalog.length || s.registeredKeyCatalog.length !== expectedRegisteredKeys.size || s.registeredKeyCatalog.some((key) => !expectedRegisteredKeys.has(key)) || signers.some((item) => !s.registeredKeyCatalog!.includes(item.publicKeyFingerprint)) || !s.registeredKeyCatalog.includes(SIGNER_D_KEY) || !Number.isInteger(s.currentGovernanceQuorum) || s.currentGovernanceQuorum! < GOVERNANCE_QUORUM || s.currentGovernanceQuorum! > eligibleCount || s.currentGovernanceQuorum !== governancePolicy?.threshold) return bad('Registered keys or governance quorum are malformed.');
  if (policies.some((item) => !contracts.some((contract) => contract.id === item.contractId) || !['pause', 'unpause', 'updatePolicy'].includes(item.action) || !Number.isInteger(item.threshold) || item.threshold < (item.contractId === 'registry-contract' && item.action === 'updatePolicy' ? GOVERNANCE_QUORUM : 1) || item.threshold > eligibleCount || !Number.isInteger(item.version) || item.version !== contracts.find((contract) => contract.id === item.contractId)?.policyVersion)) return bad('Policy record is malformed.');
  if (new Set(policies.map((item) => `${item.contractId}:${item.action}`)).size !== 4) return bad('Policy identifiers must be unique.');
  if (new Set(operations.map((item) => item.id)).size !== operations.length) return bad('Operation identifiers must be unique.');
  for (const op of operations) {
    const timestamps = [op.createdAt, op.expiresAt, ...(Array.isArray(op.approvals)?op.approvals.map(a=>a?.at):[]), op.executedAt, op.cancelledAt, op.invalidatedAt].filter(v=>v!==undefined);
    if(timestamps.some(v=>typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v)>8_640_000_000_000)) return bad('Operation timestamp is malformed.');
    if (typeof op.id !== 'string' || typeof op.title !== 'string' || !['pause', 'unpause', 'setRegistryEnabled', 'updatePolicy', 'revokeSigner', 'addSigner'].includes(op.action) || !['pending', 'executed', 'cancelled', 'expired', 'stale'].includes(op.status) || !contracts.some((c) => c.id === op.contractId) || !Array.isArray(op.approvals) || !Array.isArray(op.activity) || !Number.isFinite(op.expiresAt) || !Number.isFinite(op.createdAt) || !Number.isInteger(op.policyVersion) || !Number.isInteger(op.nonce) || !['executor', ...signerRoles].includes(op.proposer) || !Number.isInteger(op.requiredQuorum) || op.requiredQuorum < 1 || op.requiredQuorum > registeredSignerCapacity || op.status === 'pending' && op.requiredQuorum > eligibleCount || typeof op.currentValue !== 'boolean' && typeof op.currentValue !== 'number' && typeof op.currentValue !== 'string' || typeof op.requestedValue !== 'boolean' && typeof op.requestedValue !== 'number' && typeof op.requestedValue !== 'string') return bad('Operation record is malformed.');
    if (op.action === 'revokeSigner' && (!op.signerRole || op.requestedValue !== op.signerRole) || op.action === 'addSigner' && (!op.signerRole || typeof op.signerName !== 'string' || !op.signerName.trim() || op.signerName.trim().length > 64 || op.requestedValue !== op.signerRole || op.currentValue !== fixtureSignerKey(op.signerRole)) || op.action === 'updatePolicy' && (!op.policyAction || !policies.some((p) => p.contractId === op.contractId && p.action === op.policyAction) || typeof op.requestedValue !== 'number' || op.requestedValue < (op.contractId === 'registry-contract' && op.policyAction === 'updatePolicy' ? GOVERNANCE_QUORUM : 1) || op.requestedValue > registeredSignerCapacity || op.status === 'pending' && op.requestedValue > eligibleCount)) return bad('Governance operation is malformed.');
    if (op.expiresAt <= op.createdAt || op.policyVersion !== contracts.find((contract) => contract.id === op.contractId)?.policyVersion && op.status === 'pending') return bad('Operation expiry or policy version is invalid.');
    if (!op.approvals.every(isRecord) || new Set(op.approvals.map((approval) => approval.role)).size !== op.approvals.length || op.approvals.some((approval) => {
      const snapshot = approval.actionSnapshot;
      return !signerRoles.includes(approval.role) || !Number.isFinite(approval.at) || !isRecord(snapshot) || snapshot.contractId !== op.contractId || snapshot.action !== op.action || snapshot.policyAction !== op.policyAction || snapshot.signerRole !== op.signerRole || snapshot.signerName !== op.signerName || snapshot.requiredQuorum !== op.requiredQuorum || snapshot.currentValue !== op.currentValue || snapshot.requestedValue !== op.requestedValue || snapshot.policyVersion !== op.policyVersion || snapshot.nonce !== op.nonce || snapshot.expiresAt !== op.expiresAt;
    }) || op.activity.some((entry) => typeof entry !== 'string')) return bad('Approvals and activity must contain valid records.');
  }
  if (operations.some((item) => item.nonce >= s.nextNonce!)) return bad('Next nonce must be greater than every operation nonce.');
  return { ok: true, state: normalized as unknown as DemoSession };
}

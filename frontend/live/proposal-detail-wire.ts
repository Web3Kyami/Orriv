export type ProposalDetailAction = {
  kind: number;
  kindName: string;
  target: string;
  account: string;
  flag: boolean;
  thresholdKind: number;
  threshold: number;
  signer: string;
  replacement: string;
  cancelProposal: string;
  expectedFingerprint: string;
  expectedTargetCodeHash: string;
};
export type ProposalDetail = {
  chainId: 9800;
  block: { number: string; hash: string; timestamp: string };
  proposalId: string;
  proposer: string;
  nonce: string;
  expiry: string;
  policyEpoch: string;
  rawApprovalCount: number;
  requiredApprovals: number;
  validApprovalCount: number;
  status: "pending" | "executed" | "cancelled";
  expiredAtSnapshot: boolean;
  staleAtSnapshot: boolean;
  quorumMet: boolean;
  action: ProposalDetailAction;
};

const names = ["pause", "unpause", "setEntry", "registerPauseTarget", "registerRegistryTarget", "setThreshold", "addSigner", "removeSigner", "replaceSigner", "cancel"] as const;
const address = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-f]{40}$/i.test(value);
const hash = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value);
const decimal = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

export function parseProposalDetailResponse(raw: unknown, requestedId: string): ProposalDetail {
  if (!hash(requestedId) || !object(raw) || !object(raw.proposal)) throw new Error("Proposal unavailable");
  const p = raw.proposal;
  const a = p.action;
  const b = p.block;
  if (p.chainId !== 9800 || !hash(p.proposalId) || p.proposalId.toLowerCase() !== requestedId.toLowerCase()
    || !address(p.proposer) || !decimal(p.nonce) || !decimal(p.expiry) || !decimal(p.policyEpoch)
    || !count(p.rawApprovalCount) || !count(p.requiredApprovals) || p.requiredApprovals < 1
    || !count(p.validApprovalCount) || p.validApprovalCount > p.rawApprovalCount
    || !["pending", "executed", "cancelled"].includes(String(p.status))
    || typeof p.expiredAtSnapshot !== "boolean" || typeof p.staleAtSnapshot !== "boolean" || typeof p.quorumMet !== "boolean"
    || p.quorumMet !== (p.status === "pending" && p.expiredAtSnapshot === false && p.staleAtSnapshot === false && p.validApprovalCount >= p.requiredApprovals)
    || !object(b) || !decimal(b.number) || !hash(b.hash) || !decimal(b.timestamp)
    || !object(a) || !count(a.kind) || a.kind >= names.length || typeof a.kindName !== "string" || a.kindName !== names[a.kind]
    || !address(a.target) || !address(a.account) || typeof a.flag !== "boolean"
    || !count(a.thresholdKind) || a.thresholdKind > 3 || !count(a.threshold)
    || !address(a.signer) || !address(a.replacement) || !hash(a.cancelProposal)
    || !hash(a.expectedFingerprint) || !hash(a.expectedTargetCodeHash)) throw new Error("Proposal unavailable");

  return {
    chainId: 9800,
    block: { number: b.number, hash: b.hash, timestamp: b.timestamp },
    proposalId: p.proposalId,
    proposer: p.proposer,
    nonce: p.nonce,
    expiry: p.expiry,
    policyEpoch: p.policyEpoch,
    rawApprovalCount: p.rawApprovalCount,
    requiredApprovals: p.requiredApprovals,
    validApprovalCount: p.validApprovalCount,
    status: p.status as ProposalDetail["status"],
    expiredAtSnapshot: p.expiredAtSnapshot,
    staleAtSnapshot: p.staleAtSnapshot,
    quorumMet: p.quorumMet,
    action: {
      kind: a.kind,
      kindName: a.kindName,
      target: a.target,
      account: a.account,
      flag: a.flag,
      thresholdKind: a.thresholdKind,
      threshold: a.threshold,
      signer: a.signer,
      replacement: a.replacement,
      cancelProposal: a.cancelProposal,
      expectedFingerprint: a.expectedFingerprint,
      expectedTargetCodeHash: a.expectedTargetCodeHash,
    },
  };
}

export function describeProposalAction(action: ProposalDetailAction): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [{ label: "Action", value: action.kindName }];
  switch (action.kind) {
    case 0: case 1: rows.push({ label: "Target", value: action.target }); break;
    case 2: rows.push({ label: "Target", value: action.target }, { label: "Account", value: action.account }, { label: "Enabled", value: String(action.flag) }); break;
    case 3: case 4: rows.push({ label: "Target", value: action.target }, { label: "Verified runtime hash", value: action.expectedTargetCodeHash }); break;
    case 5: rows.push({ label: "Policy", value: ["Pause", "Unpause", "Registry", "Governance"][action.thresholdKind] }, { label: "Threshold", value: String(action.threshold) }); break;
    case 6: rows.push({ label: "Signer", value: action.signer }, { label: "Expected key fingerprint", value: action.expectedFingerprint }); break;
    case 7: rows.push({ label: "Signer", value: action.signer }); break;
    case 8: rows.push({ label: "Signer to replace", value: action.signer }, { label: "Replacement", value: action.replacement }, { label: "Expected key fingerprint", value: action.expectedFingerprint }); break;
    case 9: rows.push({ label: "Proposal to cancel", value: action.cancelProposal }); break;
    default: throw new Error("Proposal unavailable");
  }
  return rows;
}

export type HistoryProposal = { proposalId: string; status: "pending" | "executed" | "cancelled"; expiredAtSnapshot: boolean; staleAtSnapshot: boolean; quorumMet: boolean; validApprovalCount: number; requiredApprovals: number; action: { kindName: string; target: string; account: string; flag: boolean } };
export type HistoryPage = { complete: boolean; nextCursor: string | null; proposals: HistoryProposal[]; events: { eventName: string; proposalId: string; transactionHash: string; blockNumber: string }[] };
const hex32 = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v);
const address = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-f]{40}$/i.test(v);
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export function parseHistoryPage(raw: unknown, workspace: string): HistoryPage {
  if (!obj(raw) || raw.chainId !== 9800 || !address(raw.guard) || raw.guard.toLowerCase() !== workspace.toLowerCase()
    || typeof raw.complete !== "boolean" || !(raw.nextCursor === null || typeof raw.nextCursor === "string" && raw.nextCursor.length <= 4096)
    || raw.complete !== (raw.nextCursor === null) || !Array.isArray(raw.proposals) || raw.proposals.length > 32 || !Array.isArray(raw.events) || raw.events.length > 256) throw new Error("History unavailable");
  const proposals = raw.proposals.map((p): HistoryProposal => {
    if (!obj(p) || p.chainId !== 9800 || !hex32(p.proposalId) || !["pending", "executed", "cancelled"].includes(String(p.status))
      || typeof p.expiredAtSnapshot !== "boolean" || typeof p.staleAtSnapshot !== "boolean" || typeof p.quorumMet !== "boolean"
      || !Number.isSafeInteger(p.validApprovalCount) || (p.validApprovalCount as number) < 0 || !Number.isSafeInteger(p.requiredApprovals) || (p.requiredApprovals as number) < 1
      || !obj(p.action) || typeof p.action.kindName !== "string" || p.action.kindName.length > 80 || !address(p.action.target) || !address(p.action.account) || typeof p.action.flag !== "boolean") throw new Error("History unavailable");
    return p as unknown as HistoryProposal;
  });
  const events = raw.events.map((event) => {
    if (!obj(event) || !["ProposalCreated", "ApprovalRecorded", "ProposalExecuted", "ProposalCancelled"].includes(String(event.eventName))
      || !hex32(event.proposalId) || !hex32(event.transactionHash) || typeof event.blockNumber !== "string" || !/^(0|[1-9][0-9]*)$/.test(event.blockNumber)) throw new Error("History unavailable");
    return { eventName: event.eventName as string, proposalId: event.proposalId, transactionHash: event.transactionHash, blockNumber: event.blockNumber };
  });
  return { complete: raw.complete, nextCursor: raw.nextCursor as string | null, proposals, events };
}

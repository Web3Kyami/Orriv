import type { ProposalHistoryEventPage } from "./proposal-events.ts";
import type { ProposalSnapshot } from "./index.ts";

/** One bounded history page; each current proposal is independently reread. */
export function createLiveHistory(deps: {
  list(cursor?: string): Promise<ProposalHistoryEventPage>;
  getProposal(id: string): Promise<ProposalSnapshot>;
}, maxProposals = 32) {
  if (!Number.isInteger(maxProposals) || maxProposals < 1 || maxProposals > 128) throw new TypeError("Invalid history limit");
  return async (cursor?: string) => {
    if (cursor !== undefined && (typeof cursor !== "string" || cursor.length > 4096)) throw new TypeError("Invalid history cursor");
    const page = await deps.list(cursor);
    const ids = [...new Set(page.events.map(event => event.proposalId.toLowerCase()))];
    if (ids.length > maxProposals || page.events.length > 256) throw new Error("History page exceeds its safe limit");
    const proposals: ProposalSnapshot[] = [];
    for (const id of ids) {
      const proposal = await deps.getProposal(id);
      if (proposal.proposalId.toLowerCase() !== id || proposal.chainId !== page.chainId) throw new Error("History proposal scope mismatch");
      proposals.push(proposal);
    }
    return { ...page, proposals };
  };
}

import test from "node:test";
import assert from "node:assert/strict";
import { createLiveHistory } from "./live-history.ts";
import type { ProposalHistoryEventPage } from "./proposal-events.ts";
import type { ProposalSnapshot } from "./index.ts";
const id = `0x${"1".repeat(64)}` as const;
const page = {chainId:9800,events:[{proposalId:id},{proposalId:id}],complete:false,nextCursor:"next"} as unknown as ProposalHistoryEventPage;
test("history preserves incomplete scan and re-reads each distinct current proposal", async () => {
  let reads = 0;
  const read = createLiveHistory({ list: async () => page, getProposal: async () => { reads++; return {proposalId:id,chainId:9800,status:"executed"} as ProposalSnapshot; } });
  const result = await read();
  assert.equal(reads, 1); assert.equal(result.complete, false); assert.equal(result.nextCursor, "next"); assert.equal(result.proposals[0]?.status, "executed");
});
test("history fails closed for wrong proposal or oversized page", async () => {
  const wrong = createLiveHistory({ list: async () => page, getProposal: async () => ({proposalId:`0x${"2".repeat(64)}`,chainId:9800} as ProposalSnapshot) });
  await assert.rejects(wrong(), /scope mismatch/);
  const large = createLiveHistory({ list: async () => ({...page,events:Array.from({length:257},()=>page.events[0]!)}), getProposal: async () => { throw Error("must not read"); } });
  await assert.rejects(large(), /safe limit/);
});

import { createDianaHttpProposalEventReader, createProposalEventReader, MAX_PROPOSAL_PAGE_BLOCKS } from "./proposal-events.ts";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("missing " + name);
  return value;
}

async function main() {
  const guard = required("ORRIV_GUARD_ADDRESS");
  const guardHash = required("ORRIV_GUARD_RUNTIME_CODE_HASH");
  const deploymentText = required("ORRIV_GUARD_DEPLOYMENT_BLOCK");
  if (!/^\d+$/.test(deploymentText)) throw new Error("invalid ORRIV_GUARD_DEPLOYMENT_BLOCK");
  const pageText = process.env.ORRIV_PROPOSAL_PAGE_BLOCKS?.trim();
  if (pageText && !/^\d+$/.test(pageText)) throw new Error("invalid ORRIV_PROPOSAL_PAGE_BLOCKS");
  const pageBlocks = pageText ? BigInt(pageText) : MAX_PROPOSAL_PAGE_BLOCKS;
  const reader = createDianaHttpProposalEventReader(guard, process.env.ORRIV_DIANA_RPC_URL);
  const api = createProposalEventReader(reader, guard, guardHash, BigInt(deploymentText), pageBlocks);
  const pages = [];
  let page = await api.list();
  pages.push(page);
  let cursor = page.nextCursor;
  while (cursor) {
    page = await api.list(cursor);
    pages.push(page);
    cursor = page.nextCursor;
  }
  console.log(JSON.stringify({
    chainId: page.chainId,
    guard: page.guard,
    guardRuntimeCodeHash: page.guardRuntimeCodeHash,
    snapshot: page.snapshot,
    complete: page.complete,
    pagesScanned: pages.length,
    events: pages.flatMap((result) => result.events),
  }, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value, 2));
}

main().catch((error: unknown) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "CHAIN_READ_FAILED";
  console.error("Diana proposal event smoke failed (" + code + "); no chain state was changed.");
  process.exitCode = 1;
});

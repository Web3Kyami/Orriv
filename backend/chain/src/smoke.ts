import { createDianaGateway, createDianaHttpReader } from "./index.ts";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

async function main() {
  const guard = required("ORRIV_GUARD_ADDRESS");
  const guardHash = required("ORRIV_GUARD_RUNTIME_CODE_HASH");
  const deploymentBlockText = required("ORRIV_GUARD_DEPLOYMENT_BLOCK");
  if (!/^\d+$/.test(deploymentBlockText)) throw new Error("invalid ORRIV_GUARD_DEPLOYMENT_BLOCK");
  const deploymentBlock = BigInt(deploymentBlockText);
  const trustedTargets: Record<string, string> = {};
  const pause = process.env.ORRIV_PAUSE_TARGET_ADDRESS?.trim();
  const pauseHash = process.env.ORRIV_PAUSE_TARGET_RUNTIME_CODE_HASH?.trim();
  const registry = process.env.ORRIV_REGISTRY_TARGET_ADDRESS?.trim();
  const registryHash = process.env.ORRIV_REGISTRY_TARGET_RUNTIME_CODE_HASH?.trim();
  if (pause && pauseHash) trustedTargets[pause.toLowerCase()] = pauseHash;
  if (registry && registryHash) trustedTargets[registry.toLowerCase()] = registryHash;

  const maxScanText = process.env.ORRIV_REGISTRATION_SCAN_MAX_BLOCKS;
  const maxScan = maxScanText && /^\d+$/.test(maxScanText) ? BigInt(maxScanText) : undefined;
  if (maxScanText && maxScan === undefined) throw new Error("invalid ORRIV_REGISTRATION_SCAN_MAX_BLOCKS");
  const reader = createDianaHttpReader(guard, deploymentBlock, process.env.ORRIV_DIANA_RPC_URL, maxScan);
  const gateway = createDianaGateway(reader, guard, guardHash, trustedTargets);
  const workspace = await gateway.getWorkspace();
  const proposalId = process.env.ORRIV_PROPOSAL_ID?.trim();
  const proposal = proposalId ? await gateway.getProposal(proposalId) : undefined;
  const entryAccount = process.env.ORRIV_REGISTRY_ENTRY_ACCOUNT?.trim();
  const registryEntry = entryAccount && registry ? await gateway.readRegistryEntry(registry, entryAccount) : undefined;
  console.log(JSON.stringify({ workspace, proposal, registryEntry }, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value, 2));
}

main().catch((error: unknown) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "CHAIN_READ_FAILED";
  console.error(`Diana read smoke failed (${code}); no chain state was changed.`);
  process.exitCode = 1;
});

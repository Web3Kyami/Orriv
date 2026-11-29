import { createDianaGateway, createDianaHttpReader } from "./index.ts";
import { createDianaHttpExecutionReader } from "./execution-rpc.ts";
import { reconcileExecution } from "./execution.ts";
import { setEntryAction } from "./actions.ts";

// Public historical Diana testnet operation; this smoke only reads chain state.
const guard = "0x6268EB922444274C3Ee73d7F475a328f52c35c0F";
const guardRuntimeCodeHash = "0x9d6791ccde2f167becfab4bbe86397c001ae84e6e7aee0bf0dc4cce428638083";
const deploymentBlock = 10_947_335n;
const operationId = "0xa3842c5573628c340b980e8e3e80aad2252dc17cc469396219efe5f09827d6c1";
const transactionHash = "0x0c5bac47a671dc62daf30e21c741d35d3d72cb923f5c39ce95394a4e4d0172a0";
const expectedExecutor = "0x8d49a12c60Dd950B083bDf1fD0b14CA5e7304B4C";
const registryTarget = "0x4E6813745cf00A054D4F4C40C252C0D9B1faB5B8";
const registryAccount = "0xad043243de11b7a43c3a46c7eb82ac0c7276a04f";

async function main() {
  const rpcUrl = process.env.ORRIV_DIANA_RPC_URL;
  const chainReader = createDianaHttpExecutionReader(rpcUrl);
  const gateway = createDianaGateway(createDianaHttpReader(guard, deploymentBlock, rpcUrl), guard, guardRuntimeCodeHash);
  const evidence = await reconcileExecution(chainReader, gateway, {
    guard,
    trustedGuardRuntimeCodeHash: guardRuntimeCodeHash,
    operationId,
    transactionHash,
    expectedExecutor,
    action: setEntryAction(registryTarget, registryAccount, true),
    expectedPostcondition: { kind: "registryEntry", target: registryTarget, account: registryAccount, enabled: true },
  });
  console.log(JSON.stringify(evidence, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value, 2));
}

main().catch((error: unknown) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "CHAIN_READ_FAILED";
  console.error("Diana execution smoke failed (" + code + "); no transaction was sent.");
  process.exitCode = 1;
});

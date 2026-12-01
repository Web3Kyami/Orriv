import { getAddress, isAddress, type Address, type Hex } from "viem";
import { createDianaGateway, createDianaHttpReader, DIANA_RPC_URL, type ChainReader } from "./index.ts";

export const DIANA_LIVE_ENV = {
  guardAddress: "ORRIV_LIVE_GUARD_ADDRESS",
  guardRuntimeCodeHash: "ORRIV_LIVE_GUARD_RUNTIME_CODE_HASH",
  guardDeploymentBlock: "ORRIV_LIVE_GUARD_DEPLOYMENT_BLOCK",
  rpcUrl: "ORRIV_LIVE_RPC_URL",
  targetRuntimeHashes: "ORRIV_LIVE_TARGET_RUNTIME_HASHES",
} as const;

export interface DianaLiveConfig {
  guardAddress: Address;
  expectedGuardRuntimeCodeHash: Hex;
  guardDeploymentBlock: bigint;
  rpcUrl: string;
  callerPinnedImmutableTargetRuntimeHashes: Readonly<Record<string, Hex>>;
}

export type DianaLiveEnvironment = Readonly<Record<string, string | undefined>>;
export type DianaLiveReaderFactory = (config: DianaLiveConfig) => ChainReader;

function required(environment: DianaLiveEnvironment, name: string): string {
  const value = environment[name]?.trim();
  if (!value) throw new TypeError(`missing required server configuration: ${name}`);
  return value;
}

function parseAddress(value: string, name: string): Address {
  if (!isAddress(value)) throw new TypeError(`invalid server configuration: ${name}`);
  return getAddress(value);
}

function parseHash(value: string, name: string): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new TypeError(`invalid server configuration: ${name}`);
  return value.toLowerCase() as Hex;
}

function parseTargetPins(value: string | undefined): Readonly<Record<string, Hex>> {
  if (!value?.trim()) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new TypeError(`invalid JSON server configuration: ${DIANA_LIVE_ENV.targetRuntimeHashes}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError(`invalid server configuration: ${DIANA_LIVE_ENV.targetRuntimeHashes}`);
  }

  const pins: Record<string, Hex> = {};
  for (const [addressText, hashValue] of Object.entries(parsed)) {
    const address = parseAddress(addressText, DIANA_LIVE_ENV.targetRuntimeHashes).toLowerCase();
    if (Object.hasOwn(pins, address)) {
      throw new TypeError(`duplicate normalized target in server configuration: ${DIANA_LIVE_ENV.targetRuntimeHashes}`);
    }
    if (typeof hashValue !== "string") {
      throw new TypeError(`invalid target hash in server configuration: ${DIANA_LIVE_ENV.targetRuntimeHashes}`);
    }
    pins[address] = parseHash(hashValue, DIANA_LIVE_ENV.targetRuntimeHashes);
  }
  return Object.freeze(pins);
}

export function parseDianaLiveConfig(environment: DianaLiveEnvironment): DianaLiveConfig {
  const deploymentBlockText = required(environment, DIANA_LIVE_ENV.guardDeploymentBlock);
  if (!/^(?:0|[1-9][0-9]*)$/.test(deploymentBlockText)) {
    throw new TypeError(`invalid server configuration: ${DIANA_LIVE_ENV.guardDeploymentBlock}`);
  }

  return Object.freeze({
    guardAddress: parseAddress(required(environment, DIANA_LIVE_ENV.guardAddress), DIANA_LIVE_ENV.guardAddress),
    expectedGuardRuntimeCodeHash: parseHash(required(environment, DIANA_LIVE_ENV.guardRuntimeCodeHash), DIANA_LIVE_ENV.guardRuntimeCodeHash),
    guardDeploymentBlock: BigInt(deploymentBlockText),
    rpcUrl: environment[DIANA_LIVE_ENV.rpcUrl]?.trim() || DIANA_RPC_URL,
    callerPinnedImmutableTargetRuntimeHashes: parseTargetPins(environment[DIANA_LIVE_ENV.targetRuntimeHashes]),
  });
}

function createHttpReader(config: DianaLiveConfig): ChainReader {
  return createDianaHttpReader(config.guardAddress, config.guardDeploymentBlock, config.rpcUrl);
}

/** Create a live read gateway from server-owned environment values only. */
export function createDianaLiveGateway(
  environment: DianaLiveEnvironment,
  readerFactory: DianaLiveReaderFactory = createHttpReader,
) {
  const config = parseDianaLiveConfig(environment);
  const reader = readerFactory(config);
  return createDianaGateway(
    reader,
    config.guardAddress,
    config.expectedGuardRuntimeCodeHash,
    config.callerPinnedImmutableTargetRuntimeHashes,
  );
}

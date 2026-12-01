import assert from "node:assert/strict";
import test from "node:test";
import { getAddress } from "viem";
import { ChainReadError, type ChainReader } from "./index.ts";
import { createDianaLiveGateway, parseDianaLiveConfig, type DianaLiveConfig } from "./live-config.ts";

const guard = "0x6268EB922444274C3Ee73d7F475a328f52c35c0F";
const target = "0x973Db53F7A99C8FD3B19790dd37A814C48367ca9";
const guardHash = `0x${"a".repeat(64)}`;
const targetHash = `0x${"b".repeat(64)}`;

function env(overrides: Record<string, string | undefined> = {}) {
  return {
    ORRIV_LIVE_GUARD_ADDRESS: guard,
    ORRIV_LIVE_GUARD_RUNTIME_CODE_HASH: guardHash,
    ORRIV_LIVE_GUARD_DEPLOYMENT_BLOCK: "123",
    ...overrides,
  };
}

test("live config parses required pins and optional target pins without mutating environment", () => {
  const source = env({ ORRIV_LIVE_TARGET_RUNTIME_HASHES: JSON.stringify({ [target.toLowerCase()]: targetHash }) });
  const config = parseDianaLiveConfig(source);
  assert.deepEqual(config, {
    guardAddress: getAddress(guard),
    expectedGuardRuntimeCodeHash: guardHash,
    guardDeploymentBlock: 123n,
    rpcUrl: "https://evm-testnet.qore.host",
    callerPinnedImmutableTargetRuntimeHashes: { [getAddress(target).toLowerCase()]: targetHash },
  });
  assert.equal(source.ORRIV_LIVE_GUARD_DEPLOYMENT_BLOCK, "123");
});

test("live config fails closed for missing or malformed trust pins", () => {
  for (const invalid of [
    env({ ORRIV_LIVE_GUARD_ADDRESS: undefined }),
    env({ ORRIV_LIVE_GUARD_ADDRESS: "not-an-address" }),
    env({ ORRIV_LIVE_GUARD_RUNTIME_CODE_HASH: "0x12" }),
    env({ ORRIV_LIVE_GUARD_DEPLOYMENT_BLOCK: "-1" }),
    env({ ORRIV_LIVE_GUARD_DEPLOYMENT_BLOCK: "1.5" }),
    env({ ORRIV_LIVE_TARGET_RUNTIME_HASHES: "not-json" }),
    env({ ORRIV_LIVE_TARGET_RUNTIME_HASHES: JSON.stringify({ "bad-address": targetHash }) }),
    env({ ORRIV_LIVE_TARGET_RUNTIME_HASHES: JSON.stringify({ [target]: "0x12" }) }),
  ]) {
    assert.throws(() => parseDianaLiveConfig(invalid));
  }
});

test("live gateway composes only parsed server pins and rejects a non-Diana reader", async () => {
  const config: DianaLiveConfig = parseDianaLiveConfig(env({
    ORRIV_LIVE_TARGET_RUNTIME_HASHES: JSON.stringify({ [target.toLowerCase()]: targetHash }),
  }));
  let received: DianaLiveConfig | undefined;
  const wrongNetwork = {
    getChainId: async () => 1,
  } as unknown as ChainReader;
  const gateway = createDianaLiveGateway(env({
    ORRIV_LIVE_TARGET_RUNTIME_HASHES: JSON.stringify({ [target.toLowerCase()]: targetHash }),
  }), (parsed) => {
    received = parsed;
    return wrongNetwork;
  });

  assert.deepEqual(received, config);
  await assert.rejects(gateway.getWorkspace(), (error: unknown) =>
    error instanceof ChainReadError && error.code === "WRONG_NETWORK");
});

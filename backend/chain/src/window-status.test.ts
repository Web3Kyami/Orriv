import assert from "node:assert/strict";
import test from "node:test";
import { bech32 } from "@scure/base";
import { hexToBytes } from "viem";
import { createEvmWindowStatusReader, EvmWindowReadError, evmAddressToQorAddress } from "./window-status.ts";

const evm = "0x8d49a12c60Dd950B083bDf1fD0b14CA5e7304B4C";
const expectedQor = "qor134y6ztrqmk2skzpmmu0apv2v5hnnqj6vsq0sqe";

function activeWindow(extra: Record<string, unknown> = {}) {
  return {
    found: true,
    live: false,
    opened_height: "10978287",
    expiry_height: "10978887",
    max_txs: "4",
    used_txs: "4",
    max_value: "280000",
    used_value: "246000",
    remaining_blocks: "0",
    remaining_txs: "0",
    remaining_value: "34000",
    native_only: false,
    allowed_targets: ["0xc5ea4a98b792139859ac59a8fdde102853d1e6f0"],
    ...extra,
  };
}

function response(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

test("converts the executor's EVM address to the same 20-byte qor identity", () => {
  const native = evmAddressToQorAddress(evm);
  assert.equal(native, expectedQor);
  const decoded = bech32.decode(native);
  assert.equal(decoded.prefix, "qor");
  assert.deepEqual(Uint8Array.from(bech32.fromWords(decoded.words)), hexToBytes(evm));
});

test("reader calls only the fixed Diana REST route and parses the live schema without implying a live window", async () => {
  const call: { url?: URL; init?: RequestInit } = {};
  const reader = createEvmWindowStatusReader(async (url, init) => {
    call.url = url;
    call.init = init;
    return response(activeWindow({ validators: [], staking_validators: [], ibc_receivers: [] }));
  });
  const status = await reader.read(evm);
  assert.equal(call.url?.origin, "https://api-testnet.qore.host");
  assert.equal(call.url?.pathname, `/qorechain/pqc/v1/evm_window/${expectedQor}`);
  assert.equal(call.init?.method, "GET");
  assert.equal(call.init?.credentials, "omit");
  assert.equal(call.init?.cache, "no-store");
  assert.equal(status.evmAddress, evm);
  assert.equal(status.nativeAddress, expectedQor);
  assert.equal(status.found, true);
  assert.equal(status.live, false);
  assert.equal(status.remainingTransactions, 0n);
  assert.equal(status.remainingValue, 34000n);
  assert.deepEqual(status.additionalScope, { validators: [], stakingValidators: [], ibcReceivers: [] });
});

test("legacy response exposes missing extended scope as unavailable, never as an empty scope", async () => {
  const reader = createEvmWindowStatusReader(async () => response(activeWindow()));
  const status = await reader.read(evm);
  assert.equal(status.additionalScope, null);
  assert.deepEqual(status.allowedTargets, ["0xC5eA4a98B792139859ac59A8FDDe102853d1e6f0"]);
});

test("no-window response is explicit and malformed or partial scope responses fail closed", async () => {
  const absent = createEvmWindowStatusReader(async () => response({ found: false, live: false }));
  const status = await absent.read(evm);
  assert.equal(status.found, false);
  assert.equal(status.live, false);
  assert.equal(status.allowedTargets, null);

  const partial = createEvmWindowStatusReader(async () => response(activeWindow({ validators: [] })));
  await assert.rejects(partial.read(evm), EvmWindowReadError);
  const malformed = createEvmWindowStatusReader(async () => response(activeWindow({ used_txs: 4 })));
  await assert.rejects(malformed.read(evm), EvmWindowReadError);
});

test("reader rejects invalid address, HTTP errors, malformed JSON and oversized bodies", async () => {
  const reader = createEvmWindowStatusReader(async () => response(activeWindow()));
  await assert.rejects(reader.read("0x1234"), TypeError);
  await assert.rejects(createEvmWindowStatusReader(async () => response({}, 400)).read(evm), EvmWindowReadError);
  await assert.rejects(createEvmWindowStatusReader(async () => new Response("not-json")).read(evm), EvmWindowReadError);
  await assert.rejects(createEvmWindowStatusReader(async () => response({}, 200, { "content-length": "20000" })).read(evm), EvmWindowReadError);
});

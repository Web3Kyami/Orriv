import assert from "node:assert/strict";
import test from "node:test";
import { TransactionNotFoundError, TransactionReceiptNotFoundError, getAddress, type Hex } from "viem";
import { createDianaHttpExecutionReader, createViemExecutionReader, type ViemExecutionClient } from "./execution-rpc.ts";

const txHash = ("0x" + "1".repeat(64)) as Hex;
const blockHash = ("0x" + "2".repeat(64)) as Hex;
const guard = getAddress("0x6268EB922444274C3Ee73d7F475a328f52c35c0F");
const executor = getAddress("0x8d49a12c60Dd950B083bDf1fD0b14CA5e7304B4C");

function fake(overrides: Partial<ViemExecutionClient> = {}): ViemExecutionClient {
  return {
    getChainId: async () => 9800,
    getTransaction: async () => ({ hash: txHash, chainId: 9800, to: guard, from: executor, input: "0xe751f271" as Hex, value: 0n }),
    getTransactionReceipt: async () => ({ transactionHash: txHash, status: "success", blockNumber: 500n, blockHash }),
    getBlock: async ({ blockNumber }) => ({ number: blockNumber, hash: blockHash, timestamp: 1_800_000_000n }),
    ...overrides,
  };
}

test("adapter maps the Diana public transaction, receipt, and block without mutating the client", async () => {
  const reader = createViemExecutionReader(fake());
  assert.equal(await reader.getChainId(), 9800);
  assert.deepEqual(await reader.getTransaction(txHash), {
    hash: txHash, chainId: 9800, to: guard, from: executor, input: "0xe751f271", value: 0n,
  });
  assert.deepEqual(await reader.getReceipt(txHash), {
    transactionHash: txHash, status: "success", blockNumber: 500n, blockHash,
  });
  assert.deepEqual(await reader.getBlock(500n), { number: 500n, hash: blockHash, timestamp: 1_800_000_000n });
});

test("only viem transaction-not-found errors map to null", async () => {
  const reader = createViemExecutionReader(fake({
    getTransaction: async () => { throw new TransactionNotFoundError({ hash: txHash }); },
  }));
  assert.equal(await reader.getTransaction(txHash), null);
});

test("only viem receipt-not-found errors map to null", async () => {
  const reader = createViemExecutionReader(fake({
    getTransactionReceipt: async () => { throw new TransactionReceiptNotFoundError({ hash: txHash }); },
  }));
  assert.equal(await reader.getReceipt(txHash), null);
});

test("RPC/network failures propagate rather than becoming unknown or pending", async () => {
  const networkFailure = new Error("connection reset");
  const txReader = createViemExecutionReader(fake({ getTransaction: async () => { throw networkFailure; } }));
  const receiptReader = createViemExecutionReader(fake({ getTransactionReceipt: async () => { throw networkFailure; } }));
  await assert.rejects(txReader.getTransaction(txHash), (error) => error === networkFailure);
  await assert.rejects(receiptReader.getReceipt(txHash), (error) => error === networkFailure);
});

test("missing block hash is rejected", async () => {
  const reader = createViemExecutionReader(fake({ getBlock: async ({ blockNumber }) => ({ number: blockNumber, hash: null, timestamp: 1n }) }));
  await assert.rejects(reader.getBlock(500n), /incomplete block/);
});

test("HTTP reader rejects cleartext external endpoints and accepts HTTPS or localhost", () => {
  assert.throws(() => createDianaHttpExecutionReader("http://rpc.example.invalid"), /HTTPS/);
  assert.throws(() => createDianaHttpExecutionReader("https://user:pass@evm-testnet.qore.host"), /credentials/);
  assert.throws(() => createDianaHttpExecutionReader("ftp://localhost:8545"), /unambiguous HTTP\(S\)|invalid/);
  assert.throws(() => createDianaHttpExecutionReader("http://localhost.evil.test:8545"), /HTTPS/);
  assert.throws(() => createDianaHttpExecutionReader("http:\\\\localhost:8545"), /invalid/);
  assert.doesNotThrow(() => createDianaHttpExecutionReader("https://evm-testnet.qore.host"));
  assert.doesNotThrow(() => createDianaHttpExecutionReader("http://localhost:8545"));
  assert.doesNotThrow(() => createDianaHttpExecutionReader("http://127.0.0.1:8545"));
});

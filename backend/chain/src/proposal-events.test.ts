import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, encodeEventTopics, getAddress, keccak256, parseAbi, parseAbiParameters, type Hex } from "viem";
import { createDianaHttpProposalEventReader, createProposalEventReader, type ProposalEventReader, type ProposalLog } from "./proposal-events.ts";

const guard = "0x6268EB922444274C3Ee73d7F475a328f52c35c0F" as const;
const proposer = getAddress("0x00000000000000000000000000000000000000a1");
const code = "0x6001600055" as const;
const codeHash = keccak256(code);
const snapshotHash = ("0x" + "1".repeat(64)) as Hex;
const deploymentBlock = 100n;
const eventAbi = parseAbi([
  "event ProposalCreated(bytes32 indexed proposalId,uint256 indexed nonce,address indexed proposer,uint64 expiry,uint8 required,bytes32 actionHash)",
]);
const hashAt = (number: bigint): Hex => ("0x" + number.toString(16).padStart(64, "0")) as Hex;

function proposalLog(nonce: bigint, blockNumber: bigint, logIndex: bigint): ProposalLog {
  const proposalId = ("0x" + nonce.toString(16).padStart(64, "0")) as Hex;
  const actionHash = ("0x" + "a".repeat(64)) as Hex;
  const topics = encodeEventTopics({ abi: eventAbi, eventName: "ProposalCreated", args: { proposalId, nonce, proposer } });
  const data = encodeAbiParameters(parseAbiParameters("uint64 expiry,uint8 required,bytes32 actionHash"), [2_000_000_000n, 2, actionHash]);
  return {
    address: guard,
    topics: topics.filter((topic): topic is Hex => typeof topic === "string"),
    data,
    blockNumber,
    blockHash: hashAt(blockNumber),
    transactionHash: hashAt(nonce),
    transactionIndex: 0n,
    logIndex,
  };
}

function fixture(overrides: Partial<ProposalEventReader> = {}): ProposalEventReader {
  return {
    getChainId: async () => 9800,
    getBlockNumber: async () => 104n,
    getBlock: async (number) => ({ number, hash: number === 104n ? snapshotHash : hashAt(number), timestamp: 1_800_000_000n }),
    getBytecode: async () => code,
    getProposalCreatedLogs: async (_address, from, to) => [proposalLog(1n, from, 0n)].filter((log) => log.blockNumber! <= to),
    ...overrides,
  };
}

function reader(source: ProposalEventReader, pageBlocks = 2n) {
  return createProposalEventReader(source, guard, codeHash, deploymentBlock, pageBlocks);
}

test("proposal HTTP reader rejects credentials, ambiguous schemes, and nonlocal cleartext", () => {
  assert.throws(() => createDianaHttpProposalEventReader(guard, "https://user:pass@evm-testnet.qore.host"), /credentials/);
  assert.throws(() => createDianaHttpProposalEventReader(guard, "ftp://localhost:8545"), /unambiguous HTTP\(S\)|HTTPS/);
  assert.throws(() => createDianaHttpProposalEventReader(guard, "http://localhost.evil.test:8545"), /HTTPS/);
  assert.throws(() => createDianaHttpProposalEventReader(guard, "http:\\\\localhost:8545"), /unambiguous HTTP\(S\)/);
  assert.doesNotThrow(() => createDianaHttpProposalEventReader(guard, "https://evm-testnet.qore.host"));
  assert.doesNotThrow(() => createDianaHttpProposalEventReader(guard, "http://localhost:8545"));
});

test("first page is block-bounded, ordered, pinned, and exposes continuation when incomplete", async () => {
  const queried: Array<[bigint, bigint]> = [];
  const api = reader(fixture({
    getProposalCreatedLogs: async (_address, from, to) => {
      queried.push([from, to]);
      return [proposalLog(2n, from, 1n), proposalLog(1n, from, 0n)];
    },
  }));
  const page = await api.list();
  assert.deepEqual(queried, [[100n, 101n]]);
  assert.equal(page.scannedFromBlock, 100n);
  assert.equal(page.scannedToBlock, 101n);
  assert.equal(page.complete, false);
  assert.ok(page.nextCursor);
  assert.equal(page.snapshot.hash, snapshotHash);
  assert.deepEqual(page.events.map((event) => event.nonce), [1n, 2n]);
});

test("empty bounded page remains incomplete and continuation keeps original snapshot", async () => {
  let requestedTo = 0n;
  let tipReads = 0;
  const source = fixture({
    getProposalCreatedLogs: async () => [],
    getBlockNumber: async () => { tipReads++; return 999n; },
    getBlock: async (number) => ({ number, hash: snapshotHash, timestamp: 1_800_000_000n }),
  });
  const api = reader(source);
  const first = await api.list();
  assert.equal(first.events.length, 0);
  assert.equal(first.complete, false);
  assert.ok(first.nextCursor);
  source.getProposalCreatedLogs = async (_address, _from, to) => { requestedTo = to; return []; };
  const second = await api.list(first.nextCursor);
  assert.equal(second.snapshot.number, 999n);
  assert.equal(second.snapshot.hash, snapshotHash);
  assert.equal(requestedTo, 103n);
  assert.equal(second.complete, false);
  assert.equal(tipReads, 1, "continuation must not silently move to a newer tip");
});

test("complete scan stops at its pinned snapshot and deduplicates log identities", async () => {
  const api = reader(fixture({
    getBlockNumber: async () => 101n,
    getBlock: async (number) => ({ number, hash: number === 100n ? hashAt(number) : snapshotHash, timestamp: 1_800_000_000n }),
    getProposalCreatedLogs: async () => {
      const one = proposalLog(1n, 100n, 0n);
      return [one, one];
    },
  }));
  const page = await api.list();
  assert.equal(page.complete, true);
  assert.equal(page.nextCursor, null);
  assert.equal(page.events.length, 1);
});

test("reader rejects wrong chain, wrong guard pin, invalid cursor, and snapshot reorg", async () => {
  await assert.rejects(reader(fixture({ getChainId: async () => 1 })).list(), /Diana EVM chain 9800/);
  await assert.rejects(createProposalEventReader(fixture(), guard, "0x" + "9".repeat(64), deploymentBlock, 2n).list(), /trusted deployment pin/);
  await assert.rejects(reader(fixture()).list("garbage"), /cursor is invalid/);

  let gets = 0;
  const reorg = fixture({
    getBlock: async (number) => ({ number, hash: ++gets === 1 ? snapshotHash : ("0x" + "2".repeat(64)) as Hex, timestamp: 1_800_000_000n }),
  });
  await assert.rejects(reader(reorg).list(), /reorganized/);
});

test("reader rejects noncanonical log block hashes even when snapshot remains canonical", async () => {
  const api = reader(fixture({
    getBlockNumber: async () => 100n,
    getBlock: async (number) => ({ number, hash: number === 100n ? snapshotHash : ("0x" + "3".repeat(64)) as Hex, timestamp: 1_800_000_000n }),
    getProposalCreatedLogs: async () => [proposalLog(1n, 100n, 0n)],
  }));
  await assert.rejects(api.list(), /event block hash is not canonical/);
});

test("continuation rejects a cursor whose timestamp no longer matches its pinned block", async () => {
  const api = reader(fixture());
  const first = await api.list();
  const prefix = "orriv-proposal-v1.";
  const cursor = JSON.parse(Buffer.from(first.nextCursor!.slice(prefix.length), "base64url").toString("utf8"));
  cursor.snapshotTimestamp = "1700000000";
  const forged = prefix + Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
  await assert.rejects(api.list(forged), /cursor is unknown or expired/);
});

test("continuation fails when the pinned block timestamp changes", async () => {
  let timestamp = 1_800_000_000n;
  const api = reader(fixture({
    getBlock: async (number) => ({ number, hash: number === 104n ? snapshotHash : hashAt(number), timestamp }),
  }));
  const first = await api.list();
  timestamp++;
  await assert.rejects(api.list(first.nextCursor!), /reorganized/);
});

test("continuation rejects tampered next-block cursor values", async () => {
  const api = reader(fixture());
  const first = await api.list();
  const prefix = "orriv-proposal-v1.";
  const cursor = JSON.parse(Buffer.from(first.nextCursor!.slice(prefix.length), "base64url").toString("utf8"));
  cursor.nextBlock = "104";
  const forged = prefix + Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
  await assert.rejects(api.list(forged), /cursor is unknown or expired/);
});

test("every event at a height must carry that height's canonical hash", async () => {
  const api = reader(fixture({
    getProposalCreatedLogs: async () => {
      const good = proposalLog(1n, 100n, 0n);
      const bad = { ...proposalLog(2n, 100n, 1n), blockHash: ("0x" + "f".repeat(64)) as Hex };
      return [good, bad];
    },
  }));
  await assert.rejects(api.list(), /event block hash is not canonical/);
});

test("same physical log identity with conflicting transaction or payload is malformed", async () => {
  const api = reader(fixture({
    getProposalCreatedLogs: async () => [proposalLog(1n, 100n, 0n), proposalLog(2n, 100n, 0n)],
  }));
  await assert.rejects(api.list(), /conflicting duplicate proposal log identity/);
});

test("cursor FIFO eviction permits long scans and preserves the active continuation", async () => {
  const source = fixture({
    getBlockNumber: async () => 5_000n,
    getBlock: async (number) => ({ number, hash: number === 5_000n ? snapshotHash : hashAt(number), timestamp: 1_800_000_000n }),
    getProposalCreatedLogs: async () => [],
  });
  const api = createProposalEventReader(source, guard, codeHash, 0n, 1n);
  let page = await api.list();
  const firstContinuation = page.nextCursor!;
  let lastContinuation = firstContinuation;
  for (let i = 1; i < 4_097; i++) {
    page = await api.list(lastContinuation);
    lastContinuation = page.nextCursor!;
  }
  await assert.rejects(api.list(firstContinuation), /cursor is unknown or expired/);
  const next = await api.list(lastContinuation);
  assert.equal(next.scannedFromBlock, 4_097n);
  assert.equal(next.complete, false);
});

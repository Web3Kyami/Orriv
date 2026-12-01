import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, encodeEventTopics, getAddress, keccak256, parseAbi, parseAbiParameters, type Hex } from "viem";
import { createDianaHttpProposalEventReader, createProposalEventReader, createProposalHistoryReader, type ProposalCursorStore, type ProposalEventReader, type ProposalHistoryEventReader, type ProposalLog } from "./proposal-events.ts";

const guard = "0x6268EB922444274C3Ee73d7F475a328f52c35c0F" as const;
const proposer = getAddress("0x00000000000000000000000000000000000000a1");
const code = "0x6001600055" as const;
const codeHash = keccak256(code);
const snapshotHash = ("0x" + "1".repeat(64)) as Hex;
const deploymentBlock = 100n;
const eventAbi = parseAbi([
  "event ProposalCreated(bytes32 indexed proposalId,uint256 indexed nonce,address indexed proposer,uint64 expiry,uint8 required,bytes32 actionHash)",
  "event ApprovalRecorded(bytes32 indexed proposalId,address indexed signer,bytes32 fingerprint,uint8 approvals)",
  "event ProposalExecuted(bytes32 indexed proposalId,uint8 kind,address indexed target)",
  "event ProposalCancelled(bytes32 indexed proposalId,address indexed by)",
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

function guardEventLog(eventName: "ApprovalRecorded" | "ProposalExecuted" | "ProposalCancelled", blockNumber: bigint, logIndex: bigint): ProposalLog {
  const proposalId = hashAt(55n);
  const topics = eventName === "ApprovalRecorded"
    ? encodeEventTopics({ abi: eventAbi, eventName, args: { proposalId, signer: proposer } })
    : eventName === "ProposalExecuted"
      ? encodeEventTopics({ abi: eventAbi, eventName, args: { proposalId, target: proposer } })
      : encodeEventTopics({ abi: eventAbi, eventName, args: { proposalId, by: proposer } });
  const data = eventName === "ApprovalRecorded"
    ? encodeAbiParameters(parseAbiParameters("bytes32 fingerprint,uint8 approvals"), [hashAt(77n), 2])
    : eventName === "ProposalExecuted"
      ? encodeAbiParameters(parseAbiParameters("uint8 kind"), [1])
      : "0x";
  return { address: guard, topics: topics.filter((topic): topic is Hex => typeof topic === "string"), data,
    blockNumber, blockHash: hashAt(blockNumber), transactionHash: hashAt(9n), transactionIndex: 0n, logIndex };
}

function fixture(overrides: Partial<ProposalEventReader & ProposalHistoryEventReader> = {}): ProposalEventReader & ProposalHistoryEventReader {
  return {
    getChainId: async () => 9800,
    getBlockNumber: async () => 104n,
    getBlock: async (number) => ({ number, hash: number === 104n ? snapshotHash : hashAt(number), timestamp: 1_800_000_000n }),
    getBytecode: async () => code,
    getProposalCreatedLogs: async (_address, from, to) => [proposalLog(1n, from, 0n)].filter((log) => log.blockNumber! <= to),
    getProposalLogs: async (_address, from, to) => [proposalLog(1n, from, 0n)].filter((log) => log.blockNumber! <= to),
    ...overrides,
  };
}

function reader(source: ProposalEventReader & ProposalHistoryEventReader, pageBlocks = 2n) {
  return createProposalHistoryReader(source, guard, codeHash, deploymentBlock, pageBlocks);
}

test("proposal HTTP reader rejects credentials, ambiguous schemes, and nonlocal cleartext", () => {
  assert.throws(() => createDianaHttpProposalEventReader(guard, "https://user:pass@evm-testnet.qore.host"), /credentials/);
  assert.throws(() => createDianaHttpProposalEventReader(guard, "ftp://localhost:8545"), /unambiguous HTTP\(S\)|HTTPS/);
  assert.throws(() => createDianaHttpProposalEventReader(guard, "http://localhost.evil.test:8545"), /HTTPS/);
  assert.throws(() => createDianaHttpProposalEventReader(guard, "http:\\\\localhost:8545"), /unambiguous HTTP\(S\)/);
  assert.doesNotThrow(() => createDianaHttpProposalEventReader(guard, "https://evm-testnet.qore.host"));
  assert.doesNotThrow(() => createDianaHttpProposalEventReader(guard, "http://localhost:8545"));
});

test("first page is block-bounded, ordered across guard event types, pinned, and exposes continuation", async () => {
  const queried: Array<[bigint, bigint]> = [];
  const api = reader(fixture({
    getProposalLogs: async (_address, from, to) => {
      queried.push([from, to]);
      return [guardEventLog("ProposalCancelled", from, 2n), proposalLog(2n, from, 1n), proposalLog(1n, from, 0n), guardEventLog("ApprovalRecorded", from, 3n), guardEventLog("ProposalExecuted", from, 4n)];
    },
  }));
  const page = await api.list();
  assert.deepEqual(queried, [[103n, 104n]]);
  assert.equal(page.scannedFromBlock, 103n);
  assert.equal(page.scannedToBlock, 104n);
  assert.equal(page.complete, false);
  assert.ok(page.nextCursor);
  assert.equal(page.snapshot.hash, snapshotHash);
  assert.deepEqual(page.events.map((event) => event.eventName), ["ProposalExecuted", "ApprovalRecorded", "ProposalCancelled", "ProposalCreated", "ProposalCreated"]);
  assert.equal(page.events[2]?.eventName === "ProposalCancelled" ? page.events[2].by : null, proposer);
});

test("newest-first ordering is consistent across blocks, logs, and continuation pages", async () => {
  const events = [
    proposalLog(1n, 101n, 0n), proposalLog(2n, 102n, 0n),
    proposalLog(3n, 103n, 0n), proposalLog(4n, 104n, 0n), proposalLog(5n, 104n, 1n),
  ].map((log) => log.blockNumber === 104n ? { ...log, blockHash: snapshotHash } : log);
  const api = reader(fixture({ getProposalLogs: async (_address, from, to) => events.filter((event) => event.blockNumber! >= from && event.blockNumber! <= to) }));

  const newest = await api.list();
  assert.deepEqual(newest.events.map((event) => [event.blockNumber, event.logIndex]), [[104n, 1n], [104n, 0n], [103n, 0n]]);
  const older = await api.list(newest.nextCursor!);
  assert.deepEqual(older.events.map((event) => [event.blockNumber, event.logIndex]), [[102n, 0n], [101n, 0n]]);
});

test("same identity duplicate must agree on event type and decoded payload", async () => {
  const api = reader(fixture({ getProposalLogs: async () => [guardEventLog("ProposalCancelled", 103n, 0n), guardEventLog("ProposalExecuted", 103n, 0n)] }));
  await assert.rejects(api.list(), /conflicting duplicate proposal log identity/);
});

test("malformed approval event data fails closed", async () => {
  const malformed = guardEventLog("ApprovalRecorded", 100n, 0n);
  const api = reader(fixture({ getProposalLogs: async () => [{ ...malformed, data: "0x1234" }] }));
  await assert.rejects(api.list(), /could not be decoded/);
});

test("approval counters and execution kinds outside contract enums fail closed", async () => {
  const approval = guardEventLog("ApprovalRecorded", 100n, 0n);
  const invalidApproval = { ...approval, data: encodeAbiParameters(parseAbiParameters("bytes32 fingerprint,uint8 approvals"), [hashAt(77n), 0]) };
  await assert.rejects(reader(fixture({ getProposalLogs: async () => [invalidApproval] })).list(), /approval event fields are malformed/);
  const execution = guardEventLog("ProposalExecuted", 100n, 0n);
  const invalidKind = { ...execution, data: encodeAbiParameters(parseAbiParameters("uint8 kind"), [10]) };
  await assert.rejects(reader(fixture({ getProposalLogs: async () => [invalidKind] })).list(), /execution event fields are malformed/);
});

test("legacy creation reader keeps the original event object shape", async () => {
  const source = fixture();
  const page = await createProposalEventReader(source, guard, codeHash, deploymentBlock, 2n).list();
  assert.deepEqual(Object.keys(page.events[0]!).sort(), ["actionHash", "blockHash", "blockNumber", "expiry", "logIndex", "nonce", "proposer", "proposalId", "requiredApprovals", "transactionHash", "transactionIndex"].sort());
});

test("lifecycle events are rejected when their block hash is no longer canonical", async () => {
  const api = reader(fixture({
    getBlockNumber: async () => 100n,
    getBlock: async (number) => ({ number, hash: number === 100n ? snapshotHash : hashAt(number), timestamp: 1_800_000_000n }),
    getProposalLogs: async () => [guardEventLog("ProposalCancelled", 100n, 0n)],
  }));
  await assert.rejects(api.list(), /event block hash is not canonical/);
});

test("canonical block lookup must return the requested event height", async () => {
  let blockReads = 0;
  const api = reader(fixture({
    getBlockNumber: async () => 100n,
    getBlock: async (number) => ({ number: ++blockReads <= 2 ? number : 99n, hash: hashAt(100n), timestamp: 1_800_000_000n }),
    getProposalLogs: async () => [guardEventLog("ProposalCancelled", 100n, 0n)],
  }));
  await assert.rejects(api.list(), /event block hash is not canonical/);
});

test("empty bounded page remains incomplete and continuation keeps original snapshot", async () => {
  let requestedTo = 0n;
  let tipReads = 0;
  const source = fixture({
    getProposalLogs: async () => [],
    getBlockNumber: async () => { tipReads++; return 999n; },
    getBlock: async (number) => ({ number, hash: snapshotHash, timestamp: 1_800_000_000n }),
  });
  const api = reader(source);
  const first = await api.list();
  assert.equal(first.events.length, 0);
  assert.equal(first.complete, false);
  assert.ok(first.nextCursor);
  source.getProposalLogs = async (_address, _from, to) => { requestedTo = to; return []; };
  const second = await api.list(first.nextCursor);
  assert.equal(second.snapshot.number, 999n);
  assert.equal(second.snapshot.hash, snapshotHash);
  assert.equal(requestedTo, 997n);
  assert.equal(second.complete, false);
  assert.equal(tipReads, 1, "continuation must not silently move to a newer tip");
});

test("complete scan stops at its pinned snapshot and deduplicates log identities", async () => {
  const api = reader(fixture({
    getBlockNumber: async () => 101n,
    getBlock: async (number) => ({ number, hash: number === 100n ? hashAt(number) : snapshotHash, timestamp: 1_800_000_000n }),
    getProposalLogs: async () => {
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
    getProposalLogs: async () => [proposalLog(1n, 100n, 0n)],
  }));
  await assert.rejects(api.list(), /event block hash is not canonical/);
});

test("continuation rejects a cursor whose timestamp no longer matches its pinned block", async () => {
  const api = reader(fixture());
  const first = await api.list();
  const prefix = "orriv-proposal-v2.";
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
  const prefix = "orriv-proposal-v2.";
  const cursor = JSON.parse(Buffer.from(first.nextCursor!.slice(prefix.length), "base64url").toString("utf8"));
  cursor.nextBlock = "104";
  const forged = prefix + Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
  await assert.rejects(api.list(forged), /cursor is unknown or expired/);
});

test("every event at a height must carry that height's canonical hash", async () => {
  const api = reader(fixture({
    getProposalLogs: async () => {
      const good = proposalLog(1n, 103n, 0n);
      const bad = { ...proposalLog(2n, 103n, 1n), blockHash: ("0x" + "f".repeat(64)) as Hex };
      return [good, bad];
    },
  }));
  await assert.rejects(api.list(), /event block hash is not canonical/);
});

test("same physical log identity with conflicting transaction or payload is malformed", async () => {
  const api = reader(fixture({
    getProposalLogs: async () => [proposalLog(1n, 103n, 0n), proposalLog(2n, 103n, 0n)],
  }));
  await assert.rejects(api.list(), /conflicting duplicate proposal log identity/);
});

test("cursor FIFO eviction permits long scans and preserves the active continuation", async () => {
  const source = fixture({
    getBlockNumber: async () => 5_000n,
    getBlock: async (number) => ({ number, hash: number === 5_000n ? snapshotHash : hashAt(number), timestamp: 1_800_000_000n }),
    getProposalLogs: async () => [],
  });
  const api = createProposalHistoryReader(source, guard, codeHash, 0n, 1n);
  let page = await api.list();
  const firstContinuation = page.nextCursor!;
  let lastContinuation = firstContinuation;
  for (let i = 1; i < 4_097; i++) {
    page = await api.list(lastContinuation);
    lastContinuation = page.nextCursor!;
  }
  await assert.rejects(api.list(firstContinuation), /cursor is unknown or expired/);
  const next = await api.list(lastContinuation);
  assert.equal(next.scannedFromBlock, 903n);
  assert.equal(next.complete, false);
});

test("shared cursor storage lets independent reader instances continue the pinned scan", async () => {
  const entries = new Map<string, number>();
  const sharedStore: ProposalCursorStore = {
    async has(cursor) {
      const expiry = entries.get(cursor);
      if (expiry === undefined) return false;
      if (expiry <= Date.now()) { entries.delete(cursor); return false; }
      return true;
    },
    async remember(cursor, expiresAtMs, maxEntries) {
      entries.delete(cursor);
      while (entries.size >= maxEntries) entries.delete(entries.keys().next().value!);
      entries.set(cursor, expiresAtMs);
    },
  };
  const ranges: Array<[bigint, bigint]> = [];
  const source = fixture({ getProposalLogs: async (_address, from, to) => { ranges.push([from, to]); return []; } });
  const firstReader = createProposalHistoryReader(source, guard, codeHash, deploymentBlock, 2n, { cursorStore: sharedStore });
  const secondReader = createProposalHistoryReader(source, guard, codeHash, deploymentBlock, 2n, { cursorStore: sharedStore });
  const first = await firstReader.list();
  const second = await secondReader.list(first.nextCursor!);
  assert.deepEqual(ranges, [[103n, 104n], [101n, 102n]]);
  assert.equal(second.snapshot.number, 104n);
  assert.equal(second.scannedFromBlock, 101n);
  assert.ok(second.nextCursor);
});

test("cursor store errors fail closed on lookup and cursor issuance", async () => {
  const lookupFailure: ProposalCursorStore = {
    async has() { throw new Error("offline"); },
    async remember() {},
  };
  const normal = await reader(fixture()).list();
  await assert.rejects(createProposalHistoryReader(fixture(), guard, codeHash, deploymentBlock, 2n,
    { cursorStore: lookupFailure }).list(normal.nextCursor!), /cursor storage is unavailable/);

  const rememberFailure: ProposalCursorStore = {
    async has() { return false; },
    async remember() { throw new Error("offline"); },
  };
  await assert.rejects(createProposalHistoryReader(fixture(), guard, codeHash, deploymentBlock, 2n,
    { cursorStore: rememberFailure }).list(), /cursor storage is unavailable/);
});

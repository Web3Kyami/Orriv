import {
  createPublicClient,
  decodeEventLog,
  getAddress,
  http,
  isAddress,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { defineChain } from "viem";
import { DIANA_CHAIN_ID, DIANA_RPC_URL, type BlockSnapshot, ChainReadError } from "./index.ts";

const eventAbi = parseAbi([
  "event ProposalCreated(bytes32 indexed proposalId,uint256 indexed nonce,address indexed proposer,uint64 expiry,uint8 required,bytes32 actionHash)",
  "event ApprovalRecorded(bytes32 indexed proposalId,address indexed signer,bytes32 fingerprint,uint8 approvals)",
  "event ProposalExecuted(bytes32 indexed proposalId,uint8 kind,address indexed target)",
  "event ProposalCancelled(bytes32 indexed proposalId,address indexed by)",
]);
export const DEFAULT_PROPOSAL_PAGE_BLOCKS = 1_000n;
export const MAX_PROPOSAL_PAGE_BLOCKS = 5_000n;
const MAX_ISSUED_CURSORS = 4_096;
const PROPOSAL_CURSOR_TTL_MS = 15 * 60 * 1_000;

/**
 * Storage for cursors issued by a proposal history reader. Implementations must
 * atomically expire stale entries and enforce maxEntries on every remember call.
 * Shared stores let serverless instances continue pagination across requests.
 */
export interface ProposalCursorStore {
  has(cursor: string): Promise<boolean>;
  remember(cursor: string, expiresAtMs: number, maxEntries: number): Promise<void>;
}

export interface ProposalHistoryReaderOptions {
  cursorStore?: ProposalCursorStore;
}

class ProcessProposalCursorStore implements ProposalCursorStore {
  private readonly issued = new Map<string, number>();

  async has(cursor: string): Promise<boolean> {
    const expiresAt = this.issued.get(cursor);
    if (expiresAt === undefined) return false;
    if (expiresAt <= Date.now()) {
      this.issued.delete(cursor);
      return false;
    }
    return true;
  }

  async remember(cursor: string, expiresAtMs: number, maxEntries: number): Promise<void> {
    const now = Date.now();
    for (const [key, expiresAt] of this.issued) if (expiresAt <= now) this.issued.delete(key);
    this.issued.delete(cursor);
    while (this.issued.size >= maxEntries) {
      const oldest = this.issued.keys().next().value;
      if (oldest === undefined) break;
      this.issued.delete(oldest);
    }
    this.issued.set(cursor, expiresAtMs);
  }
}

export interface ProposalLog {
  address: string;
  topics: readonly string[];
  data: string;
  blockNumber: bigint | null;
  blockHash: string | null;
  transactionHash: string | null;
  transactionIndex: bigint | null;
  logIndex: bigint | null;
  removed?: boolean;
}

export interface ProposalEventReader {
  getChainId(): Promise<number>;
  getBlockNumber(): Promise<bigint>;
  getBlock(blockNumber: bigint): Promise<BlockSnapshot>;
  getBytecode(address: Address, block: BlockSnapshot): Promise<Hex | undefined>;
  getProposalCreatedLogs(address: Address, fromBlock: bigint, toBlock: bigint): Promise<readonly ProposalLog[]>;
}

export interface ProposalHistoryEventReader extends Omit<ProposalEventReader, "getProposalCreatedLogs"> {
  getProposalLogs(address: Address, fromBlock: bigint, toBlock: bigint): Promise<readonly ProposalLog[]>;
}

interface ProposalLogPosition {
  proposalId: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  transactionIndex: bigint;
  logIndex: bigint;
}

export interface ProposalCreatedEvent extends ProposalLogPosition {
  nonce: bigint;
  proposer: Address;
  expiry: bigint;
  requiredApprovals: number;
  actionHash: Hex;
}

export interface ProposalHistoryCreatedEvent extends ProposalCreatedEvent {
  eventName: "ProposalCreated";
}

export interface ApprovalRecordedEvent extends ProposalLogPosition {
  eventName: "ApprovalRecorded";
  signer: Address;
  fingerprint: Hex;
  approvals: number;
}

export interface ProposalExecutedEvent extends ProposalLogPosition {
  eventName: "ProposalExecuted";
  kind: number;
  target: Address;
}

export interface ProposalCancelledEvent extends ProposalLogPosition {
  eventName: "ProposalCancelled";
  by: Address;
}

export type ProposalHistoryEvent = ProposalHistoryCreatedEvent | ApprovalRecordedEvent | ProposalExecutedEvent | ProposalCancelledEvent;

export interface ProposalEventPage {
  chainId: typeof DIANA_CHAIN_ID;
  guard: Address;
  guardRuntimeCodeHash: Hex;
  snapshot: BlockSnapshot;
  scannedFromBlock: bigint;
  scannedToBlock: bigint;
  events: ProposalCreatedEvent[];
  complete: boolean;
  nextCursor: string | null;
}

export interface ProposalHistoryEventPage extends Omit<ProposalEventPage, "events"> {
  events: ProposalHistoryEvent[];
}

interface Cursor {
  version: 2;
  direction: "newest-first";
  guard: string;
  guardCodeHash: string;
  deploymentBlock: string;
  pageBlocks: string;
  snapshotNumber: string;
  snapshotHash: string;
  snapshotTimestamp: string;
  nextBlock: string;
}

function fail(code: ChainReadError["code"], message: string): never {
  throw new ChainReadError(code, message);
}

function checkedGuard(value: string): Address {
  if (!isAddress(value)) fail("INVALID_INPUT", "guard must be a 20-byte address");
  return getAddress(value);
}

function checkedCodeHash(value: string): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) fail("INVALID_INPUT", "trusted guard runtime hash must be bytes32");
  return value as Hex;
}

function encodeCursor(value: Cursor): string {
  return `orriv-proposal-v2.${Buffer.from(JSON.stringify(value), "utf8").toString("base64url")}`;
}

function decodeCursor(value: string): Cursor {
  try {
    if (value.length > 2_048 || !value.startsWith("orriv-proposal-v2.")) throw new Error();
    const decoded = Buffer.from(value.slice("orriv-proposal-v2.".length), "base64url").toString("utf8");
    const cursor = JSON.parse(decoded) as Partial<Cursor>;
    if (cursor.version !== 2 || cursor.direction !== "newest-first" || typeof cursor.guard !== "string" || typeof cursor.guardCodeHash !== "string"
      || typeof cursor.deploymentBlock !== "string" || typeof cursor.pageBlocks !== "string"
      || typeof cursor.snapshotNumber !== "string" || typeof cursor.snapshotHash !== "string"
      || typeof cursor.snapshotTimestamp !== "string" || typeof cursor.nextBlock !== "string") throw new Error();
    for (const field of [cursor.deploymentBlock, cursor.pageBlocks, cursor.snapshotNumber, cursor.snapshotTimestamp, cursor.nextBlock]) {
      if (!/^\d{1,78}$/.test(field)) throw new Error();
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(cursor.guard) || !/^0x[0-9a-fA-F]{64}$/.test(cursor.guardCodeHash)
      || !/^0x[0-9a-fA-F]{64}$/.test(cursor.snapshotHash)) throw new Error();
    if (BigInt(cursor.pageBlocks) < 1n || BigInt(cursor.pageBlocks) > MAX_PROPOSAL_PAGE_BLOCKS
      || BigInt(cursor.snapshotTimestamp) > (1n << 64n) - 1n) throw new Error();
    return cursor as Cursor;
  } catch {
    fail("INVALID_INPUT", "proposal event cursor is invalid");
  }
}

function decodeProposalLog(log: ProposalLog, guard: Address, snapshot: BlockSnapshot): ProposalHistoryEvent {
  if (log.removed === true || log.blockNumber === null || log.blockNumber < 0n || log.blockNumber > snapshot.number
    || !log.blockHash || !/^0x[0-9a-fA-F]{64}$/.test(log.blockHash)
    || !log.transactionHash || !/^0x[0-9a-fA-F]{64}$/.test(log.transactionHash)
    || log.transactionIndex === null || log.transactionIndex < 0n || log.logIndex === null || log.logIndex < 0n
    || !isAddress(log.address) || getAddress(log.address) !== guard) {
    fail("MALFORMED_CHAIN_DATA", "proposal event log is incomplete or outside the pinned guard");
  }
  try {
    const decoded = decodeEventLog({ abi: eventAbi, data: log.data as Hex, topics: log.topics as [Hex, ...Hex[]], strict: true });
    const args = decoded.args as Record<string, unknown>;
    if (typeof args.proposalId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(args.proposalId)) fail("MALFORMED_CHAIN_DATA", "proposal event fields are malformed");
    const position = { eventName: decoded.eventName, proposalId: args.proposalId as Hex, blockNumber: log.blockNumber,
      blockHash: log.blockHash as Hex, transactionHash: log.transactionHash as Hex,
      transactionIndex: log.transactionIndex, logIndex: log.logIndex };
    switch (decoded.eventName) {
      case "ProposalCreated":
        if (typeof args.nonce !== "bigint" || typeof args.proposer !== "string" || !isAddress(args.proposer)
          || typeof args.expiry !== "bigint" || typeof args.required !== "number" || args.required < 1 || args.required > 16
          || typeof args.actionHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(args.actionHash)) fail("MALFORMED_CHAIN_DATA", "proposal event fields are malformed");
        return { ...position, eventName: decoded.eventName, nonce: args.nonce, proposer: getAddress(args.proposer), expiry: args.expiry, requiredApprovals: args.required, actionHash: args.actionHash as Hex };
      case "ApprovalRecorded":
        if (typeof args.signer !== "string" || !isAddress(args.signer) || typeof args.fingerprint !== "string"
          || !/^0x[0-9a-fA-F]{64}$/.test(args.fingerprint) || typeof args.approvals !== "number" || args.approvals < 1 || args.approvals > 16) fail("MALFORMED_CHAIN_DATA", "approval event fields are malformed");
        return { ...position, eventName: decoded.eventName, signer: getAddress(args.signer), fingerprint: args.fingerprint as Hex, approvals: args.approvals };
      case "ProposalExecuted":
        if (typeof args.kind !== "number" || args.kind < 0 || args.kind > 9 || typeof args.target !== "string" || !isAddress(args.target)) fail("MALFORMED_CHAIN_DATA", "execution event fields are malformed");
        return { ...position, eventName: decoded.eventName, kind: args.kind, target: getAddress(args.target) };
      case "ProposalCancelled":
        if (typeof args.by !== "string" || !isAddress(args.by)) fail("MALFORMED_CHAIN_DATA", "cancellation event fields are malformed");
        return { ...position, eventName: decoded.eventName, by: getAddress(args.by) };
    }
  } catch (error) {
    if (error instanceof ChainReadError) throw error;
    fail("MALFORMED_CHAIN_DATA", "proposal event ABI could not be decoded");
  }
}

export function createProposalHistoryReader(
  reader: ProposalHistoryEventReader,
  guardText: string,
  trustedGuardRuntimeCodeHash: string,
  guardDeploymentBlock: bigint,
  pageBlocks: bigint = DEFAULT_PROPOSAL_PAGE_BLOCKS,
  options: ProposalHistoryReaderOptions = {},
) {
  const guard = checkedGuard(guardText);
  const trustedCodeHash = checkedCodeHash(trustedGuardRuntimeCodeHash);
  if (guardDeploymentBlock < 0n) fail("INVALID_INPUT", "guard deployment block must be nonnegative");
  if (pageBlocks < 1n || pageBlocks > MAX_PROPOSAL_PAGE_BLOCKS) fail("INVALID_INPUT", "proposal event page size is outside safe bounds");
  const cursorStore = options.cursorStore ?? new ProcessProposalCursorStore();

  async function cursorStoreCall<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch { fail("CHAIN_UNAVAILABLE", "proposal event cursor storage is unavailable; restart pagination when storage recovers"); }
  }

  async function assertNetworkAndPin(snapshot: BlockSnapshot): Promise<void> {
    try {
      if (await reader.getChainId() !== DIANA_CHAIN_ID) fail("WRONG_NETWORK", `expected Diana EVM chain ${DIANA_CHAIN_ID}`);
      const runtime = await reader.getBytecode(guard, snapshot);
      if (!runtime || keccak256(runtime).toLowerCase() !== trustedCodeHash.toLowerCase()) {
        fail("MALFORMED_CHAIN_DATA", "guard runtime code does not match the trusted deployment pin");
      }
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", "Diana guard event read failed");
    }
  }

  async function assertCanonical(snapshot: BlockSnapshot): Promise<void> {
    try {
      const current = await reader.getBlock(snapshot.number);
      if (current.number !== snapshot.number || current.hash.toLowerCase() !== snapshot.hash.toLowerCase()
        || current.timestamp !== snapshot.timestamp) {
        fail("CHAIN_UNAVAILABLE", "proposal event snapshot was reorganized; restart pagination");
      }
    } catch (error) {
      if (error instanceof ChainReadError) throw error;
      fail("CHAIN_UNAVAILABLE", "proposal event snapshot canonicality could not be confirmed");
    }
  }

  async function list(cursorText?: string): Promise<ProposalHistoryEventPage> {
    let snapshot: BlockSnapshot;
    let nextBlock = 0n;
    if (cursorText !== undefined) {
      const cursor = decodeCursor(cursorText);
      if (!await cursorStoreCall(() => cursorStore.has(cursorText))) fail("INVALID_INPUT", "proposal event cursor is unknown or expired; restart pagination from the deployment block");
      if (cursor.guard.toLowerCase() !== guard.toLowerCase()
        || cursor.guardCodeHash.toLowerCase() !== trustedCodeHash.toLowerCase()
        || BigInt(cursor.deploymentBlock) !== guardDeploymentBlock || BigInt(cursor.pageBlocks) !== pageBlocks) {
        fail("INVALID_INPUT", "proposal event cursor belongs to another guard or scan configuration");
      }
      snapshot = {
        number: BigInt(cursor.snapshotNumber),
        hash: cursor.snapshotHash as Hex,
        timestamp: BigInt(cursor.snapshotTimestamp),
      };
      nextBlock = BigInt(cursor.nextBlock);
      // The only valid exhausted cursor is deploymentBlock - 1. Values below
      // that would otherwise be accepted and silently treated as a full scan.
      if (nextBlock < guardDeploymentBlock - 1n || nextBlock > snapshot.number) fail("INVALID_INPUT", "proposal event cursor block is invalid");
    } else {
      try {
        const number = await reader.getBlockNumber();
        snapshot = await reader.getBlock(number);
        if (snapshot.number !== number || !/^0x[0-9a-fA-F]{64}$/.test(snapshot.hash)) fail("MALFORMED_CHAIN_DATA", "malformed proposal event snapshot");
        nextBlock = number;
      } catch (error) {
        if (error instanceof ChainReadError) throw error;
        fail("CHAIN_UNAVAILABLE", "Diana proposal event snapshot unavailable");
      }
    }
    if (snapshot.number < guardDeploymentBlock) fail("MALFORMED_CHAIN_DATA", "snapshot predates the configured guard deployment block");
    await assertNetworkAndPin(snapshot);
    await assertCanonical(snapshot);
    if (nextBlock < guardDeploymentBlock) {
      return {
        chainId: DIANA_CHAIN_ID,
        guard,
        guardRuntimeCodeHash: trustedCodeHash,
        snapshot,
        scannedFromBlock: guardDeploymentBlock,
        scannedToBlock: snapshot.number,
        events: [],
        complete: true,
        nextCursor: null,
      };
    }

    const toBlock = nextBlock;
    const fromBlock = toBlock - pageBlocks + 1n > guardDeploymentBlock ? toBlock - pageBlocks + 1n : guardDeploymentBlock;
    let logs: readonly ProposalLog[];
    try {
      logs = await reader.getProposalLogs(guard, fromBlock, toBlock);
    } catch {
      fail("CHAIN_UNAVAILABLE", "Diana proposal event page could not be read; continuation is unavailable");
    }
    const deduplicated = new Map<string, ProposalHistoryEvent>();
    for (const log of logs) {
      const event = decodeProposalLog(log, guard, snapshot);
      if (event.blockNumber < fromBlock || event.blockNumber > toBlock) fail("MALFORMED_CHAIN_DATA", "provider returned proposal event outside requested block range");
      const identity = `${event.blockHash.toLowerCase()}:${event.logIndex}`;
      const prior = deduplicated.get(identity);
      if (prior) {
        if (JSON.stringify(prior, (_, value) => typeof value === "bigint" ? value.toString() : value) !== JSON.stringify(event, (_, value) => typeof value === "bigint" ? value.toString() : value)) {
          fail("MALFORMED_CHAIN_DATA", "conflicting duplicate proposal log identity");
        }
        continue;
      }
      deduplicated.set(identity, event);
    }
    const events = [...deduplicated.values()].sort((a, b) => a.blockNumber > b.blockNumber ? -1
      : a.blockNumber < b.blockNumber ? 1
        : a.transactionIndex > b.transactionIndex ? -1
          : a.transactionIndex < b.transactionIndex ? 1
            : a.logIndex > b.logIndex ? -1 : a.logIndex < b.logIndex ? 1 : 0);
    const eventBlocks = [...new Set(events.map((event) => event.blockNumber))];
    for (const eventBlock of eventBlocks) {
      try {
        const canonical = await reader.getBlock(eventBlock);
        const sameBlockEvents = events.filter((event) => event.blockNumber === eventBlock);
        if (canonical.number !== eventBlock || !/^0x[0-9a-fA-F]{64}$/.test(canonical.hash)
          || sameBlockEvents.some((event) => canonical.hash.toLowerCase() !== event.blockHash.toLowerCase())) {
          fail("CHAIN_UNAVAILABLE", "proposal event block hash is not canonical; restart pagination");
        }
      } catch (error) {
        if (error instanceof ChainReadError) throw error;
        fail("CHAIN_UNAVAILABLE", "proposal event block canonicality could not be confirmed");
      }
    }
    await assertCanonical(snapshot);
    const following = fromBlock - 1n;
    const complete = fromBlock === guardDeploymentBlock;
    const expiresAtMs = Date.now() + PROPOSAL_CURSOR_TTL_MS;
    if (cursorText) await cursorStoreCall(() => cursorStore.remember(cursorText, expiresAtMs, MAX_ISSUED_CURSORS));
    const nextCursor = complete ? null : encodeCursor({
      version: 2,
      direction: "newest-first",
      guard: guard.toLowerCase(),
      guardCodeHash: trustedCodeHash.toLowerCase(),
      deploymentBlock: guardDeploymentBlock.toString(),
      pageBlocks: pageBlocks.toString(),
      snapshotNumber: snapshot.number.toString(),
      snapshotHash: snapshot.hash.toLowerCase(),
      snapshotTimestamp: snapshot.timestamp.toString(),
      nextBlock: following.toString(),
    });
    if (nextCursor) await cursorStoreCall(() => cursorStore.remember(nextCursor, expiresAtMs, MAX_ISSUED_CURSORS));
    return { chainId: DIANA_CHAIN_ID, guard, guardRuntimeCodeHash: trustedCodeHash, snapshot, scannedFromBlock: fromBlock, scannedToBlock: toBlock, events, complete, nextCursor };
  }

  return { list };
}

export function createProposalEventReader(
  reader: ProposalEventReader,
  guardText: string,
  trustedGuardRuntimeCodeHash: string,
  guardDeploymentBlock: bigint,
  pageBlocks: bigint = DEFAULT_PROPOSAL_PAGE_BLOCKS,
  options: ProposalHistoryReaderOptions = {},
) {
  const history = createProposalHistoryReader({ ...reader, getProposalLogs: reader.getProposalCreatedLogs }, guardText,
    trustedGuardRuntimeCodeHash, guardDeploymentBlock, pageBlocks, options);
  return {
    async list(cursor?: string): Promise<Omit<ProposalEventPage, "events"> & { events: ProposalCreatedEvent[] }> {
      const page = await history.list(cursor);
      return { ...page, events: page.events.map((event) => {
        if (event.eventName !== "ProposalCreated") fail("MALFORMED_CHAIN_DATA", "creation-only proposal reader received a non-creation event");
        const { eventName: _eventName, ...createdEvent } = event;
        return createdEvent;
      }) };
    },
  };
}

const dianaChain = defineChain({
  id: DIANA_CHAIN_ID,
  name: "QoreChain Diana",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: [DIANA_RPC_URL] } },
});

export function createDianaHttpProposalEventReader(guardText: string, rpcUrl: string = DIANA_RPC_URL): ProposalEventReader & ProposalHistoryEventReader {
  const guard = checkedGuard(guardText);
  let client;
  try {
    if (!/^https?:\/\//i.test(rpcUrl) || /[\\\s]/.test(rpcUrl)) fail("INVALID_INPUT", "RPC URL must use an unambiguous HTTP(S) URL");
    const url = new URL(rpcUrl);
    if (url.username || url.password) fail("INVALID_INPUT", "RPC URL must not contain credentials");
    const localHttp = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    if (url.protocol !== "https:" && !localHttp) fail("INVALID_INPUT", "RPC URL must use HTTPS except for exact localhost or 127.0.0.1 HTTP endpoints");
    client = createPublicClient({ chain: dianaChain, transport: http(rpcUrl, { timeout: 12_000 }) });
  } catch (error) {
    if (error instanceof ChainReadError) throw error;
    fail("INVALID_INPUT", "RPC URL is invalid");
  }
  return {
    getChainId: () => client.getChainId(),
    getBlockNumber: () => client.getBlockNumber(),
    getBlock: async (blockNumber) => {
      const block = await client.getBlock({ blockNumber });
      if (!block.hash) fail("MALFORMED_CHAIN_DATA", "Diana returned a block without a hash");
      return { number: block.number, hash: block.hash, timestamp: block.timestamp };
    },
    getBytecode: (address, snapshot) => client.getBytecode({ address, blockHash: snapshot.hash, requireCanonical: true }),
    getProposalCreatedLogs: async (address, fromBlock, toBlock) => {
      const logs = await client.getLogs({ address, event: eventAbi[0], fromBlock, toBlock });
      return logs.map((log) => ({
        address: log.address,
        topics: log.topics,
        data: log.data,
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        transactionHash: log.transactionHash,
        transactionIndex: log.transactionIndex === null ? null : BigInt(log.transactionIndex),
        logIndex: log.logIndex === null ? null : BigInt(log.logIndex),
        removed: log.removed,
      }));
    },
    getProposalLogs: async (address, fromBlock, toBlock) => {
      const logs = await client.getLogs({ address, events: eventAbi, fromBlock, toBlock });
      return logs.map((log) => ({ address: log.address, topics: log.topics, data: log.data, blockNumber: log.blockNumber,
        blockHash: log.blockHash, transactionHash: log.transactionHash,
        transactionIndex: log.transactionIndex === null ? null : BigInt(log.transactionIndex),
        logIndex: log.logIndex === null ? null : BigInt(log.logIndex), removed: log.removed }));
    },
  };
}

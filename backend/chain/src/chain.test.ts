import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, getAddress, keccak256, parseAbiParameters, type Hex } from "viem";
import { createDianaGateway, createDianaHttpReader, findTargetRegistrationHash, forwardRegistrationLogRanges, type ChainReader } from "./index.ts";

const guard = "0x6268EB922444274C3Ee73d7F475a328f52c35c0F" as const;
const pause = "0x973Db53F7A99C8FD3B19790dd37A814C48367ca9" as const;
const registry = "0x4E6813745cf00A054D4F4C40C252C0D9B1faB5B8" as const;
const signerA = getAddress("0x00000000000000000000000000000000000000a1");
const signerB = getAddress("0x00000000000000000000000000000000000000b2");
const executor = getAddress("0x00000000000000000000000000000000000000e0");
const blockHash = `0x${"1".repeat(64)}` as const;
const code = "0x6001600055" as const;
const codeHash = keccak256(code);
const keyA = `0x${"aa".repeat(2592)}` as const;
const keyB = `0x${"bb".repeat(2592)}` as const;
const fpA = keccak256(keyA);
const fpB = keccak256(keyB);

function abiWord(value: bigint): string {
  return value.toString(16).padStart(64, "0");
}

function workspaceNameReturnBytes(bytes: Uint8Array): Hex {
  const body = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const paddedBody = body.padEnd(Math.ceil(bytes.length / 32) * 64, "0");
  return ("0x" + abiWord(32n) + abiWord(BigInt(bytes.length)) + paddedBody) as Hex;
}

function workspaceNameReturn(name: string): Hex {
  return workspaceNameReturnBytes(new TextEncoder().encode(name));
}

function fixture(overrides: Partial<ChainReader> = {}): ChainReader {
  const guardReads: Record<string, unknown> = {
    workspaceId: guard,
    workspaceName: "Orriv Diana",
    authorizedExecutor: executor,
    policyEpoch: 4n,
    pauseThreshold: 1,
    unpauseThreshold: 2,
    registryThreshold: 2,
    governanceThreshold: 2,
    signerCount: 2n,
    signerAt: (index: bigint) => index === 0n ? signerA : signerB,
    isSigner: () => true,
    signerEligibility: (address: string) => address === signerA
      ? [true, true, fpA]
      : [true, true, fpB],
    pauseTargetCount: 1n,
    pauseTargetAt: pause,
    registryTargetCount: 1n,
    registryTargetAt: registry,
    isPauseTarget: (address: string) => address === pause,
    isRegistryTarget: (address: string) => address === registry,
    proposalStatus: 1,
    approvalFingerprint: () => `0x${"0".repeat(64)}`,
  };
  const reader: ChainReader = {
    getChainId: async () => 9800,
    getBlockNumber: async () => 123n,
    getBlock: async () => ({ number: 123n, hash: blockHash, timestamp: 1_800_000_000n }),
    getBytecode: async () => code,
    readWorkspaceNameRaw: async () => workspaceNameReturn("Orriv Diana"),
    readGuard: async (_guard, name, args) => {
      const value = guardReads[name];
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown)(...(args ?? [])) : value;
    },
    readTarget: async (_address, name) => name === "guard" ? guard : name === "paused" ? false : false,
    readKeyStatus: async (address) => address === signerA
      ? [true, 1, keyA, true]
      : [true, 1, keyB, true],
    readTargetRegistrationCodeHash: async () => codeHash,
    ...overrides,
  };
  return reader;
}

test("workspace reads authoritative Diana policy, eligible keys, target wiring, and one block snapshot", async () => {
  const snapshot = await createDianaGateway(fixture(), guard, codeHash, {
    [pause.toLowerCase()]: codeHash,
    [registry.toLowerCase()]: codeHash,
  }).getWorkspace();
  assert.equal(snapshot.chainId, 9800);
  assert.equal(snapshot.guard.workspaceId, guard);
  assert.equal(snapshot.guard.workspaceName, "Orriv Diana");
  assert.equal(snapshot.policy.epoch, 4n);
  assert.deepEqual(snapshot.signers.map((s) => s.eligible), [true, true]);
  assert.deepEqual(snapshot.targets.map((t) => t.registered), [true, true]);
  assert.ok(snapshot.targets.every((target) => target.guard === guard && target.runtimeCodeHash.length === 66));
  assert.ok(snapshot.targets.every((target) => target.compatibilityAssurance === "caller-pinned-runtime-match"));
  assert.ok(snapshot.targets.every((target) => target.proxySafety === "unverified"));
  assert.equal(snapshot.block.number, 123n);
});

test("workspace overlaps independent Diana reads while preserving canonical snapshot and evidence", async () => {
  const base = fixture();
  let activeReads = 0;
  let peakReads = 0;
  const delayed = async <T>(read: () => Promise<T>): Promise<T> => {
    activeReads++;
    peakReads = Math.max(peakReads, activeReads);
    try {
      await new Promise(resolve => setTimeout(resolve, 2));
      return await read();
    } finally {
      activeReads--;
    }
  };
  const reader: ChainReader = {
    ...base,
    getBytecode: (...args) => delayed(() => base.getBytecode(...args)),
    readWorkspaceNameRaw: (...args) => delayed(() => base.readWorkspaceNameRaw(...args)),
    readGuard: (...args) => delayed(() => base.readGuard(...args)),
    readTarget: (...args) => delayed(() => base.readTarget(...args)),
    readKeyStatus: (...args) => delayed(() => base.readKeyStatus(...args)),
    readTargetRegistrationCodeHash: (...args) => delayed(() => base.readTargetRegistrationCodeHash(...args)),
  };
  const snapshot = await createDianaGateway(reader, guard, codeHash).getWorkspace();
  assert.ok(peakReads > 1, "independent block-pinned reads should overlap");
  assert.ok(peakReads <= 4, `gateway RPC fanout exceeded its ceiling: ${peakReads}`);
  assert.equal(snapshot.block.number, 123n);
  assert.deepEqual(snapshot.signers.map(signer => signer.address), [signerA, signerB]);
  assert.deepEqual(snapshot.targets.map(target => target.address), [pause, registry]);
  assert.ok(snapshot.targets.every(target => target.runtimeCodeHash === codeHash));
});

test("workspace names preserve valid Unicode UTF-8 byte-for-byte up to the 1024-byte contract limit", async () => {
  const base = fixture();
  const names = ["長い名前".repeat(30) + " 🛰️", "woman technologist 👩‍💻", "é", "e\u0301", "界".repeat(341), "x".repeat(1024)];
  for (const name of names) {
    const bytes = new TextEncoder().encode(name).length;
    assert.ok(bytes <= 1024, `test name should fit: ${bytes}`);
    const snapshot = await createDianaGateway({
      ...base,
      readWorkspaceNameRaw: async () => workspaceNameReturn(name),
    }, guard, codeHash).getWorkspace();
    assert.equal(snapshot.guard.workspaceName, name);
  }
  assert.equal(new TextEncoder().encode(names[0]!).length, 368);
});

test("workspace names reject oversized UTF-8, controls, line separators, and bidi controls", async () => {
  const invalid = [
    "x".repeat(1025), "界".repeat(342),
    "line\nfeed", "\u0000", "\u007f", "\u0085", "\u009f",
    "\u061c", "\u200e", "\u200f", "\u202a", "\u202e", "\u2066", "\u2069",
    "\u2028", "\u2029",
  ];
  const base = fixture();
  for (const name of invalid) {
    const gateway = createDianaGateway({
      ...base,
      readWorkspaceNameRaw: async () => workspaceNameReturn(name),
    }, guard, codeHash);
    await assert.rejects(gateway.getWorkspace(), /malformed workspace name/);
  }
});

test("workspace name raw ABI reader rejects malformed UTF-8 and noncanonical ABI layouts", async () => {
  const malformedUtf8 = [
    Uint8Array.of(0xff),
    Uint8Array.of(0xc0, 0x80),
    Uint8Array.of(0xed, 0xa0, 0x80),
    Uint8Array.of(0xe2, 0x82),
    Uint8Array.of(0xf4, 0x90, 0x80, 0x80),
  ].map(workspaceNameReturnBytes);
  const validHex = workspaceNameReturn("A");
  const offsetMismatch = ("0x" + abiWord(64n) + abiWord(1n) + "41" + "00".repeat(31)) as Hex;
  const truncated = ("0x" + abiWord(32n) + abiWord(2n) + "41") as Hex;
  const nonzeroPadding = (validHex.slice(0, -2) + "01") as Hex;
  const trailingData = (validHex + "00".repeat(32)) as Hex;
  for (const raw of [...malformedUtf8, offsetMismatch, truncated, nonzeroPadding, trailingData, "0x123" as Hex]) {
    const base = fixture({ readWorkspaceNameRaw: async () => raw });
    const gateway = createDianaGateway(base, guard, codeHash);
    await assert.rejects(gateway.getWorkspace(), /malformed workspace name ABI or UTF-8 data/);
  }
});

test("gateway rejects wrong chain instead of returning a partial workspace", async () => {
  const gateway = createDianaGateway(fixture({ getChainId: async () => 1 }), guard, codeHash);
  await assert.rejects(gateway.getWorkspace(), /Diana EVM chain 9800/);
});

test("Diana HTTP reader rejects credentials, ambiguous schemes, and nonlocal cleartext", () => {
  assert.throws(() => createDianaHttpReader(guard, 1n, "https://user:pass@evm-testnet.qore.host"), /credentials/);
  assert.throws(() => createDianaHttpReader(guard, 1n, "ftp://localhost:8545"), /unambiguous HTTP\(S\)|HTTPS/);
  assert.throws(() => createDianaHttpReader(guard, 1n, "http://localhost.evil.test:8545"), /HTTPS/);
  assert.throws(() => createDianaHttpReader(guard, 1n, "http:\\\\localhost:8545"), /unambiguous HTTP\(S\)/);
  assert.doesNotThrow(() => createDianaHttpReader(guard, 1n, "https://evm-testnet.qore.host"));
  assert.doesNotThrow(() => createDianaHttpReader(guard, 1n, "http://127.0.0.1:8545"));
});

test("gateway rejects an untrusted guard runtime hash", async () => {
  const gateway = createDianaGateway(fixture(), guard, `0x${"9".repeat(64)}`);
  await assert.rejects(gateway.getWorkspace(), /deployed guard runtime differs from the trusted runtime pin/);
});

test("gateway fails closed when a Diana RPC read is unavailable", async () => {
  const gateway = createDianaGateway(fixture({ readGuard: async () => { throw new Error("provider unavailable"); } }), guard, codeHash);
  await assert.rejects(gateway.getWorkspace(), /Diana guard read failed: workspaceId/);
});

test("gateway rejects a snapshot reorganized while its reads were in progress", async () => {
  let blockReads = 0;
  const reorgedHash = `0x${"2".repeat(64)}` as const;
  const gateway = createDianaGateway(fixture({
    getBlock: async () => ({ number: 123n, hash: ++blockReads === 1 ? blockHash : reorgedHash, timestamp: 1_800_000_000n }),
  }), guard, codeHash);
  await assert.rejects(gateway.getWorkspace(), /snapshot block was reorganized during the read/);
});

test("gateway rejects malformed key status instead of treating it as an eligible signer", async () => {
  const gateway = createDianaGateway(fixture({
    readKeyStatus: async () => [true, 1, "0x12", true],
  }), guard, codeHash);
  await assert.rejects(gateway.getWorkspace(), /registry and guard signer eligibility disagree/);
});

test("gateway fails closed when a listed target is no longer wired to the guard", async () => {
  const gateway = createDianaGateway(fixture({
    readTarget: async (_address, name) => name === "guard" ? executor : false,
  }), guard, codeHash);
  await assert.rejects(gateway.getWorkspace(), /target guard wiring/);
});

test("proposal quorum counts only current distinct matching key fingerprints", async () => {
  const zeroAddress = getAddress("0x0000000000000000000000000000000000000000");
  const zero32 = `0x${"0".repeat(64)}` as const;
  const actionParams = parseAbiParameters("uint8,address,address,bool,uint8,uint8,address,address,bytes32,bytes32,bytes32");
  const actionHash = keccak256(encodeAbiParameters(actionParams, [0, pause, zeroAddress, false, 0, 0, zeroAddress, zeroAddress, zero32, zero32, zero32]));
  const proposalParams = parseAbiParameters("uint256,address,uint64,uint256,uint64,address,bytes32");
  const id = keccak256(encodeAbiParameters(proposalParams, [9800n, guard, 4n, 3n, 1_800_000_100n, signerA, actionHash]));
  const guardReads: Partial<ChainReader> = {
    readGuard: async (_guard, name, args) => {
      if (name === "proposalStatus") return 1;
      if (name === "proposal") return {
        proposer: signerA,
        nonce: 3n,
        expiry: 1_800_000_100n,
        epoch: 4n,
        approvals: 2,
        required: 2,
        status: 1,
        action: {
          kind: 0,
          target: pause,
          account: zeroAddress,
          flag: false,
          thresholdKind: 0,
          threshold: 0,
          signer: zeroAddress,
          replacement: zeroAddress,
          cancelProposal: zero32,
          expectedFingerprint: zero32,
          expectedTargetCodeHash: zero32,
        },
      };
      if (name === "signerEligibility") return [true, true, fpA];
      if (name === "approvalFingerprint") return fpA;
      return fixture().readGuard(guard, name, args ?? [], { number: 123n, hash: blockHash, timestamp: 1_800_000_000n });
    },
    readKeyStatus: async () => [true, 1, keyA, true],
  };
  const gateway = createDianaGateway(fixture(guardReads), guard, codeHash);
  const proposal = await gateway.getProposal(id);
  assert.equal(proposal.validApprovalCount, 1);
  assert.equal(proposal.requiredApprovals, 2);
  assert.equal(proposal.quorumMet, false);
  assert.equal(proposal.status, "pending");
});

test("gateway rejects target whose runtime no longer matches the guard registration event", async () => {
  const gateway = createDianaGateway(fixture({
    readTargetRegistrationCodeHash: async () => `0x${"9".repeat(64)}`,
  }), guard, codeHash);
  await assert.rejects(gateway.getWorkspace(), /registered pause target runtime changed/);
});

test("registry entry inspection returns only the requested typed state at the pinned block", async () => {
  const gateway = createDianaGateway(fixture({
    readTarget: async (_address, name) => name === "guard" ? guard : name === "isEntryEnabled" ? true : false,
  }), guard, codeHash);
  const result = await gateway.readRegistryEntry(registry, signerA);
  assert.equal(result.account, signerA);
  assert.equal(result.enabled, true);
  assert.equal(result.block.number, 123n);
  assert.equal(result.target.registered, true);
  assert.equal(result.target.registryReadbackAvailable, true);
});

test("gateway does not imply target compatibility without a trusted immutable bundle pin", async () => {
  const snapshot = await createDianaGateway(fixture(), guard, codeHash).getWorkspace();
  assert.deepEqual(snapshot.targets.map((target) => target.compatibilityAssurance), ["unverified", "unverified"]);
  assert.deepEqual(snapshot.targets.map((target) => target.proxySafety), ["unverified", "unverified"]);
});

test("registration event lookup scans bounded chunks from an explicit deployment block", () => {
  const ranges = forwardRegistrationLogRanges(50_001n, 70_000n);
  assert.equal(ranges.length, 20);
  assert.equal(ranges[0]?.fromBlock, 50_001n);
  assert.equal(ranges[0]?.toBlock, 51_000n);
  assert.equal(ranges.at(-1)?.fromBlock, 69_001n);
  assert.equal(ranges.at(-1)?.toBlock, 70_000n);
  assert.equal(ranges.reduce((n, range) => n + range.toBlock - range.fromBlock + 1n, 0n), 20_000n);
  assert.equal(forwardRegistrationLogRanges(0n, 20_000n).length, 20);
});

test("early registration is found without scanning the full lifetime of a long-lived guard", async () => {
  const oldHash = `0x${"8".repeat(64)}` as const;
  const visited: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
  const found = await findTargetRegistrationHash("pause", 0n, 500_000n, async (range) => {
    visited.push(range);
    return range.fromBlock === 0n ? [{ targetKind: 3, codeHash: oldHash }] : [];
  }, 20_000n);
  assert.equal(found, oldHash);
  assert.equal(visited[0]?.fromBlock, 0n);
  assert.equal(visited.length, 1);
  assert.equal(visited.at(-1)?.toBlock, 999n);
});

test("missing registration beyond the configured scan budget is unavailable, not absent", async () => {
  let reads = 0;
  await assert.rejects(findTargetRegistrationHash("registry", 100n, 500_000n, async () => {
    reads++;
    return [];
  }, 1_500n), /bounded scan; history is incomplete/);
  assert.equal(reads, 2);
});

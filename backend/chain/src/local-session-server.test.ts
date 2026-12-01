import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server as HttpServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decodeFunctionData, encodeAbiParameters, getAddress, keccak256, parseAbi, parseAbiParameters, type Address, type Hex } from "viem";
import type { ChainReader, GuardReadName } from "./index.ts";
import { startLocalDianaSessionServer } from "./local-session-server.ts";
import type { ProposalHistoryEventReader } from "./proposal-events.ts";

const guard = getAddress("0x6268EB922444274C3Ee73d7F475a328f52c35c0F");
const accountA = getAddress("0x00000000000000000000000000000000000000a1");
const accountB = getAddress("0x00000000000000000000000000000000000000b2");
const accountC = getAddress("0x00000000000000000000000000000000000000c3");
const candidateSigner = getAddress("0x00000000000000000000000000000000000000d4");
const executor = getAddress("0x00000000000000000000000000000000000000e0");
const outsider = getAddress("0x00000000000000000000000000000000000000f0");
const code = "0x6001600055" as Hex;
const codeHash = keccak256(code);
const blockHash = `0x${"1".repeat(64)}` as Hex;
const zero32 = `0x${"0".repeat(64)}` as Hex;
const keyByAccount = new Map<Address, Hex>([
  [accountA, `0x${"aa".repeat(2592)}` as Hex],
  [accountB, `0x${"bb".repeat(2592)}` as Hex],
  [accountC, `0x${"cc".repeat(2592)}` as Hex],
  [candidateSigner, `0x${"dd".repeat(2592)}` as Hex],
]);
const fingerprintByAccount = new Map([...keyByAccount].map(([account, key]) => [account, keccak256(key)]));

async function certificate() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "orriv-local-session-"));
  const keyPath = path.join(directory, "key.pem");
  const certPath = path.join(directory, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    "-keyout", keyPath, "-out", certPath,
  ], { stdio: "ignore" });
  return { directory, key: await readFile(keyPath), cert: await readFile(certPath) };
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("could not reserve local port");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function listen(server: HttpServer): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind TCP");
  return address.port;
}

async function close(server: HttpServer | https.Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function makeChainReader() {
  let activeSigners: Address[] = [accountA, accountB, accountC];
  let revokeAfterHistoryRead = false;
  let proposalRecord: Record<string, unknown> | null = null;
  const workspaceName = encodeAbiParameters(parseAbiParameters("string"), ["Orriv Diana"]) as Hex;
  const reader: ChainReader = {
    getChainId: async () => 9800,
    getBlockNumber: async () => 123n,
    getBlock: async number => ({ number, hash: blockHash, timestamp: 1_800_000_000n }),
    getBytecode: async () => code,
    readWorkspaceNameRaw: async () => workspaceName,
    readGuard: async (_address, name: GuardReadName, args) => {
      switch (name) {
        case "workspaceId": return guard;
        case "authorizedExecutor": return executor;
        case "policyEpoch": return 4n;
        case "pauseThreshold": return 1;
        case "unpauseThreshold": return 2;
        case "registryThreshold": return 2;
        case "governanceThreshold": return 2;
        case "signerCount": return BigInt(activeSigners.length);
        case "signerAt": return activeSigners[Number(args[0])];
        case "isSigner": return activeSigners.some(signer => signer.toLowerCase() === String(args[0]).toLowerCase());
        case "signerEligibility": {
          const address = String(args[0]).toLowerCase();
          const member = activeSigners.some(signer => signer.toLowerCase() === address);
          const fingerprint = fingerprintByAccount.get(getAddress(address)) ?? zero32;
          return [member, member, member ? fingerprint : zero32];
        }
        case "proposal": return proposalRecord;
        case "proposalStatus": return proposalRecord?.status;
        case "approvalFingerprint": return zero32;
        case "pauseTargetCount": return 0n;
        case "registryTargetCount": return 0n;
        default: throw new Error(`unexpected gateway read ${name}`);
      }
    },
    readTarget: async () => { throw new Error("no targets configured in local integration fixture"); },
    readKeyStatus: async address => {
      const key = keyByAccount.get(getAddress(address));
      if (!key) return [false, 0, "0x", false];
      return [true, 1, key, true];
    },
    readTargetRegistrationCodeHash: async () => { throw new Error("no targets configured in local integration fixture"); },
  };
  return {
    reader,
    historyReader: (): ProposalHistoryEventReader => ({
      getChainId: reader.getChainId,
      getBlockNumber: reader.getBlockNumber,
      getBlock: reader.getBlock,
      getBytecode: reader.getBytecode,
      getProposalLogs: async () => {
        if (revokeAfterHistoryRead) {
          revokeAfterHistoryRead = false;
          activeSigners = activeSigners.filter(signer => signer !== accountA);
        }
        return [];
      },
    }),
    revoke(account: Address) { activeSigners = activeSigners.filter(signer => signer !== account); },
    restore(account: Address) { if (!activeSigners.includes(account)) activeSigners.unshift(account); },
    revokeAfterNextHistoryRead() { revokeAfterHistoryRead = true; },
    setProposal(record: Record<string, unknown>) { proposalRecord = record; },
  };
}

const signature = `0x${"11".repeat(65)}`;

function request(port: number, origin: string, path: string, options: {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
} = {}) {
  const body = options.body ?? "";
  return new Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>((resolve, reject) => {
    const outgoing = https.request({
      hostname: "127.0.0.1",
      port,
      path,
      method: options.method ?? "POST",
      headers: {
        Origin: origin,
        Host: new URL(origin).host,
        ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
        ...options.headers,
      },
      rejectUnauthorized: false,
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString("utf8"),
        headers: response.headers,
      }));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

function requestUpgrade(port: number, origin: string, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; socket: import("node:stream").Duplex | null }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WebSocket handshake timed out")), 5_000);
    const outgoing = https.request({
      hostname: "127.0.0.1",
      port,
      path,
      method: "GET",
      headers: {
        Host: new URL(origin).host,
        Origin: origin,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": Buffer.from("the sample nonce").toString("base64"),
        "Sec-WebSocket-Version": "13",
        ...headers,
      },
      rejectUnauthorized: false,
    });
    outgoing.once("upgrade", (response, socket) => {
      clearTimeout(timer);
      resolve({ status: response.statusCode ?? 0, headers: response.headers, socket });
    });
    outgoing.once("response", response => {
      response.resume();
      response.once("end", () => {
        clearTimeout(timer);
        resolve({ status: response.statusCode ?? 0, headers: response.headers, socket: null });
      });
    });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

test("loopback HTTPS composes live Diana reads, fresh session membership, and a sanitized Next proxy", async t => {
  const tls = await certificate();
  const appServer = createHttpServer((incoming, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      host: incoming.headers.host,
      forwardedFor: incoming.headers["x-forwarded-for"],
      forwardedProto: incoming.headers["x-forwarded-proto"],
      rawForwarded: incoming.headers.forwarded,
      rawRealIp: incoming.headers["x-real-ip"],
    }));
  });
  const nextPort = await listen(appServer);
  const publicPort = await freePort();
  const origin = `https://127.0.0.1:${publicPort}`;
  const chain = makeChainReader();
  const dianaEnvironment = {
    ORRIV_LIVE_GUARD_ADDRESS: guard,
    ORRIV_LIVE_GUARD_RUNTIME_CODE_HASH: codeHash,
    ORRIV_LIVE_GUARD_DEPLOYMENT_BLOCK: "123",
  };
  const running = await startLocalDianaSessionServer({
    origin,
    nextPort,
    tlsOptions: tls,
    dianaEnvironment,
    readerFactory: () => chain.reader,
    proposalHistoryReaderFactory: () => chain.historyReader(),
    testOnlyVerifyPersonalSignature: async () => true,
  });
  t.after(async () => {
    await close(running.server);
    await close(appServer);
    await rm(tls.directory, { recursive: true, force: true });
  });
  assert.equal((running.server.address() as net.AddressInfo).address, "127.0.0.1");

  const challengeResponse = await request(publicPort, origin, "/session/challenge", { body: JSON.stringify({ address: accountA }) });
  assert.equal(challengeResponse.status, 200);
  const challenge = JSON.parse(challengeResponse.body) as { challengeId: string; message: string };
  assert.match(challenge.message, /Chain ID: 9800/);

  const verifyResponse = await request(publicPort, origin, "/session/verify", {
    body: JSON.stringify({ challengeId: challenge.challengeId, signature }),
  });
  assert.equal(verifyResponse.status, 200);
  const setCookie = verifyResponse.headers["set-cookie"];
  const sessionCookie = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.equal(typeof sessionCookie, "string");
  assert.match(sessionCookie as string, /^__Host-orriv_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict;/);
  const cookie = (sessionCookie as string).split(";", 1)[0]!;

  const workspaceResponse = await request(publicPort, origin, "/workspace/read", {
    body: "{}",
    headers: { Cookie: cookie },
  });
  assert.equal(workspaceResponse.status, 200);
  assert.equal(workspaceResponse.headers["strict-transport-security"], undefined);
  const workspace = JSON.parse(workspaceResponse.body) as { identity: { address: string; workspaceId: string; chainId: number }; snapshot: { chainId: number; guard: { workspaceId: string }; signers: Array<{ address: string }> } };
  assert.deepEqual(workspace.identity, { address: accountA, workspaceId: guard, chainId: 9800 });
  assert.equal(workspace.snapshot.chainId, 9800);
  assert.equal(workspace.snapshot.guard.workspaceId, guard);
  assert.ok(workspace.snapshot.signers.some(signer => signer.address.toLowerCase() === accountA.toLowerCase()));

  const proposalAction = {
    kind: 0, target: accountA, account: outsider, flag: true, thresholdKind: 0, threshold: 0,
    signer: outsider, replacement: outsider, cancelProposal: zero32, expectedFingerprint: zero32, expectedTargetCodeHash: zero32,
  };
  const actionHash = keccak256(encodeAbiParameters(
    parseAbiParameters("uint8 kind,address target,address account,bool flag,uint8 thresholdKind,uint8 threshold,address signer,address replacement,bytes32 cancelProposal,bytes32 expectedFingerprint,bytes32 expectedTargetCodeHash"),
    [proposalAction.kind, proposalAction.target, proposalAction.account, proposalAction.flag, proposalAction.thresholdKind,
      proposalAction.threshold, proposalAction.signer, proposalAction.replacement, proposalAction.cancelProposal,
      proposalAction.expectedFingerprint, proposalAction.expectedTargetCodeHash],
  ));
  const proposalId = keccak256(encodeAbiParameters(
    parseAbiParameters("uint256 chainId,address guard,uint64 epoch,uint256 nonce,uint64 expiry,address proposer,bytes32 actionHash"),
    [9800n, guard, 4n, 7n, 1_800_000_600n, accountA, actionHash],
  ));
  chain.setProposal({ proposer: accountA, nonce: 7n, expiry: 1_800_000_600n, epoch: 4n, approvals: 0, required: 1, status: 1, action: proposalAction });
  const directProposal = await request(publicPort, origin, "/workspace/proposal", {
    body: JSON.stringify({ proposalId }),
    headers: { Cookie: cookie },
  });
  assert.equal(directProposal.status, 200);
  const currentProposal = JSON.parse(directProposal.body) as { proposal: { proposalId: string; status: string; action: { kindName: string }; block: { number: string } } };
  assert.equal(currentProposal.proposal.proposalId, proposalId);
  assert.equal(currentProposal.proposal.status, "pending");
  assert.equal(currentProposal.proposal.action.kindName, "pause");
  assert.equal(currentProposal.proposal.block.number, "123");

  const preparedProposalResponse = await request(publicPort, origin, "/workspace/proposal-prepare", {
    body: JSON.stringify({ action: { kind: "setThreshold", thresholdKind: "pause", threshold: 1 }, expiry: "1800000600" }),
    headers: { Cookie: cookie },
  });
  assert.equal(preparedProposalResponse.status, 200);
  const preparedProposal = JSON.parse(preparedProposalResponse.body) as { chainId: number; to: string; value: string; data: Hex };
  assert.deepEqual(Object.keys(preparedProposal).sort(), ["chainId", "data", "to", "value"]);
  assert.equal(preparedProposal.chainId, 9800);
  assert.equal(preparedProposal.to, guard);
  assert.equal(preparedProposal.value, "0");
  const decodedProposal = decodeFunctionData({
    abi: parseAbi(["function propose((uint8 kind,address target,address account,bool flag,uint8 thresholdKind,uint8 threshold,address signer,address replacement,bytes32 cancelProposal,bytes32 expectedFingerprint,bytes32 expectedTargetCodeHash) action,uint64 expiry) returns (bytes32 proposalId)"]),
    data: preparedProposal.data,
  });
  assert.equal(decodedProposal.functionName, "propose");
  assert.equal(decodedProposal.args[1], 1_800_000_600n);

  const candidateResponse = await request(publicPort, origin, "/workspace/candidate-signer", {
    body: JSON.stringify({ candidateAddress: candidateSigner }),
    headers: { Cookie: cookie },
  });
  assert.equal(candidateResponse.status, 200);
  const candidateRead = JSON.parse(candidateResponse.body) as { address: string; keyFingerprint: Hex; algorithmId: number; possessionProven: boolean; block: { number: string } };
  assert.equal(candidateRead.address, candidateSigner);
  assert.equal(candidateRead.keyFingerprint, fingerprintByAccount.get(candidateSigner));
  assert.equal(candidateRead.algorithmId, 1);
  assert.equal(candidateRead.possessionProven, true);
  assert.equal(candidateRead.block.number, "123");

  const addProposalResponse = await request(publicPort, origin, "/workspace/proposal-prepare", {
    body: JSON.stringify({ action: { kind: "addSigner", signer: candidateSigner, expectedFingerprint: candidateRead.keyFingerprint }, expiry: "1800000600" }),
    headers: { Cookie: cookie },
  });
  assert.equal(addProposalResponse.status, 200);
  const addProposal = JSON.parse(addProposalResponse.body) as { data: Hex };
  const decodedAdd = decodeFunctionData({ abi: parseAbi(["function propose((uint8 kind,address target,address account,bool flag,uint8 thresholdKind,uint8 threshold,address signer,address replacement,bytes32 cancelProposal,bytes32 expectedFingerprint,bytes32 expectedTargetCodeHash) action,uint64 expiry) returns (bytes32 proposalId)"]), data: addProposal.data });
  assert.equal(decodedAdd.args[0].kind, 6);
  assert.equal(decodedAdd.args[0].signer, candidateSigner);
  assert.equal(decodedAdd.args[0].expectedFingerprint, candidateRead.keyFingerprint);

  const targetInspection = await request(publicPort, origin, "/workspace/candidate-target", {
    body: JSON.stringify({ candidateAddress: candidateSigner, kind: "pause" }),
    headers: { Cookie: cookie },
  });
  assert.equal(targetInspection.status, 400);

  const historyResponse = await request(publicPort, origin, "/workspace/history", {
    body: "{}",
    headers: { Cookie: cookie },
  });
  assert.equal(historyResponse.status, 200);
  const history = JSON.parse(historyResponse.body) as { complete: boolean; events: unknown[]; proposals: unknown[]; scannedFromBlock: string; scannedToBlock: string };
  assert.equal(history.complete, true);
  assert.deepEqual(history.events, []);
  assert.deepEqual(history.proposals, []);
  assert.equal(history.scannedFromBlock, "123");
  assert.equal(history.scannedToBlock, "123");

  const outsiderChallengeResponse = await request(publicPort, origin, "/session/challenge", {
    body: JSON.stringify({ address: outsider }),
  });
  const outsiderChallenge = JSON.parse(outsiderChallengeResponse.body) as { challengeId: string };
  const outsiderVerify = await request(publicPort, origin, "/session/verify", {
    body: JSON.stringify({ challengeId: outsiderChallenge.challengeId, signature }),
  });
  assert.equal(outsiderVerify.status, 401);

  const executorChallengeResponse = await request(publicPort, origin, "/session/challenge", {
    body: JSON.stringify({ address: executor }),
  });
  const executorChallenge = JSON.parse(executorChallengeResponse.body) as { challengeId: string };
  const executorVerify = await request(publicPort, origin, "/session/verify", {
    body: JSON.stringify({ challengeId: executorChallenge.challengeId, signature }),
  });
  assert.equal(executorVerify.status, 200);
  const executorSetCookie = executorVerify.headers["set-cookie"];
  const executorCookieHeader = Array.isArray(executorSetCookie) ? executorSetCookie[0] : executorSetCookie;
  assert.equal(typeof executorCookieHeader, "string");
  const executorCookie = (executorCookieHeader as string).split(";", 1)[0]!;
  const executorRead = await request(publicPort, origin, "/workspace/read", {
    body: "{}",
    headers: { Cookie: executorCookie },
  });
  assert.equal(executorRead.status, 200);
  assert.equal(JSON.parse(executorRead.body).identity.address, executor);

  chain.revokeAfterNextHistoryRead();
  const revokedDuringRead = await request(publicPort, origin, "/workspace/history", { body: "{}", headers: { Cookie: cookie } });
  assert.equal(revokedDuringRead.status, 401);
  const revokedCookie = revokedDuringRead.headers["set-cookie"];
  assert.match(Array.isArray(revokedCookie) ? revokedCookie.join("; ") : String(revokedCookie), /__Host-orriv_session=; .*Max-Age=0/);
  chain.restore(accountA);
  const replayAfterReadRevocation = await request(publicPort, origin, "/workspace/read", { body: "{}", headers: { Cookie: cookie } });
  assert.equal(replayAfterReadRevocation.status, 401);

  chain.revoke(accountA);
  const revoked = await request(publicPort, origin, "/workspace/read", { body: "{}", headers: { Cookie: cookie } });
  assert.equal(revoked.status, 401);
  const revokedHistory = await request(publicPort, origin, "/workspace/history", { body: "{}", headers: { Cookie: cookie } });
  assert.equal(revokedHistory.status, 401);
  chain.restore(accountA);
  const remainsRevoked = await request(publicPort, origin, "/workspace/read", { body: "{}", headers: { Cookie: cookie } });
  assert.equal(remainsRevoked.status, 401);

  const proxied = await request(publicPort, origin, "/developers", {
    method: "GET",
    headers: {
      "X-Forwarded-For": "198.51.100.77",
      "X-Forwarded-Host": "attacker.example",
      "X-Forwarded-Proto": "http",
      "X-Real-IP": "203.0.113.9",
      Forwarded: "for=198.51.100.99;proto=http;host=attacker.example",
    },
  });
  assert.equal(proxied.status, 200);
  const proxiedHeaders = JSON.parse(proxied.body);
  assert.deepEqual(proxiedHeaders, {
    host: new URL(origin).host,
    forwardedFor: "127.0.0.1",
    forwardedProto: "https",
  });
  assert.equal("rawForwarded" in proxiedHeaders, false);
  assert.equal("rawRealIp" in proxiedHeaders, false);
});

test("local origin is HTTPS-only, explicitly ported, and restricted to IPv4 loopback", async () => {
  const tls = { key: "test", cert: "test" };
  const dianaEnvironment = {
    ORRIV_LIVE_GUARD_ADDRESS: guard,
    ORRIV_LIVE_GUARD_RUNTIME_CODE_HASH: codeHash,
    ORRIV_LIVE_GUARD_DEPLOYMENT_BLOCK: "123",
  };
  const readerFactory = () => makeChainReader().reader;
  for (const origin of ["http://127.0.0.1:3443", "https://example.com:3443", "https://127.0.0.1"]) {
    await assert.rejects(startLocalDianaSessionServer({
      origin, nextPort: 3000, tlsOptions: tls, dianaEnvironment, readerFactory,
    }));
  }
});

test("public direct TLS mode requires an explicit socket bind and a public HTTPS origin", async () => {
  const tlsOptions = { key: "test", cert: "test" };
  const dianaEnvironment = {
    ORRIV_LIVE_GUARD_ADDRESS: guard,
    ORRIV_LIVE_GUARD_RUNTIME_CODE_HASH: codeHash,
    ORRIV_LIVE_GUARD_DEPLOYMENT_BLOCK: "123",
  };
  const readerFactory = () => makeChainReader().reader;
  for (const origin of ["http://orriv.example:3443", "https://localhost:3443", "https://127.0.0.1:3443", "https://orriv.example:3443/path"]) {
    await assert.rejects(startLocalDianaSessionServer({
      origin, networkMode: "public-direct-tls", bindAddress: "0.0.0.0", nextPort: 3000, tlsOptions, dianaEnvironment, readerFactory,
    }));
  }
  await assert.rejects(startLocalDianaSessionServer({
    origin: "https://orriv.example:3443", networkMode: "public-direct-tls", nextPort: 3000,
    tlsOptions, dianaEnvironment, readerFactory,
  }), /explicit IP bind address/);
  await assert.rejects(startLocalDianaSessionServer({
    origin: "https://orriv.example:3443", networkMode: "public-direct-tls", bindAddress: "not-an-ip", nextPort: 3000,
    tlsOptions, dianaEnvironment, readerFactory,
  }), /explicit IP bind address/);
});

test("public direct TLS mode keeps same-origin auth and socket-IP limits without proxy trust", { timeout: 15_000 }, async t => {
  const tls = await certificate();
  const appServer = createHttpServer((incoming, response) => {
    response.writeHead(200, { "Content-Type": "text/plain" });
    response.end("next");
  });
  const upstreamSockets: import("node:stream").Duplex[] = [];
  appServer.on("upgrade", (incoming, socket, head) => {
    upstreamSockets.push(socket);
    const key = incoming.headers["sec-websocket-key"];
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    if (head.length) socket.write(head);
  });
  const nextPort = await listen(appServer);
  const publicPort = await freePort();
  const origin = `https://orriv.example:${publicPort}`;
  const dianaEnvironment = {
    ORRIV_LIVE_GUARD_ADDRESS: guard,
    ORRIV_LIVE_GUARD_RUNTIME_CODE_HASH: codeHash,
    ORRIV_LIVE_GUARD_DEPLOYMENT_BLOCK: "123",
  };
  const running = await startLocalDianaSessionServer({
    origin,
    networkMode: "public-direct-tls",
    // Test binds loopback while exercising the public Host/Origin and direct TLS boundary.
    bindAddress: "127.0.0.1",
    nextPort,
    tlsOptions: tls,
    dianaEnvironment,
    readerFactory: () => makeChainReader().reader,
    testOnlyVerifyPersonalSignature: async () => true,
    rateLimit: { limits: { challenge: 1 } },
  });
  t.after(async () => {
    await close(running.server);
    for (const socket of upstreamSockets) socket.destroy();
    await close(appServer);
    await rm(tls.directory, { recursive: true, force: true });
  });
  assert.equal(running.networkMode, "public-direct-tls");
  assert.equal(running.bindAddress, "127.0.0.1");
  assert.equal(running.port, publicPort);

  const challengeResponse = await request(publicPort, origin, "/session/challenge", {
    body: JSON.stringify({ address: accountA }),
    headers: { "X-Forwarded-For": "203.0.113.1" },
  });
  assert.equal(challengeResponse.status, 200);
  assert.equal(challengeResponse.headers["strict-transport-security"], "max-age=15552000");
  const challenge = JSON.parse(challengeResponse.body) as { challengeId: string };
  const spoofedPeerRetry = await request(publicPort, origin, "/session/challenge", {
    body: JSON.stringify({ address: accountA }),
    headers: { "X-Forwarded-For": "198.51.100.77" },
  });
  assert.equal(spoofedPeerRetry.status, 429);

  const verified = await request(publicPort, origin, "/session/verify", {
    body: JSON.stringify({ challengeId: challenge.challengeId, signature }),
  });
  assert.equal(verified.status, 200);
  const setCookie = verified.headers["set-cookie"];
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)!.split(";", 1)[0]!;
  const read = await request(publicPort, origin, "/workspace/read", {
    body: "{}",
    headers: { Cookie: cookie },
  });
  assert.equal(read.status, 200);
  assert.equal(read.headers["strict-transport-security"], "max-age=15552000");
  assert.equal(JSON.parse(read.body).identity.address, accountA);

  const proxied = await request(publicPort, origin, "/developers", { method: "GET" });
  assert.equal(proxied.status, 200);
  assert.equal(proxied.body, "next");
  assert.equal(proxied.headers["strict-transport-security"], "max-age=15552000");

  const upgrade = await requestUpgrade(publicPort, origin, "/_next/webpack-hmr");
  assert.equal(upgrade.status, 101);
  assert.equal(upgrade.headers["strict-transport-security"], "max-age=15552000");
  upgrade.socket?.destroy();

  const badHost = await request(publicPort, origin, "/workspace/read", {
    body: "{}",
    headers: { Cookie: cookie, Host: "attacker.example" },
  });
  assert.equal(badHost.status, 400);
  assert.equal(badHost.headers["strict-transport-security"], "max-age=15552000");
});

test("loopback HTTPS proxy forwards a validated WebSocket upgrade to fixed Next with sanitized headers", { timeout: 15_000 }, async t => {
  const tls = await certificate();
  const upstreamCapture: { headers: IncomingHttpHeaders | null } = { headers: null };
  const upstreamSockets: import("node:stream").Duplex[] = [];
  const appServer = createHttpServer();
  appServer.on("upgrade", (incoming, socket, head) => {
    upstreamCapture.headers = incoming.headers;
    upstreamSockets.push(socket);
    const key = incoming.headers["sec-websocket-key"];
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    if (head.length) socket.write(head);
    socket.on("data", chunk => socket.write(chunk));
  });
  const nextPort = await listen(appServer);
  const publicPort = await freePort();
  const origin = `https://127.0.0.1:${publicPort}`;
  const dianaEnvironment = {
    ORRIV_LIVE_GUARD_ADDRESS: guard,
    ORRIV_LIVE_GUARD_RUNTIME_CODE_HASH: codeHash,
    ORRIV_LIVE_GUARD_DEPLOYMENT_BLOCK: "123",
  };
  const running = await startLocalDianaSessionServer({
    origin,
    nextPort,
    tlsOptions: tls,
    dianaEnvironment,
    readerFactory: () => makeChainReader().reader,
  });
  let clientSocket: import("node:stream").Duplex | null = null;
  t.after(async () => {
    clientSocket?.destroy();
    await close(running.server);
    for (const socket of upstreamSockets) socket.destroy();
    await close(appServer);
    await rm(tls.directory, { recursive: true, force: true });
  });

  const upgrade = await requestUpgrade(publicPort, origin, "/_next/hmr?id=test", {
    Cookie: "dev=1",
    "X-Forwarded-For": "198.51.100.77",
    "X-Forwarded-Host": "attacker.example",
    "X-Forwarded-Proto": "http",
    "X-Real-IP": "203.0.113.9",
    Forwarded: "for=198.51.100.99;proto=http;host=attacker.example",
  });
  assert.equal(upgrade.status, 101);
  clientSocket = upgrade.socket;
  assert.equal(upgrade.headers.upgrade, "websocket");
  const captured = upstreamCapture.headers;
  assert.ok(captured);
  assert.equal(captured.host, new URL(origin).host);
  assert.equal(captured.origin, origin);
  assert.equal(captured["x-forwarded-host"], new URL(origin).host);
  assert.equal(captured["x-forwarded-proto"], "https");
  assert.equal(captured["x-forwarded-for"], "127.0.0.1");
  assert.equal(captured.cookie, "dev=1");
  assert.equal(captured.forwarded, undefined);
  assert.equal(captured["x-real-ip"], undefined);

  const echoed = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WebSocket tunnel data timed out")), 5_000);
    clientSocket!.once("data", chunk => { clearTimeout(timer); resolve(Buffer.from(chunk).toString("utf8")); });
    clientSocket!.once("error", reject);
  });
  clientSocket!.write("orriv-hmr-frame");
  assert.equal(await echoed, "orriv-hmr-frame");
  const badOrigin = await requestUpgrade(publicPort, origin, "/_next/hmr?id=test", { Origin: "https://attacker.example" });
  assert.equal(badOrigin.status, 400);
  const badHost = await requestUpgrade(publicPort, origin, "/_next/hmr?id=test", { Host: "attacker.example" });
  assert.equal(badHost.status, 400);
  const badTarget = await requestUpgrade(publicPort, origin, "//attacker.example/_next/hmr?id=test");
  assert.equal(badTarget.status, 400);
  const badKey = await requestUpgrade(publicPort, origin, "/_next/hmr?id=test", { "Sec-WebSocket-Key": "not-a-websocket-key" });
  assert.equal(badKey.status, 400);
});

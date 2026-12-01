import { request as createHttpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer, type ServerOptions } from "node:https";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TLSSocket } from "node:tls";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createDianaLiveGateway, parseDianaLiveConfig, type DianaLiveConfig, type DianaLiveEnvironment, type DianaLiveReaderFactory } from "./live-config.ts";
import { createDianaHttpReader, type ChainReader } from "./index.ts";
import { createCandidateOnboardingService } from "./candidate-onboarding.ts";
import { createSessionAuth, SessionAuthError, type SessionAuthDependencies } from "./session-auth.ts";
import { SESSION_HTTP_PATHS } from "./session-http.ts";
import { createSocketSessionRequestListener, type SocketSessionRateLimitOptions } from "./socket-session.ts";
import { createDianaHttpProposalEventReader, createProposalHistoryReader, type ProposalHistoryEventReader } from "./proposal-events.ts";
import { createLiveHistory } from "./live-history.ts";
import { createDianaApprovalGateway, createDianaHttpApprovalContextReader } from "./approval-context.ts";
import { createLiveProposalReconciler } from "./live-proposal-reconcile.ts";
import { createLiveApprovalReconciler } from "./live-approval-reconcile.ts";
import { createDianaHttpExecutionReader } from "./execution-rpc.ts";
import { createLiveExecutionService } from "./live-execution.ts";
import { createEvmWindowStatusReader } from "./window-status.ts";
import { createLiveProposalService, type GuardAction } from "./live-proposals.ts";
import type { WorkspaceSnapshot } from "./index.ts";

const LOOPBACK_HOST = "127.0.0.1";
const PUBLIC_HSTS = "max-age=15552000";
const REVIEWED_IMMUTABLE_GUARD = "0xc5ea4a98b792139859ac59a8fdde102853d1e6f0";
const REVIEWED_IMMUTABLE_TARGETS: Readonly<Record<string, string>> = Object.freeze({
  "0x265c6b6a001b890d05f90b42c883413bf1ce1c0d": "0x1bb21ec0f1a5dceae56bf473b898d66534d4992f81f139b8d06c81aba5615305",
  "0x69e79cef010804ffc44186cee0ad404788a2eb29": "0xf22e3aad5024f32818cfb7aa5262e15c3a86552dd40c0038027199d8ec233270",
});
const SESSION_PATHS = new Set<string>(Object.values(SESSION_HTTP_PATHS));
const HOP_BY_HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding", "upgrade", "proxy-connection",
]);

export interface LocalDianaSessionServerOptions {
  /** Exact HTTPS origin. Public mode requires a public DNS hostname. */
  origin: string;
  /** Defaults to the loopback-only development topology. Public mode terminates TLS directly in this process. */
  networkMode?: "loopback" | "public-direct-tls";
  /** Required in public-direct-tls mode. Use an explicit interface address or 0.0.0.0. */
  bindAddress?: string;
  /** Fixed loopback Next.js upstream port. */
  nextPort: number;
  tlsOptions: ServerOptions;
  dianaEnvironment: DianaLiveEnvironment;
  readerFactory?: DianaLiveReaderFactory;
  proposalHistoryReaderFactory?: (config: DianaLiveConfig) => ProposalHistoryEventReader;
  rateLimit?: SocketSessionRateLimitOptions;
  /** Test seam only. Production local composition uses viem's personal-sign verifier. */
  testOnlyVerifyPersonalSignature?: SessionAuthDependencies["verifyPersonalSignature"];
}

export interface LocalDianaSessionServer {
  readonly origin: string;
  readonly networkMode: "loopback" | "public-direct-tls";
  readonly bindAddress: string;
  readonly port: number;
  readonly nextPort: number;
  readonly workspaceId: string;
  readonly gateway: ReturnType<typeof createDianaLiveGateway>;
  readonly server: HttpsServer;
}

function validateLocalOrigin(value: string): { origin: string; host: string; port: number } {
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.origin !== value
    || parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.hostname !== LOOPBACK_HOST
    || !parsed.port) {
    throw new TypeError("local session origin must be an exact HTTPS origin on 127.0.0.1 with an explicit port");
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError("local HTTPS port is invalid");
  return { origin: parsed.origin, host: parsed.host.toLowerCase(), port };
}

function validatePublicOrigin(value: string): { origin: string; host: string; port: number } {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError("public session origin must be an exact HTTPS origin");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.origin !== value
    || parsed.pathname !== "/" || parsed.search || parsed.hash || hostname === "localhost"
    || hostname.endsWith(".localhost") || !hostname.includes(".") || isIP(hostname) !== 0) {
    throw new TypeError("public session origin must be an exact HTTPS origin with a public DNS hostname");
  }
  const port = parsed.port ? Number(parsed.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError("public HTTPS port is invalid");
  return { origin: parsed.origin, host: parsed.host.toLowerCase(), port };
}

function validatePublicBindAddress(value: string | undefined): string {
  if (typeof value !== "string" || isIP(value) === 0) {
    throw new TypeError("public direct TLS mode requires an explicit IP bind address");
  }
  return value;
}

function peerAddress(request: IncomingMessage): string | null {
  const socket = request.socket;
  if (!(socket instanceof TLSSocket) || socket.encrypted !== true || !socket.remoteAddress) return null;
  const address = socket.remoteAddress.toLowerCase().startsWith("::ffff:") ? socket.remoteAddress.slice(7) : socket.remoteAddress;
  return isIP(address) === 0 ? null : address.toLowerCase();
}

function publicResponse(response: ServerResponse, status: number, message: string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(message),
    Connection: "close",
  });
  response.end(message);
}

function connectionHeaderTokens(request: IncomingMessage): Set<string> {
  const tokens = new Set(HOP_BY_HOP_HEADERS);
  for (const token of (request.headers.connection ?? "").split(",")) {
    if (token.trim()) tokens.add(token.trim().toLowerCase());
  }
  return tokens;
}

function upstreamRequestHeaders(request: IncomingMessage, expectedHost: string, clientIp: string): Record<string, string | string[]> {
  const blocked = connectionHeaderTokens(request);
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const normalized = name.toLowerCase();
    if (value === undefined || blocked.has(normalized) || normalized === "host"
      || normalized === "forwarded" || normalized === "x-real-ip"
      || normalized.startsWith("x-forwarded-") || normalized.startsWith("x-orriv-")) continue;
    headers[normalized] = value;
  }
  // These forwarding values are generated from the validated TLS authority and socket,
  // never copied from the client. Next is reachable only through the loopback proxy.
  headers.host = expectedHost;
  headers["x-forwarded-host"] = expectedHost;
  headers["x-forwarded-proto"] = "https";
  headers["x-forwarded-for"] = clientIp;
  return headers;
}

function upstreamResponseHeaders(response: IncomingMessage, strictTransportSecurity?: string): Record<string, string | string[]> {
  const blocked = connectionHeaderTokens(response);
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (value === undefined || blocked.has(name.toLowerCase()) || name.toLowerCase() === "strict-transport-security") continue;
    headers[name] = value;
  }
  if (strictTransportSecurity) headers["Strict-Transport-Security"] = strictTransportSecurity;
  return headers;
}

function proxyToNext(request: IncomingMessage, response: ServerResponse, nextPort: number, host: string, clientIp: string, strictTransportSecurity?: string): void {
  const requestTarget = request.url;
  if (typeof requestTarget !== "string" || !requestTarget.startsWith("/") || requestTarget.startsWith("//")) {
    publicResponse(response, 400, "Invalid request");
    return;
  }
  const outgoing = createHttpRequest({
    hostname: LOOPBACK_HOST,
    port: nextPort,
    method: request.method,
    path: requestTarget,
    headers: upstreamRequestHeaders(request, host, clientIp),
  });
  outgoing.on("response", upstreamResponse => {
    response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponseHeaders(upstreamResponse, strictTransportSecurity));
    void pipeline(upstreamResponse, response).catch(() => response.destroy());
  });
  outgoing.on("error", () => publicResponse(response, 502, "Application service unavailable"));
  request.on("error", () => outgoing.destroy());
  request.pipe(outgoing);
}

function singleHeader(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name];
  return typeof value === "string" ? value : null;
}

function hasUpgradeToken(value: string | undefined): boolean {
  return typeof value === "string" && value.split(",").some(token => token.trim().toLowerCase() === "upgrade");
}

function validWebSocketKey(value: string | null): value is string {
  if (!value || !/^[A-Za-z0-9+/]{22}==$/.test(value)) return false;
  const decoded = Buffer.from(value, "base64");
  return decoded.length === 16 && decoded.toString("base64") === value;
}

function rejectUpgrade(socket: Duplex, status: number, message: string, strictTransportSecurity?: string): void {
  if (socket.destroyed) return;
  const reason = status === 404 ? "Not Found" : status === 400 ? "Bad Request" : "Bad Gateway";
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\nCache-Control: no-store\r\n${strictTransportSecurity ? `Strict-Transport-Security: ${strictTransportSecurity}\r\n` : ""}\r\n${message}`);
}

function websocketForwardHeaders(
  request: IncomingMessage,
  host: string,
  clientIp: string,
): Record<string, string | string[]> | null {
  const upgrade = singleHeader(request, "upgrade");
  const key = singleHeader(request, "sec-websocket-key");
  const version = singleHeader(request, "sec-websocket-version");
  const origin = singleHeader(request, "origin");
  if (upgrade?.toLowerCase() !== "websocket" || !hasUpgradeToken(request.headers.connection)
    || !validWebSocketKey(key) || version !== "13" || origin !== `https://${host}`) return null;

  const headers: Record<string, string | string[]> = {
    host,
    origin: `https://${host}`,
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-key": key,
    "sec-websocket-version": version,
    "x-forwarded-host": host,
    "x-forwarded-proto": "https",
    "x-forwarded-for": clientIp,
  };

  const protocol = singleHeader(request, "sec-websocket-protocol");
  if (protocol !== null) {
    if (protocol.length > 1024 || !protocol.split(",").every(token => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(token.trim()))) return null;
    headers["sec-websocket-protocol"] = protocol;
  }
  const extensions = singleHeader(request, "sec-websocket-extensions");
  if (extensions !== null) {
    if (extensions.length > 1024 || /[\r\n\x00-\x1f\x7f]/.test(extensions)) return null;
    headers["sec-websocket-extensions"] = extensions;
  }
  const cookie = singleHeader(request, "cookie");
  if (cookie !== null) headers.cookie = cookie;
  return headers;
}

function proxyUpgradeToNext(
  request: IncomingMessage,
  clientSocket: Duplex,
  clientHead: Buffer,
  nextPort: number,
  origin: string,
  host: string,
  clientIp: string,
  strictTransportSecurity?: string,
): void {
  const target = request.url;
  if (typeof target !== "string" || !target.startsWith("/") || target.startsWith("//")) {
    rejectUpgrade(clientSocket, 400, "Invalid request", strictTransportSecurity);
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(target, origin);
  } catch {
    rejectUpgrade(clientSocket, 400, "Invalid request", strictTransportSecurity);
    return;
  }
  if (parsed.origin !== origin || parsed.hash || SESSION_PATHS.has(parsed.pathname)) {
    rejectUpgrade(clientSocket, SESSION_PATHS.has(parsed.pathname) ? 404 : 400, "Invalid request", strictTransportSecurity);
    return;
  }
  const headers = websocketForwardHeaders(request, host, clientIp);
  if (!headers) {
    rejectUpgrade(clientSocket, 400, "Invalid WebSocket upgrade", strictTransportSecurity);
    return;
  }
  const key = headers["sec-websocket-key"] as string;
  const expectedAccept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  const outgoing = createHttpRequest({
    hostname: LOOPBACK_HOST,
    port: nextPort,
    method: "GET",
    path: target,
    headers,
  });
  outgoing.setTimeout(10_000, () => outgoing.destroy(new Error("Next WebSocket upgrade timed out")));
  outgoing.on("upgrade", (upstreamResponse, upstreamSocket, upstreamHead) => {
    const accept = singleHeader(upstreamResponse, "sec-websocket-accept");
    const upstreamUpgrade = singleHeader(upstreamResponse, "upgrade");
    if (upstreamResponse.statusCode !== 101 || accept !== expectedAccept || upstreamUpgrade?.toLowerCase() !== "websocket"
      || !hasUpgradeToken(typeof upstreamResponse.headers.connection === "string" ? upstreamResponse.headers.connection : undefined)) {
      upstreamSocket.destroy();
      rejectUpgrade(clientSocket, 502, "Application service unavailable", strictTransportSecurity);
      return;
    }
    const responseProtocol = singleHeader(upstreamResponse, "sec-websocket-protocol");
    const requestedProtocols = headers["sec-websocket-protocol"];
    if (responseProtocol !== null && (typeof requestedProtocols !== "string"
      || !requestedProtocols.split(",").some(token => token.trim() === responseProtocol))) {
      upstreamSocket.destroy();
      rejectUpgrade(clientSocket, 502, "Application service unavailable", strictTransportSecurity);
      return;
    }
    const responseExtensions = singleHeader(upstreamResponse, "sec-websocket-extensions");
    if (responseExtensions !== null && (typeof headers["sec-websocket-extensions"] !== "string"
      || /[\r\n\x00-\x1f\x7f]/.test(responseExtensions) || responseExtensions.length > 1024)) {
      upstreamSocket.destroy();
      rejectUpgrade(clientSocket, 502, "Application service unavailable", strictTransportSecurity);
      return;
    }
    const responseHeaders = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      ...(strictTransportSecurity ? [`Strict-Transport-Security: ${strictTransportSecurity}`] : []),
      ...(responseProtocol ? [`Sec-WebSocket-Protocol: ${responseProtocol}`] : []),
      ...(responseExtensions ? [`Sec-WebSocket-Extensions: ${responseExtensions}`] : []),
      "Cache-Control: no-store",
      "",
      "",
    ].join("\r\n");
    clientSocket.write(responseHeaders);
    if (upstreamHead.length) clientSocket.write(upstreamHead);
    if (clientHead.length) upstreamSocket.write(clientHead);
    clientSocket.on("error", () => upstreamSocket.destroy());
    upstreamSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("end", () => upstreamSocket.end());
    upstreamSocket.on("end", () => clientSocket.end());
    clientSocket.on("close", () => upstreamSocket.destroy());
    upstreamSocket.on("close", () => clientSocket.destroy());
    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);
  });
  outgoing.on("response", upstreamResponse => {
    upstreamResponse.resume();
    rejectUpgrade(clientSocket, 502, "Application service unavailable", strictTransportSecurity);
  });
  outgoing.on("error", () => rejectUpgrade(clientSocket, 502, "Application service unavailable", strictTransportSecurity));
  clientSocket.on("error", () => outgoing.destroy());
  outgoing.end();
}

/** Compose real Diana reads and cookie auth behind one loopback-bound local HTTPS origin. */
function createLocalDianaSessionServer(options: LocalDianaSessionServerOptions): LocalDianaSessionServer {
  const networkMode = options.networkMode ?? "loopback";
  if (networkMode !== "loopback" && networkMode !== "public-direct-tls") {
    throw new TypeError("session network mode is invalid");
  }
  const sessionOrigin = networkMode === "loopback"
    ? validateLocalOrigin(options.origin)
    : validatePublicOrigin(options.origin);
  const bindAddress = networkMode === "loopback"
    ? LOOPBACK_HOST
    : validatePublicBindAddress(options.bindAddress);
  const strictTransportSecurity = networkMode === "public-direct-tls" ? PUBLIC_HSTS : undefined;
  if (!Number.isInteger(options.nextPort) || options.nextPort < 1 || options.nextPort > 65535) {
    throw new TypeError("local Next.js upstream port is invalid");
  }

  const liveConfig = parseDianaLiveConfig(options.dianaEnvironment);
  const gateway = createDianaLiveGateway(options.dianaEnvironment, options.readerFactory);
  const candidateReader: ChainReader = options.readerFactory?.(liveConfig)
    ?? createDianaHttpReader(liveConfig.guardAddress, liveConfig.guardDeploymentBlock, liveConfig.rpcUrl);
  const eventReader = options.proposalHistoryReaderFactory?.(liveConfig)
    ?? createDianaHttpProposalEventReader(liveConfig.guardAddress, liveConfig.rpcUrl);
  const historyReader = createProposalHistoryReader(
    eventReader,
    liveConfig.guardAddress,
    liveConfig.expectedGuardRuntimeCodeHash,
    liveConfig.guardDeploymentBlock,
    1_000n,
  );
  const readLiveHistory = createLiveHistory({
    list: cursor => historyReader.list(cursor),
    getProposal: id => gateway.getProposal(id),
  });
  const approvalReader = createDianaHttpApprovalContextReader(liveConfig.guardAddress, liveConfig.guardDeploymentBlock, liveConfig.rpcUrl);
  const approvalGateway = createDianaApprovalGateway(gateway, approvalReader, liveConfig.guardAddress, liveConfig.expectedGuardRuntimeCodeHash);
  const approvalReconciler = createLiveApprovalReconciler(createDianaHttpExecutionReader(liveConfig.rpcUrl), approvalGateway, liveConfig.guardAddress, liveConfig.expectedGuardRuntimeCodeHash);
  const proposalReconciler = createLiveProposalReconciler(createDianaHttpExecutionReader(liveConfig.rpcUrl), eventReader, gateway, liveConfig.guardAddress, liveConfig.expectedGuardRuntimeCodeHash);
  const windowReader = createEvmWindowStatusReader();
  const candidateOnboarding = createCandidateOnboardingService({
    guardAddress: liveConfig.guardAddress,
    expectedGuardRuntimeCodeHash: liveConfig.expectedGuardRuntimeCodeHash,
    immutableTargetRuntimeHashes: liveConfig.guardAddress.toLowerCase() === REVIEWED_IMMUTABLE_GUARD
      ? REVIEWED_IMMUTABLE_TARGETS : {},
    gateway,
    reader: candidateReader,
  });
  const proposalService = createLiveProposalService({
    guardAddress: liveConfig.guardAddress,
    expectedGuardRuntimeCodeHash: liveConfig.expectedGuardRuntimeCodeHash,
    immutableTargets: liveConfig.guardAddress.toLowerCase() === REVIEWED_IMMUTABLE_GUARD
      ? REVIEWED_IMMUTABLE_TARGETS : {},
    gateway,
    candidateOnboarding,
  });
  const executionService = liveConfig.guardAddress.toLowerCase() === REVIEWED_IMMUTABLE_GUARD
    && liveConfig.expectedGuardRuntimeCodeHash.toLowerCase() === "0x74303318b1594f9c3eed4512e38a850683100b2b18c8a473736298ce9bc0e16c"
    ? createLiveExecutionService({ guardAddress: liveConfig.guardAddress, expectedGuardRuntimeCodeHash: liveConfig.expectedGuardRuntimeCodeHash, expectedExecutor: "0x8d49a12c60Dd950B083bDf1fD0b14CA5e7304B4C", trustedImmutableTargetRuntimeHashes: REVIEWED_IMMUTABLE_TARGETS, gateway, transactionReader: createDianaHttpExecutionReader(liveConfig.rpcUrl) }) : null;
  const workspaceId = liveConfig.guardAddress;
  const auth = createSessionAuth({
    origin: sessionOrigin.origin,
    domain: sessionOrigin.host,
    workspaceId,
  }, {
    ...(options.testOnlyVerifyPersonalSignature ? { verifyPersonalSignature: options.testOnlyVerifyPersonalSignature } : {}),
    isWorkspaceMember: async (address, requestedWorkspace) => {
      if (requestedWorkspace.toLowerCase() !== workspaceId.toLowerCase()) return false;
      const snapshot = await gateway.getWorkspace();
      return snapshot.guard.workspaceId.toLowerCase() === workspaceId.toLowerCase()
        && (snapshot.guard.executor.toLowerCase() === address.toLowerCase()
          || snapshot.signers.some(signer => signer.address.toLowerCase() === address.toLowerCase()));
    },
  });

  const sessionListener = createSocketSessionRequestListener({ origin: sessionOrigin.origin }, {
    auth,
    rateLimit: options.rateLimit,
    readWorkspace: async identity => {
      const snapshot = await gateway.getWorkspace();
      requireFreshMembership(snapshot, identity.address, identity.workspaceId);
      return { identity, snapshot };
    },
    readHistory: async (identity, cursor) => {
      const page = await readLiveHistory(cursor);
      const snapshot = await gateway.getWorkspace();
      requireFreshMembership(snapshot, identity.address, identity.workspaceId);
      return page;
    },
    readProposal: async (identity, proposalId) => {
      const proposal = await gateway.getProposal(proposalId);
      const snapshot = await gateway.getWorkspace();
      requireFreshMembership(snapshot, identity.address, identity.workspaceId);
      return { proposal };
    },
    readApprovalContext: async (identity, proposalId) => {
      const context = await approvalGateway.getApprovalContext(proposalId, identity.address);
      const snapshot = await gateway.getWorkspace();
      requireFreshMembership(snapshot, identity.address, identity.workspaceId);
      return context;
    },
    readApprovalReceipt: async (identity, input) => {
      const evidence = await approvalReconciler.reconcile(identity, input);
      const snapshot = await gateway.getWorkspace();
      requireFreshMembership(snapshot, identity.address, identity.workspaceId);
      return evidence;
    },
    readProposalReceipt: async (identity, input) => {
      const result = await proposalReconciler(identity, input);
      const snapshot = await gateway.getWorkspace();
      requireFreshMembership(snapshot, identity.address, identity.workspaceId);
      return result;
    },
    prepareProposal: (identity, action, expiry) => proposalService.prepare({
      identity,
      action: action as GuardAction,
      expiry,
    }),
    prepareExecution: async (identity, proposalId) => {
      if (!executionService) throw new Error("Execution is not configured for this deployment");
      return executionService.prepare({ identity, proposalId });
    },
    readExecutionReceipt: async (identity, proposalId, transactionHash) => {
      if (!executionService) throw new Error("Execution is not configured for this deployment");
      return executionService.reconcile({ identity, proposalId, transactionHash });
    },
    readWindowStatus: async identity => {
      const window = await windowReader.read(identity.address);
      const snapshot = await gateway.getWorkspace();
      requireFreshMembership(snapshot, identity.address, identity.workspaceId);
      return window;
    },
    inspectCandidateSigner: async (identity, candidateAddress, currentSigner) => {
      const result = currentSigner
        ? await candidateOnboarding.inspectReplacement(identity, currentSigner, candidateAddress)
        : await candidateOnboarding.inspectSigner(identity, candidateAddress);
      const snapshot = await gateway.getWorkspace();
      requireFreshMembership(snapshot, identity.address, identity.workspaceId);
      return result;
    },
    inspectCandidateTarget: async (identity, candidateAddress, kind) => {
      const result = await candidateOnboarding.inspectTarget(identity, candidateAddress, kind);
      const snapshot = await gateway.getWorkspace();
      requireFreshMembership(snapshot, identity.address, identity.workspaceId);
      return result;
    },
  });

  // Route only session endpoints through the socket-backed auth boundary. All other
  // paths go to the fixed loopback Next server.
  const server = createHttpsServer(options.tlsOptions, (request, response) => {
    if (strictTransportSecurity) response.setHeader("Strict-Transport-Security", strictTransportSecurity);
    const clientIp = peerAddress(request);
    if (!clientIp) {
      publicResponse(response, 400, "Secure local transport required");
      return;
    }
    if (typeof request.headers.host !== "string" || request.headers.host.toLowerCase() !== sessionOrigin.host) {
      publicResponse(response, 400, "Invalid request");
      return;
    }
    const rawTarget = request.url;
    if (typeof rawTarget !== "string" || !rawTarget.startsWith("/") || rawTarget.startsWith("//")) {
      publicResponse(response, 400, "Invalid request");
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(rawTarget, sessionOrigin.origin).pathname;
    } catch {
      publicResponse(response, 400, "Invalid request");
      return;
    }
    if (SESSION_PATHS.has(pathname)) {
      void sessionListener(request, response);
      return;
    }
    proxyToNext(request, response, options.nextPort, sessionOrigin.host, clientIp, strictTransportSecurity);
  });
  server.on("upgrade", (request, socket, head) => {
    const clientIp = peerAddress(request);
    if (!clientIp) {
      rejectUpgrade(socket, 400, "Secure local transport required", strictTransportSecurity);
      return;
    }
    if (typeof request.headers.host !== "string" || request.headers.host.toLowerCase() !== sessionOrigin.host) {
      rejectUpgrade(socket, 400, "Invalid request", strictTransportSecurity);
      return;
    }
    proxyUpgradeToNext(request, socket, head, options.nextPort, sessionOrigin.origin, sessionOrigin.host, clientIp, strictTransportSecurity);
  });

  return { origin: sessionOrigin.origin, networkMode, bindAddress, port: sessionOrigin.port, nextPort: options.nextPort, workspaceId, gateway, server };
}

function isMember(snapshot: WorkspaceSnapshot, address: string, workspaceId: string): boolean {
  return snapshot.guard.workspaceId.toLowerCase() === workspaceId.toLowerCase()
    && (snapshot.guard.executor.toLowerCase() === address.toLowerCase()
      || snapshot.signers.some(signer => signer.address.toLowerCase() === address.toLowerCase()));
}

function requireFreshMembership(snapshot: WorkspaceSnapshot, address: string, workspaceId: string): void {
  if (!isMember(snapshot, address, workspaceId)) {
    throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
  }
}

export async function startLocalDianaSessionServer(options: LocalDianaSessionServerOptions): Promise<LocalDianaSessionServer> {
  const local = createLocalDianaSessionServer(options);
  await new Promise<void>((resolveListen, reject) => {
    local.server.once("error", reject);
    local.server.listen(local.port, local.bindAddress, () => {
      local.server.off("error", reject);
      resolveListen();
    });
  });
  return local;
}

async function runFromEnvironment(): Promise<void> {
  const networkMode = process.env.ORRIV_SESSION_NETWORK_MODE ?? "loopback";
  if (networkMode !== "loopback" && networkMode !== "public-direct-tls") {
    throw new Error("ORRIV_SESSION_NETWORK_MODE must be loopback or public-direct-tls");
  }
  const publicMode = networkMode === "public-direct-tls";
  const origin = publicMode ? process.env.ORRIV_PUBLIC_ORIGIN : process.env.ORRIV_LOCAL_ORIGIN;
  const tlsKeyPath = publicMode ? process.env.ORRIV_PUBLIC_TLS_KEY_FILE : process.env.ORRIV_LOCAL_TLS_KEY_FILE;
  const tlsCertPath = publicMode ? process.env.ORRIV_PUBLIC_TLS_CERT_FILE : process.env.ORRIV_LOCAL_TLS_CERT_FILE;
  const nextPortText = (publicMode ? process.env.ORRIV_PUBLIC_NEXT_PORT : process.env.ORRIV_LOCAL_NEXT_PORT) ?? "3000";
  const bindAddress = publicMode ? process.env.ORRIV_PUBLIC_BIND_ADDRESS : undefined;
  if (!origin || !tlsKeyPath || !tlsCertPath || !/^[1-9][0-9]*$/.test(nextPortText)) {
    throw new Error(publicMode
      ? "Public direct TLS mode requires ORRIV_PUBLIC_ORIGIN, ORRIV_PUBLIC_BIND_ADDRESS, ORRIV_PUBLIC_TLS_KEY_FILE, ORRIV_PUBLIC_TLS_CERT_FILE, and a valid optional ORRIV_PUBLIC_NEXT_PORT"
      : "Set ORRIV_LOCAL_ORIGIN, ORRIV_LOCAL_TLS_KEY_FILE, ORRIV_LOCAL_TLS_CERT_FILE, and a valid optional ORRIV_LOCAL_NEXT_PORT");
  }
  const local = await startLocalDianaSessionServer({
    origin,
    networkMode,
    ...(publicMode ? { bindAddress } : {}),
    nextPort: Number(nextPortText),
    tlsOptions: { key: await readFile(resolve(tlsKeyPath)), cert: await readFile(resolve(tlsCertPath)) },
    dianaEnvironment: process.env,
  });
  process.stdout.write(`${publicMode ? "Public direct TLS" : "Local"} Orriv HTTPS origin: ${local.origin}\nNext.js loopback upstream: 127.0.0.1:${local.nextPort}\n`);
  await new Promise<void>(resolveStop => {
    process.once("SIGINT", resolveStop);
    process.once("SIGTERM", resolveStop);
  });
  await new Promise<void>((resolveClose, reject) => local.server.close(error => error ? reject(error) : resolveClose()));
}

const entrypoint = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entrypoint && import.meta.url === entrypoint) await runFromEnvironment();

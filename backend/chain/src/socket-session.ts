import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer, type ServerOptions } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TLSSocket } from "node:tls";
import {
  createSessionHttpHandler,
  type SessionHttpAuth,
  type SessionHttpConfig,
  type SessionHttpRateOperation,
} from "./session-http.ts";
import type { SessionIdentity } from "./session-auth.ts";

const RATE_WINDOW_MS = 60_000;
const MAX_RATE_BUCKETS = 4096;
const DEFAULT_LIMITS: Readonly<Record<SessionHttpRateOperation, number>> = Object.freeze({
  challenge: 12,
  verify: 12,
  logout: 30,
  "workspace-read": 60,
  "proposal-read": 30,
  "history-read": 30,
  "approval-context": 30,
  "approval-receipt": 30,
  "proposal-prepare": 30,
  "proposal-receipt": 30,
  "execution-prepare": 30,
  "execution-receipt": 30,
  "window-status": 30,
  "candidate-signer-inspect": 20,
  "candidate-target-inspect": 20,
});

export interface SocketSessionRateLimitOptions {
  windowMs?: number;
  maxBuckets?: number;
  limits?: Partial<Record<SessionHttpRateOperation, number>>;
  now?: () => number;
}

export interface SocketSessionDependencies {
  auth: SessionHttpAuth;
  readWorkspace: (identity: SessionIdentity) => Promise<unknown>;
  readProposal?: (identity: SessionIdentity, proposalId: string) => Promise<unknown>;
  readHistory?: (identity: SessionIdentity, cursor?: string) => Promise<unknown>;
  readApprovalContext?: (identity: SessionIdentity, proposalId: string) => Promise<unknown>;
  readApprovalReceipt?: (identity: SessionIdentity, input: { proposalId: string; fingerprint: string; transactionHash: string; calldataSha256: string }) => Promise<unknown>;
  readProposalReceipt?: (identity: SessionIdentity, input: { transactionHash: string; calldataSha256: string }) => Promise<unknown>;
  prepareProposal?: (identity: SessionIdentity, action: unknown, expiry: string) => Promise<unknown>;
  prepareExecution?: (identity: SessionIdentity, proposalId: string) => Promise<unknown>;
  readExecutionReceipt?: (identity: SessionIdentity, proposalId: string, transactionHash: string) => Promise<unknown>;
  readWindowStatus?: (identity: SessionIdentity) => Promise<unknown>;
  inspectCandidateSigner?: (identity: SessionIdentity, candidateAddress: string, currentSigner?: string) => Promise<unknown>;
  inspectCandidateTarget?: (identity: SessionIdentity, candidateAddress: string, kind: "pause" | "registry") => Promise<unknown>;
  rateLimit?: SocketSessionRateLimitOptions;
}

interface RateBucket {
  startedAt: number;
  count: number;
}

function ipKey(value: string | undefined): string | null {
  if (!value) return null;
  const normalized = value.toLowerCase().startsWith("::ffff:") ? value.slice(7) : value;
  return isIP(normalized) === 0 ? null : normalized.toLowerCase();
}

/** Bounded fixed-window limiter for a single long-lived process. */
export function createBoundedSocketSessionRateLimiter(options: SocketSessionRateLimitOptions = {}) {
  const windowMs = options.windowMs ?? RATE_WINDOW_MS;
  const maxBuckets = options.maxBuckets ?? MAX_RATE_BUCKETS;
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  if (!Number.isSafeInteger(windowMs) || windowMs < 1 || windowMs > 60 * 60_000) {
    throw new TypeError("socket session rate-limit window is outside its allowed range");
  }
  if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1 || maxBuckets > MAX_RATE_BUCKETS) {
    throw new TypeError("socket session rate-limit capacity is outside its allowed range");
  }
  for (const operation of Object.keys(DEFAULT_LIMITS) as SessionHttpRateOperation[]) {
    if (!Number.isSafeInteger(limits[operation]) || limits[operation]! < 1 || limits[operation]! > 10_000) {
      throw new TypeError("socket session rate limit is outside its allowed range");
    }
  }

  const buckets = new Map<string, RateBucket>();
  return function consumeRateLimit(clientIp: string, operation: SessionHttpRateOperation): boolean {
    const normalizedIp = ipKey(clientIp);
    if (!normalizedIp) return false;
    const at = now();
    for (const [key, bucket] of buckets) {
      if (at - bucket.startedAt >= windowMs) buckets.delete(key);
    }

    const key = `${normalizedIp}\n${operation}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      if (buckets.size >= maxBuckets) return false;
      bucket = { startedAt: at, count: 0 };
      buckets.set(key, bucket);
    }
    if (bucket.count >= limits[operation]) return false;
    bucket.count++;
    return true;
  };
}

function sendBoundaryFailure(response: ServerResponse, status: number): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const body = status === 503 ? "Service unavailable" : "Secure transport required";
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(body);
}

function requestHeaders(request: IncomingMessage): Headers {
  const result = new Headers();
  // Allowlist only fields required by the session boundary. Forwarded and host headers
  // are deliberately not copied into the Web Request.
  for (const name of ["origin", "content-type", "content-length", "cookie"] as const) {
    const value = request.headers[name];
    if (typeof value === "string") result.set(name, value);
  }
  return result;
}

/**
 * Local integration adapter only. Rate keys come from the accepted socket peer,
 * never request headers. Do not use behind a proxy unless proxy trust is separately
 * proven and the peer address is intentionally the proxy address.
 */
export function createSocketSessionRequestListener(
  config: SessionHttpConfig,
  dependencies: SocketSessionDependencies,
) {
  const expectedHost = new URL(config.origin).host.toLowerCase();
  const clientByRequest = new WeakMap<Request, string>();
  const consumeRateLimit = createBoundedSocketSessionRateLimiter(dependencies.rateLimit);
  const handleSessionRequest = createSessionHttpHandler(config, {
    auth: dependencies.auth,
    getTrustedRateLimitKey: async request => clientByRequest.get(request) ?? null,
    consumeRateLimit: async (key, operation) => consumeRateLimit(key, operation),
    readWorkspace: dependencies.readWorkspace,
    readProposal: dependencies.readProposal,
    readHistory: dependencies.readHistory,
    readApprovalContext: dependencies.readApprovalContext,
    readApprovalReceipt: dependencies.readApprovalReceipt,
    prepareProposal: dependencies.prepareProposal,
    readProposalReceipt: dependencies.readProposalReceipt,
    prepareExecution: dependencies.prepareExecution,
    readExecutionReceipt: dependencies.readExecutionReceipt,
    readWindowStatus: dependencies.readWindowStatus,
    inspectCandidateSigner: dependencies.inspectCandidateSigner,
    inspectCandidateTarget: dependencies.inspectCandidateTarget,
  });

  return async function handleSocketRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!(request.socket instanceof TLSSocket) || request.socket.encrypted !== true) {
      sendBoundaryFailure(response, 400);
      return;
    }
    const clientIp = ipKey(request.socket.remoteAddress);
    if (!clientIp) {
      sendBoundaryFailure(response, 503);
      return;
    }
    if (typeof request.headers.host !== "string" || request.headers.host.toLowerCase() !== expectedHost) {
      sendBoundaryFailure(response, 400);
      return;
    }

    const requestTarget = request.url;
    if (typeof requestTarget !== "string" || !requestTarget.startsWith("/") || requestTarget.startsWith("//")) {
      sendBoundaryFailure(response, 400);
      return;
    }

    let webRequest: Request;
    try {
      const url = new URL(requestTarget, config.origin);
      const method = request.method ?? "GET";
      const body = method === "GET" || method === "HEAD"
        ? undefined
        : Readable.toWeb(request) as ReadableStream<Uint8Array>;
      webRequest = new Request(url, {
        method,
        headers: requestHeaders(request),
        body,
        ...(body ? { duplex: "half" } : {}),
      } as RequestInit & { duplex: "half" });
    } catch {
      sendBoundaryFailure(response, 400);
      return;
    }

    clientByRequest.set(webRequest, clientIp);
    try {
      const result = await handleSessionRequest(webRequest);
      const outgoingHeaders: Record<string, string | string[]> = {};
      result.headers.forEach((value, name) => { outgoingHeaders[name] = value; });
      const setCookies = (result.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.();
      if (setCookies?.length) outgoingHeaders["set-cookie"] = setCookies;
      response.writeHead(result.status, outgoingHeaders);
      if (!result.body) {
        response.end();
        return;
      }
      await pipeline(Readable.fromWeb(result.body as never), response);
    } catch {
      sendBoundaryFailure(response, 503);
    } finally {
      clientByRequest.delete(webRequest);
    }
  };
}

/** HTTPS-only local server constructor. Caller owns listen/close and TLS material. */
export function createSocketSessionHttpsServer(
  tlsOptions: ServerOptions,
  config: SessionHttpConfig,
  dependencies: SocketSessionDependencies,
): HttpsServer {
  return createHttpsServer(tlsOptions, createSocketSessionRequestListener(config, dependencies));
}

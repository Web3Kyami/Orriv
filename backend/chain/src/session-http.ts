import { SessionAuthError, type SessionChallenge, type SessionIdentity } from "./session-auth.ts";
import { ChainReadError } from "./index.ts";
import { LiveProposalError } from "./live-proposals.ts";
import { LiveExecutionError } from "./live-execution.ts";
import { CandidateOnboardingError } from "./candidate-onboarding.ts";

export const SESSION_HTTP_PATHS = {
  challenge: "/session/challenge",
  verify: "/session/verify",
  logout: "/session/logout",
  workspaceRead: "/workspace/read",
  proposalRead: "/workspace/proposal",
  historyRead: "/workspace/history",
  approvalContext: "/workspace/approval-context",
  approvalReceipt: "/workspace/approval-receipt",
  proposalPrepare: "/workspace/proposal-prepare",
  proposalReceipt: "/workspace/proposal-receipt",
  executionPrepare: "/workspace/execution-prepare",
  executionReceipt: "/workspace/execution-receipt",
  windowStatus: "/workspace/window-status",
  candidateSigner: "/workspace/candidate-signer",
  candidateTarget: "/workspace/candidate-target",
} as const;

const SESSION_COOKIE = "__Host-orriv_session";
const MAX_CONFIGURED_COOKIE_AGE_SECONDS = 30 * 60;
const DEFAULT_BODY_LIMIT_BYTES = 4096;
const MAX_BODY_LIMIT_BYTES = 64 * 1024;

export type SessionHttpRateOperation = "challenge" | "verify" | "logout" | "workspace-read" | "proposal-read" | "history-read" | "approval-context" | "approval-receipt" | "proposal-prepare" | "proposal-receipt" | "execution-prepare" | "execution-receipt" | "window-status" | "candidate-signer-inspect" | "candidate-target-inspect";

export interface SessionHttpAuth {
  createChallenge(input: { address: string; origin: string }): Promise<SessionChallenge>;
  verifyChallenge(input: { challengeId: string; signature: string; origin: string }): Promise<{ token: string; expiresAt: string }>;
  authorizeSession(input: { token: string; origin: string }): Promise<SessionIdentity>;
  logout(input: { token: string; origin: string }): void | Promise<void>;
}

export interface SessionHttpConfig {
  /** Fixed public application origin. Must be an exact HTTPS origin with no path. */
  origin: string;
  maxBodyBytes?: number;
  cookieMaxAgeSeconds?: number;
  now?: () => number;
}

export interface SessionHttpDependencies {
  auth: SessionHttpAuth;
  /** Must derive the key from trusted connection metadata, never X-Forwarded-* headers. */
  getTrustedRateLimitKey: (request: Request) => Promise<string | null>;
  /** Apply a bounded server-side limiter. Missing/throwing dependencies fail closed. */
  consumeRateLimit: (key: string, operation: SessionHttpRateOperation) => Promise<boolean>;
  /** This callback must read fresh authoritative workspace state after auth rechecks membership. */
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
}

class HttpBoundaryError extends Error {
  readonly status: number;
  readonly publicMessage: string;

  constructor(status: number, publicMessage: string) {
    super(publicMessage);
    this.status = status;
    this.publicMessage = publicMessage;
  }
}

function configuredOrigin(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError("session HTTP origin must be an exact HTTPS origin");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.origin !== value
    || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new TypeError("session HTTP origin must be an exact HTTPS origin");
  }
  return parsed.origin;
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value as Record<string, unknown>).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

async function readJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") throw new HttpBoundaryError(400, "Invalid request");

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) throw new HttpBoundaryError(400, "Invalid request");
    if (Number(contentLength) > maxBytes) throw new HttpBoundaryError(413, "Request body is too large");
  }

  if (!request.body) throw new HttpBoundaryError(400, "Invalid request");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new HttpBoundaryError(413, "Request body is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new HttpBoundaryError(400, "Invalid request");
  }
}

function sessionTokenFromCookie(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  const matches: string[] = [];
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === SESSION_COOKIE) matches.push(part.slice(separator + 1).trim());
  }
  if (matches.length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(matches[0]!)) return null;
  return matches[0]!;
}

function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}

const expiredSessionCookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;

function jsonResponse(body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  let serialized: string;
  try {
    const encoded = JSON.stringify(body, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
    if (typeof encoded !== "string") throw new TypeError("response is not JSON serializable");
    serialized = encoded;
  } catch {
    serialized = "{\"error\":\"Service unavailable\"}";
    status = 503;
  }
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  return new Response(serialized, { status, headers });
}

function emptyResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

function errorResponse(error: unknown): Response {
  if (error instanceof HttpBoundaryError) return jsonResponse({ error: error.publicMessage }, error.status);
  if (error instanceof ChainReadError && error.code === "INVALID_INPUT") return jsonResponse({ error: "Invalid request" }, 400);
  if (error instanceof LiveProposalError) return jsonResponse({ error: "Proposal unavailable" }, error.code === "CHAIN_UNAVAILABLE" || error.code === "STALE_SNAPSHOT" ? 503 : 400);
  if (error instanceof LiveExecutionError) return jsonResponse({ error: "Execution unavailable" }, error.code === "CHAIN_UNAVAILABLE" || error.code === "STALE_SNAPSHOT" ? 503 : 400);
  if (error instanceof CandidateOnboardingError) {
    const status = error.code === "CHAIN_UNAVAILABLE" || error.code === "STALE_SNAPSHOT" ? 503
      : error.code === "UNAUTHORIZED" ? 401 : 400;
    return jsonResponse({ error: status === 401 ? "Authentication failed" : status === 503 ? "Service unavailable" : "Candidate unavailable" }, status);
  }
  if (error instanceof SessionAuthError) {
    if (error.code === "INVALID_REQUEST") return jsonResponse({ error: "Invalid request" }, 400);
    if (error.code === "INVALID_ORIGIN") return jsonResponse({ error: "Origin not allowed" }, 403);
    return jsonResponse({ error: "Authentication failed" }, 401);
  }
  return jsonResponse({ error: "Service unavailable" }, 503);
}

function escapeCookieToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value);
}

/**
 * POST-only web-standard handler factory. Keep this behind a same-origin route adapter;
 * do not deploy the process-local auth store on multiple instances without shared session state.
 */
export function createSessionHttpHandler(configInput: SessionHttpConfig, dependencies: SessionHttpDependencies) {
  const origin = configuredOrigin(configInput.origin);
  const maxBodyBytes = configInput.maxBodyBytes ?? DEFAULT_BODY_LIMIT_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > MAX_BODY_LIMIT_BYTES) {
    throw new TypeError("session HTTP body limit is outside its allowed range");
  }
  const cookieAgeLimit = configInput.cookieMaxAgeSeconds ?? 15 * 60;
  if (!Number.isInteger(cookieAgeLimit) || cookieAgeLimit < 1 || cookieAgeLimit > MAX_CONFIGURED_COOKIE_AGE_SECONDS) {
    throw new TypeError("session cookie age is outside its allowed range");
  }
  const now = configInput.now ?? Date.now;

  return async function handleSessionRequest(request: Request): Promise<Response> {
    try {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }

      let requestUrl: URL;
      try {
        requestUrl = new URL(request.url);
      } catch {
        throw new HttpBoundaryError(400, "Invalid request");
      }
      if (requestUrl.origin !== origin || request.headers.get("origin") !== origin) {
        throw new HttpBoundaryError(403, "Origin not allowed");
      }
      if (requestUrl.search || requestUrl.hash) throw new HttpBoundaryError(404, "Not found");

      let operation: SessionHttpRateOperation;
      switch (requestUrl.pathname) {
        case SESSION_HTTP_PATHS.challenge: operation = "challenge"; break;
        case SESSION_HTTP_PATHS.verify: operation = "verify"; break;
        case SESSION_HTTP_PATHS.logout: operation = "logout"; break;
        case SESSION_HTTP_PATHS.workspaceRead: operation = "workspace-read"; break;
        case SESSION_HTTP_PATHS.proposalRead: operation = "proposal-read"; break;
        case SESSION_HTTP_PATHS.historyRead: operation = "history-read"; break;
        case SESSION_HTTP_PATHS.approvalContext: operation = "approval-context"; break;
        case SESSION_HTTP_PATHS.approvalReceipt: operation = "approval-receipt"; break;
        case SESSION_HTTP_PATHS.proposalPrepare: operation = "proposal-prepare"; break;
        case SESSION_HTTP_PATHS.proposalReceipt: operation = "proposal-receipt"; break;
        case SESSION_HTTP_PATHS.executionPrepare: operation = "execution-prepare"; break;
        case SESSION_HTTP_PATHS.executionReceipt: operation = "execution-receipt"; break;
        case SESSION_HTTP_PATHS.windowStatus: operation = "window-status"; break;
        case SESSION_HTTP_PATHS.candidateSigner: operation = "candidate-signer-inspect"; break;
        case SESSION_HTTP_PATHS.candidateTarget: operation = "candidate-target-inspect"; break;
        default: throw new HttpBoundaryError(404, "Not found");
      }

      let rateKey: string | null;
      let allowed: boolean;
      try {
        rateKey = await dependencies.getTrustedRateLimitKey(request);
        if (typeof rateKey !== "string" || rateKey.trim().length === 0 || rateKey.length > 256) {
          throw new Error("trusted rate-limit key unavailable");
        }
        allowed = await dependencies.consumeRateLimit(rateKey, operation);
        if (typeof allowed !== "boolean") throw new Error("rate-limit result unavailable");
      } catch {
        throw new HttpBoundaryError(503, "Service unavailable");
      }
      if (!allowed) throw new HttpBoundaryError(429, "Too many requests");

      const body = await readJsonBody(request, maxBodyBytes);
      if (operation === "challenge") {
        if (!hasExactKeys(body, ["address"]) || typeof body.address !== "string") {
          throw new HttpBoundaryError(400, "Invalid request");
        }
        const challenge = await dependencies.auth.createChallenge({ address: body.address, origin });
        return jsonResponse(challenge, 200);
      }

      if (operation === "verify") {
        if (!hasExactKeys(body, ["challengeId", "signature"])
          || typeof body.challengeId !== "string" || typeof body.signature !== "string") {
          throw new HttpBoundaryError(400, "Invalid request");
        }
        const session = await dependencies.auth.verifyChallenge({
          challengeId: body.challengeId,
          signature: body.signature,
          origin,
        });
        if (!escapeCookieToken(session.token)) {
          await dependencies.auth.logout({ token: session.token, origin });
          throw new HttpBoundaryError(503, "Service unavailable");
        }
        const remainingSeconds = Math.floor((Date.parse(session.expiresAt) - now()) / 1000);
        const maxAge = Math.min(cookieAgeLimit, remainingSeconds);
        if (!Number.isFinite(remainingSeconds) || maxAge < 1) {
          await dependencies.auth.logout({ token: session.token, origin });
          throw new HttpBoundaryError(503, "Service unavailable");
        }
        return jsonResponse(
          { expiresAt: session.expiresAt },
          200,
          { "Set-Cookie": sessionCookie(session.token, maxAge) },
        );
      }

      if (operation === "execution-prepare" || operation === "execution-receipt") {
        const keys = operation === "execution-prepare" ? ["proposalId"] : ["proposalId", "transactionHash"];
        if (!hasExactKeys(body, keys) || typeof body.proposalId !== "string" || !/^0x[0-9a-f]{64}$/i.test(body.proposalId)
          || (operation === "execution-receipt" && (typeof body.transactionHash !== "string" || !/^0x[0-9a-f]{64}$/i.test(body.transactionHash)))) throw new HttpBoundaryError(400, "Invalid request");
        const token = sessionTokenFromCookie(request);
        if (!token) throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
        const identity = await dependencies.auth.authorizeSession({ token, origin });
        if (operation === "execution-prepare") {
          if (!dependencies.prepareExecution) throw new HttpBoundaryError(503, "Service unavailable");
          return jsonResponse(await dependencies.prepareExecution(identity, body.proposalId), 200);
        }
        if (!dependencies.readExecutionReceipt) throw new HttpBoundaryError(503, "Service unavailable");
        return jsonResponse(await dependencies.readExecutionReceipt(identity, body.proposalId, body.transactionHash as string), 200);
      }
      if (operation === "proposal-receipt") {
        if (!hasExactKeys(body, ["transactionHash", "calldataSha256"]) || typeof body.transactionHash !== "string" || !/^0x[0-9a-f]{64}$/i.test(body.transactionHash) || typeof body.calldataSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(body.calldataSha256)) throw new HttpBoundaryError(400, "Invalid request");
        const token = sessionTokenFromCookie(request);
        if (!token) throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
        const identity = await dependencies.auth.authorizeSession({ token, origin });
        if (!dependencies.readProposalReceipt) throw new HttpBoundaryError(503, "Service unavailable");
        return jsonResponse(await dependencies.readProposalReceipt(identity, { transactionHash: body.transactionHash, calldataSha256: body.calldataSha256 }), 200);
      }
      if (operation === "proposal-prepare") {
        if (!hasExactKeys(body, ["action", "expiry"]) || !body.action || typeof body.action !== "object" || Array.isArray(body.action)
          || typeof body.expiry !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(body.expiry)) throw new HttpBoundaryError(400, "Invalid request");
        const token = sessionTokenFromCookie(request);
        if (!token) throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
        const identity = await dependencies.auth.authorizeSession({ token, origin });
        if (!dependencies.prepareProposal) throw new HttpBoundaryError(503, "Service unavailable");
        return jsonResponse(await dependencies.prepareProposal(identity, body.action, body.expiry), 200);
      }
      if (operation === "candidate-signer-inspect") {
        const replacement = hasExactKeys(body, ["candidateAddress", "currentSigner"]);
        if (!(hasExactKeys(body, ["candidateAddress"]) || replacement) || typeof body.candidateAddress !== "string"
          || !/^0x[0-9a-f]{40}$/i.test(body.candidateAddress)) throw new HttpBoundaryError(400, "Invalid request");
        if (replacement && (typeof body.currentSigner !== "string" || !/^0x[0-9a-f]{40}$/i.test(body.currentSigner))) throw new HttpBoundaryError(400, "Invalid request");
        const token = sessionTokenFromCookie(request);
        if (!token) throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
        const identity = await dependencies.auth.authorizeSession({ token, origin });
        if (!dependencies.inspectCandidateSigner) throw new HttpBoundaryError(503, "Service unavailable");
        return jsonResponse(await dependencies.inspectCandidateSigner(identity, body.candidateAddress, replacement ? body.currentSigner as string : undefined), 200);
      }
      if (operation === "candidate-target-inspect") {
        if (!hasExactKeys(body, ["candidateAddress", "kind"]) || typeof body.candidateAddress !== "string"
          || !/^0x[0-9a-f]{40}$/i.test(body.candidateAddress)
          || (body.kind !== "pause" && body.kind !== "registry")) throw new HttpBoundaryError(400, "Invalid request");
        const token = sessionTokenFromCookie(request);
        if (!token) throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
        const identity = await dependencies.auth.authorizeSession({ token, origin });
        if (!dependencies.inspectCandidateTarget) throw new HttpBoundaryError(503, "Service unavailable");
        return jsonResponse(await dependencies.inspectCandidateTarget(identity, body.candidateAddress, body.kind), 200);
      }
      if (operation === "approval-receipt") {
        if (!hasExactKeys(body, ["proposalId", "fingerprint", "transactionHash", "calldataSha256"])
          || typeof body.proposalId !== "string" || !/^0x[0-9a-f]{64}$/i.test(body.proposalId)
          || typeof body.fingerprint !== "string" || !/^0x[0-9a-f]{64}$/i.test(body.fingerprint)
          || typeof body.transactionHash !== "string" || !/^0x[0-9a-f]{64}$/i.test(body.transactionHash)
          || typeof body.calldataSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(body.calldataSha256)) throw new HttpBoundaryError(400, "Invalid request");
        const token = sessionTokenFromCookie(request);
        if (!token) throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
        const identity = await dependencies.auth.authorizeSession({ token, origin });
        if (!dependencies.readApprovalReceipt) throw new HttpBoundaryError(503, "Service unavailable");
        return jsonResponse(await dependencies.readApprovalReceipt(identity, { proposalId: body.proposalId, fingerprint: body.fingerprint, transactionHash: body.transactionHash, calldataSha256: body.calldataSha256 }), 200);
      }
      if (operation === "approval-context") {
        if (!hasExactKeys(body, ["proposalId"]) || typeof body.proposalId !== "string" || !/^0x[0-9a-f]{64}$/i.test(body.proposalId)) throw new HttpBoundaryError(400, "Invalid request");
        const token = sessionTokenFromCookie(request);
        if (!token) throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
        const identity = await dependencies.auth.authorizeSession({ token, origin });
        if (!dependencies.readApprovalContext) throw new HttpBoundaryError(503, "Service unavailable");
        return jsonResponse(await dependencies.readApprovalContext(identity, body.proposalId), 200);
      }
      if (operation === "proposal-read") {
        if (!hasExactKeys(body, ["proposalId"]) || typeof body.proposalId !== "string" || !/^0x[0-9a-f]{64}$/i.test(body.proposalId)) throw new HttpBoundaryError(400, "Invalid request");
        const token = sessionTokenFromCookie(request);
        if (!token) throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
        const identity = await dependencies.auth.authorizeSession({ token, origin });
        if (!dependencies.readProposal) throw new HttpBoundaryError(503, "Service unavailable");
        return jsonResponse(await dependencies.readProposal(identity, body.proposalId), 200);
      }
      if (operation === "history-read") {
        if (!(hasExactKeys(body, []) || (hasExactKeys(body, ["cursor"]) && typeof body.cursor === "string" && body.cursor.length <= 4096))) {
          throw new HttpBoundaryError(400, "Invalid request");
        }
        const token = sessionTokenFromCookie(request);
        if (!token) throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
        const identity = await dependencies.auth.authorizeSession({ token, origin });
        if (!dependencies.readHistory) throw new HttpBoundaryError(503, "Service unavailable");
        const cursor = hasExactKeys(body, ["cursor"]) ? body.cursor as string : undefined;
        return jsonResponse(await dependencies.readHistory(identity, cursor), 200);
      }
      if (!hasExactKeys(body, [])) throw new HttpBoundaryError(400, "Invalid request");
      if (operation === "logout") {
        const token = sessionTokenFromCookie(request);
        if (token) {
          try { await dependencies.auth.logout({ token, origin }); }
          catch { return jsonResponse({ error: "Service unavailable" }, 503, { "Set-Cookie": expiredSessionCookie }); }
        }
        return emptyResponse(204, { "Set-Cookie": expiredSessionCookie });
      }

      const token = sessionTokenFromCookie(request);
      if (!token) throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
      const identity = await dependencies.auth.authorizeSession({ token, origin });
      if (operation === "window-status") {
        if (!dependencies.readWindowStatus) throw new HttpBoundaryError(503, "Service unavailable");
        return jsonResponse(await dependencies.readWindowStatus(identity), 200);
      }
      const workspace = await dependencies.readWorkspace(identity);
      return jsonResponse(workspace, 200);
    } catch (error) {
      const response = errorResponse(error);
      if (error instanceof SessionAuthError && error.code === "SESSION_INVALID") {
        const token = sessionTokenFromCookie(request);
        if (token) {
          try { await dependencies.auth.logout({ token, origin }); }
          catch { return jsonResponse({ error: "Service unavailable" }, 503, { "Set-Cookie": expiredSessionCookie }); }
        }
        response.headers.set("Set-Cookie", expiredSessionCookie);
      }
      return response;
    }
  };
}

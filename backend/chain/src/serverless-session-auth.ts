import { createHash, randomBytes } from "node:crypto";
import { getAddress, isAddress, verifyMessage, type Address, type Hex } from "viem";
import { SessionAuthError } from "./session-auth.ts";

export const DIANA_SERVERLESS_SESSION_CHAIN_ID = 9800 as const;
const MAX_PENDING_CHALLENGES = 2048;
const MAX_PENDING_CHALLENGES_PER_ACCOUNT = 8;
const MAX_ACTIVE_SESSIONS = 1024;
const MAX_ACTIVE_SESSIONS_PER_ACCOUNT = 8;
const MAX_CHALLENGE_TTL_SECONDS = 300;
const MIN_CHALLENGE_TTL_SECONDS = 15;
const MAX_SESSION_TTL_SECONDS = 30 * 60;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export type SessionAuthErrorCode =
  | "INVALID_REQUEST"
  | "INVALID_ORIGIN"
  | "INVALID_CHALLENGE"
  | "INVALID_SIGNATURE"
  | "UNAUTHORIZED"
  | "SESSION_INVALID";

export { SessionAuthError };

export interface SessionAuthConfig {
  origin: string;
  domain: string;
  workspaceId: string;
  challengeTtlSeconds?: number;
  sessionTtlSeconds?: number;
}

export interface SessionChallenge {
  challengeId: string;
  message: string;
  expiresAt: string;
}

export interface SessionIdentity {
  address: Address;
  workspaceId: Address;
  chainId: typeof DIANA_SERVERLESS_SESSION_CHAIN_ID;
}

export interface SessionAuthDependencies {
  verifyPersonalSignature?: (address: Address, message: string, signature: Hex) => Promise<boolean>;
  /** Must read authoritative current membership on every call. */
  isWorkspaceMember: (address: Address, workspaceId: Address) => Promise<boolean>;
  now?: () => number;
}

export interface SessionChallengeRecord {
  address: Address;
  message: string;
  expiresAt: number;
}

export interface SessionRecord {
  identity: SessionIdentity;
  expiresAt: number;
}

export interface SessionCapacityLimits {
  global: number;
  perAccount: number;
}

/**
 * Shared storage seam for a serverless deployment. Every method that combines
 * a read with a write must be atomic across all instances (for Redis, use a
 * transaction or Lua script). Implementations must not persist raw session
 * tokens; keys passed to session methods are SHA-256 token digests.
 */
export interface ServerlessSessionStore {
  /** Atomically prune expired records, check both caps, and insert if allowed. */
  putChallenge(id: string, record: SessionChallengeRecord, now: number, limits: SessionCapacityLimits): Promise<boolean>;
  /** Atomically consume a pending challenge, returning it only once and only before expiry. */
  takeChallenge(id: string, now: number): Promise<SessionChallengeRecord | null>;
  /** Atomically prune expired sessions, check both caps, and insert if allowed. */
  createSession(tokenDigest: string, record: SessionRecord, now: number, limits: SessionCapacityLimits): Promise<boolean>;
  /** Read an unexpired session; expired records should be removed atomically with the read. */
  getSession(tokenDigest: string, now: number): Promise<SessionRecord | null>;
  deleteSession(tokenDigest: string): Promise<void>;
}

export interface ServerlessSessionAuthDependencies extends SessionAuthDependencies {
  store: ServerlessSessionStore;
}

function invalid(code: SessionAuthErrorCode, message: string): never {
  throw new SessionAuthError(code, message);
}

function normalizeAddress(value: string): Address {
  if (!isAddress(value)) return invalid("INVALID_REQUEST", "account address is invalid");
  const address = getAddress(value);
  if (address.toLowerCase() === ZERO_ADDRESS) return invalid("INVALID_REQUEST", "zero address is not a valid identity");
  return address;
}

function validateOrigin(origin: string, domain: string): string {
  let parsed: URL;
  try { parsed = new URL(origin); } catch { return invalid("INVALID_ORIGIN", "request origin is not allowed"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.origin !== origin
    || parsed.host !== domain || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return invalid("INVALID_ORIGIN", "request origin is not allowed");
  }
  return parsed.origin;
}

function validateConfig(config: SessionAuthConfig) {
  const origin = validateOrigin(config.origin, config.domain);
  if (!config.domain || config.domain.includes("/") || config.domain.includes("@")) {
    invalid("INVALID_REQUEST", "configured session domain is invalid");
  }
  const challengeTtlSeconds = config.challengeTtlSeconds ?? 90;
  if (!Number.isInteger(challengeTtlSeconds) || challengeTtlSeconds < MIN_CHALLENGE_TTL_SECONDS
    || challengeTtlSeconds > MAX_CHALLENGE_TTL_SECONDS) {
    invalid("INVALID_REQUEST", "configured challenge lifetime is outside its allowed range");
  }
  const sessionTtlSeconds = config.sessionTtlSeconds ?? 15 * 60;
  if (!Number.isInteger(sessionTtlSeconds) || sessionTtlSeconds < 1 || sessionTtlSeconds > MAX_SESSION_TTL_SECONDS) {
    invalid("INVALID_REQUEST", "configured session lifetime is outside its allowed range");
  }
  return { origin, domain: config.domain, workspaceId: normalizeAddress(config.workspaceId), challengeTtlSeconds, sessionTtlSeconds };
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function validPersonalSignature(value: string): value is Hex {
  return /^0x(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/.test(value);
}

/**
 * Create an auth boundary backed by shared atomic storage. A Redis adapter can
 * implement the store with Lua scripts; no Redis client or credentials are
 * coupled to this module. Session tokens belong in HttpOnly, Secure,
 * SameSite cookies at the HTTP adapter.
 */
export function createServerlessSessionAuth(configInput: SessionAuthConfig, dependencies: ServerlessSessionAuthDependencies) {
  const config = validateConfig(configInput);
  const now = dependencies.now ?? Date.now;
  const verify = dependencies.verifyPersonalSignature ?? ((address: Address, message: string, signature: Hex) =>
    verifyMessage({ address, message, signature }));
  const limits = Object.freeze({ global: MAX_PENDING_CHALLENGES, perAccount: MAX_PENDING_CHALLENGES_PER_ACCOUNT });
  const sessionLimits = Object.freeze({ global: MAX_ACTIVE_SESSIONS, perAccount: MAX_ACTIVE_SESSIONS_PER_ACCOUNT });

  function checkOrigin(origin: string): void {
    if (validateOrigin(origin, config.domain) !== config.origin) invalid("INVALID_ORIGIN", "request origin is not allowed");
  }

  async function checkMembership(address: Address): Promise<void> {
    let allowed = false;
    try { allowed = await dependencies.isWorkspaceMember(address, config.workspaceId); }
    catch { invalid("UNAUTHORIZED", "workspace authorization could not be verified"); }
    if (!allowed) invalid("UNAUTHORIZED", "account is not authorized for this workspace");
  }

  return Object.freeze({
    async createChallenge(input: { address: string; origin: string }): Promise<SessionChallenge> {
      checkOrigin(input.origin);
      const address = normalizeAddress(input.address);
      const issuedAt = now();
      const expiresAt = issuedAt + config.challengeTtlSeconds * 1000;
      const challengeId = randomBytes(32).toString("base64url");
      const message = [
        "Orriv session identity proof",
        `Domain: ${config.domain}`,
        `Origin: ${config.origin}`,
        `Chain ID: ${DIANA_SERVERLESS_SESSION_CHAIN_ID}`,
        `Workspace: ${config.workspaceId}`,
        `Account: ${address}`,
        `Nonce: ${challengeId}`,
        `Issued At: ${new Date(issuedAt).toISOString()}`,
        `Expiration Time: ${new Date(expiresAt).toISOString()}`,
        "Purpose: authenticate this account for an Orriv session only; this is not a PQ approval.",
      ].join("\n");
      if (!await dependencies.store.putChallenge(challengeId, { address, message, expiresAt }, issuedAt, limits)) {
        invalid("INVALID_REQUEST", "too many outstanding session challenges");
      }
      return { challengeId, message, expiresAt: new Date(expiresAt).toISOString() };
    },

    async verifyChallenge(input: { challengeId: string; signature: string; origin: string }): Promise<{ token: string; expiresAt: string }> {
      checkOrigin(input.origin);
      if (!/^[A-Za-z0-9_-]{43}$/.test(input.challengeId)) {
        invalid("INVALID_CHALLENGE", "challenge is missing, expired, or already used");
      }
      const challenge = await dependencies.store.takeChallenge(input.challengeId, now());
      if (!challenge) invalid("INVALID_CHALLENGE", "challenge is missing, expired, or already used");
      if (!validPersonalSignature(input.signature)) invalid("INVALID_SIGNATURE", "personal signature is invalid");
      let valid = false;
      try { valid = await verify(challenge.address, challenge.message, input.signature); }
      catch { invalid("INVALID_SIGNATURE", "personal signature is invalid"); }
      if (challenge.expiresAt <= now()) invalid("INVALID_CHALLENGE", "challenge is missing, expired, or already used");
      if (!valid) invalid("INVALID_SIGNATURE", "personal signature is invalid");

      await checkMembership(challenge.address);
      const issuedAt = now();
      if (challenge.expiresAt <= issuedAt) invalid("INVALID_CHALLENGE", "challenge is missing, expired, or already used");
      const token = randomBytes(32).toString("base64url");
      const expiresAt = issuedAt + config.sessionTtlSeconds * 1000;
      const identity: SessionIdentity = Object.freeze({
        address: challenge.address,
        workspaceId: config.workspaceId,
        chainId: DIANA_SERVERLESS_SESSION_CHAIN_ID,
      });
      if (!await dependencies.store.createSession(tokenDigest(token), { identity, expiresAt }, issuedAt, sessionLimits)) {
        invalid("UNAUTHORIZED", "active session capacity is reached");
      }
      return { token, expiresAt: new Date(expiresAt).toISOString() };
    },

    async authorizeSession(input: { token: string; origin: string }): Promise<SessionIdentity> {
      checkOrigin(input.origin);
      if (!input.token || input.token.length > 256) invalid("SESSION_INVALID", "session is invalid or expired");
      const digest = tokenDigest(input.token);
      const session = await dependencies.store.getSession(digest, now());
      if (!session || session.expiresAt <= now()) invalid("SESSION_INVALID", "session is invalid or expired");
      try { await checkMembership(session.identity.address); }
      catch (error) {
        await dependencies.store.deleteSession(digest);
        if (error instanceof SessionAuthError && error.code === "UNAUTHORIZED") {
          invalid("SESSION_INVALID", "session is invalid or expired");
        }
        throw error;
      }
      const current = await dependencies.store.getSession(digest, now());
      if (!current || current.expiresAt <= now()) {
        await dependencies.store.deleteSession(digest);
        invalid("SESSION_INVALID", "session is invalid or expired");
      }
      return current.identity;
    },

    async logout(input: { token: string; origin: string }): Promise<void> {
      checkOrigin(input.origin);
      if (typeof input.token !== "string" || input.token.length > 256) return;
      await dependencies.store.deleteSession(tokenDigest(input.token));
    },
  });
}

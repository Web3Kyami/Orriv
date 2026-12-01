import { createHash, randomBytes } from "node:crypto";
import { getAddress, isAddress, verifyMessage, type Address, type Hex } from "viem";

export const DIANA_SESSION_CHAIN_ID = 9800 as const;
const MIN_CHALLENGE_TTL_SECONDS = 15;
const MAX_CHALLENGE_TTL_SECONDS = 300;
const MAX_SESSION_TTL_SECONDS = 30 * 60;
const MAX_PENDING_CHALLENGES = 2048;
const MAX_PENDING_CHALLENGES_PER_ACCOUNT = 8;
const MAX_ACTIVE_SESSIONS = 1024;
const MAX_ACTIVE_SESSIONS_PER_ACCOUNT = 8;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export type SessionAuthErrorCode =
  | "INVALID_REQUEST"
  | "INVALID_ORIGIN"
  | "INVALID_CHALLENGE"
  | "INVALID_SIGNATURE"
  | "UNAUTHORIZED"
  | "SESSION_INVALID";

export class SessionAuthError extends Error {
  readonly code: SessionAuthErrorCode;

  constructor(code: SessionAuthErrorCode, message: string) {
    super(message);
    this.name = "SessionAuthError";
    this.code = code;
  }
}

export interface SessionAuthConfig {
  /** A single exact HTTPS origin, for example https://orriv.example. */
  origin: string;
  /** Must equal the host (including a non-default port) of origin. */
  domain: string;
  /** Server-owned workspace identity. It is never selected by challenge input. */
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
  chainId: typeof DIANA_SESSION_CHAIN_ID;
}

export interface SessionAuthDependencies {
  /** Local personal_sign recovery. This proves account identity only, not PQ approval. */
  verifyPersonalSignature?: (address: Address, message: string, signature: Hex) => Promise<boolean>;
  /** Must perform a fresh authoritative membership check for every call. */
  isWorkspaceMember: (address: Address, workspaceId: Address) => Promise<boolean>;
  now?: () => number;
}

interface StoredChallenge {
  address: Address;
  message: string;
  expiresAt: number;
  state: "pending" | "verifying";
}

interface StoredSession {
  identity: SessionIdentity;
  expiresAt: number;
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
  try {
    parsed = new URL(origin);
  } catch {
    return invalid("INVALID_ORIGIN", "request origin is not allowed");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password
    || parsed.origin !== origin || parsed.host !== domain || parsed.pathname !== "/"
    || parsed.search || parsed.hash) {
    return invalid("INVALID_ORIGIN", "request origin is not allowed");
  }
  return parsed.origin;
}

function validateConfig(config: SessionAuthConfig): {
  origin: string;
  domain: string;
  workspaceId: Address;
  challengeTtlSeconds: number;
  sessionTtlSeconds: number;
} {
  const parsedOrigin = validateOrigin(config.origin, config.domain);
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
  return {
    origin: parsedOrigin,
    domain: config.domain,
    workspaceId: normalizeAddress(config.workspaceId),
    challengeTtlSeconds,
    sessionTtlSeconds,
  };
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function isPersonalSignature(value: string): value is Hex {
  return /^0x(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/.test(value);
}

/**
 * A process-local challenge/session boundary for a single configured Orriv workspace.
 * State is ephemeral: restart, process replacement, or multi-process deployment invalidates sessions.
 * Session tokens must be delivered only through a server-managed HttpOnly, Secure, SameSite cookie.
 */
export function createSessionAuth(configInput: SessionAuthConfig, dependencies: SessionAuthDependencies) {
  const config = validateConfig(configInput);
  const now = dependencies.now ?? Date.now;
  const verify = dependencies.verifyPersonalSignature ?? (async (address, message, signature) =>
    verifyMessage({ address, message, signature }));
  const challenges = new Map<string, StoredChallenge>();
  // Store only token digests; raw bearer values exist only at issuance/caller boundary.
  const sessions = new Map<string, StoredSession>();

  function checkOrigin(origin: string): void {
    const supplied = validateOrigin(origin, config.domain);
    if (supplied !== config.origin) invalid("INVALID_ORIGIN", "request origin is not allowed");
  }

  function pruneExpired(at: number): void {
    for (const [id, challenge] of challenges) if (challenge.expiresAt <= at) challenges.delete(id);
    for (const [digest, session] of sessions) if (session.expiresAt <= at) sessions.delete(digest);
  }

  async function checkMembership(address: Address): Promise<void> {
    let allowed = false;
    try {
      allowed = await dependencies.isWorkspaceMember(address, config.workspaceId);
    } catch {
      invalid("UNAUTHORIZED", "workspace authorization could not be verified");
    }
    if (!allowed) invalid("UNAUTHORIZED", "account is not authorized for this workspace");
  }

  return Object.freeze({
    async createChallenge(input: { address: string; origin: string }): Promise<SessionChallenge> {
      checkOrigin(input.origin);
      const address = normalizeAddress(input.address);
      const issuedAt = now();
      pruneExpired(issuedAt);
      if (challenges.size >= MAX_PENDING_CHALLENGES) {
        invalid("INVALID_REQUEST", "too many outstanding session challenges");
      }
      let accountChallenges = 0;
      for (const challenge of challenges.values()) {
        if (challenge.address === address) accountChallenges++;
      }
      if (accountChallenges >= MAX_PENDING_CHALLENGES_PER_ACCOUNT) {
        invalid("INVALID_REQUEST", "too many outstanding session challenges");
      }
      const expiresAt = issuedAt + config.challengeTtlSeconds * 1000;
      const challengeId = randomBytes(32).toString("base64url");
      const message = [
        "Orriv session identity proof",
        `Domain: ${config.domain}`,
        `Origin: ${config.origin}`,
        `Chain ID: ${DIANA_SESSION_CHAIN_ID}`,
        `Workspace: ${config.workspaceId}`,
        `Account: ${address}`,
        `Nonce: ${challengeId}`,
        `Issued At: ${new Date(issuedAt).toISOString()}`,
        `Expiration Time: ${new Date(expiresAt).toISOString()}`,
        "Purpose: authenticate this account for an Orriv session only; this is not a PQ approval.",
      ].join("\n");
      challenges.set(challengeId, { address, message, expiresAt, state: "pending" });
      return { challengeId, message, expiresAt: new Date(expiresAt).toISOString() };
    },

    async verifyChallenge(input: { challengeId: string; signature: string; origin: string }): Promise<{ token: string; expiresAt: string }> {
      checkOrigin(input.origin);
      const challenge = challenges.get(input.challengeId);
      const at = now();
      if (!challenge || challenge.state !== "pending" || challenge.expiresAt <= at) {
        challenges.delete(input.challengeId);
        invalid("INVALID_CHALLENGE", "challenge is missing, expired, or already used");
      }
      // Claim before any await: concurrent verification attempts cannot both proceed.
      challenge.state = "verifying";
      if (!isPersonalSignature(input.signature)) {
        challenges.delete(input.challengeId);
        invalid("INVALID_SIGNATURE", "personal signature is invalid");
      }

      let valid = false;
      try {
        valid = await verify(challenge.address, challenge.message, input.signature);
      } catch {
        challenges.delete(input.challengeId);
        invalid("INVALID_SIGNATURE", "personal signature is invalid");
      }
      challenges.delete(input.challengeId);
      if (challenge.expiresAt <= now()) invalid("INVALID_CHALLENGE", "challenge is missing, expired, or already used");
      if (!valid) invalid("INVALID_SIGNATURE", "personal signature is invalid");

      await checkMembership(challenge.address);
      const issuedAt = now();
      if (challenge.expiresAt <= issuedAt) invalid("INVALID_CHALLENGE", "challenge is missing, expired, or already used");
      pruneExpired(issuedAt);
      if (sessions.size >= MAX_ACTIVE_SESSIONS) {
        invalid("UNAUTHORIZED", "active session capacity is reached");
      }
      let accountSessions = 0;
      for (const session of sessions.values()) {
        if (session.identity.address === challenge.address) accountSessions++;
      }
      if (accountSessions >= MAX_ACTIVE_SESSIONS_PER_ACCOUNT) {
        invalid("UNAUTHORIZED", "active session capacity is reached");
      }
      const token = randomBytes(32).toString("base64url");
      const expiresAt = issuedAt + config.sessionTtlSeconds * 1000;
      const identity: SessionIdentity = Object.freeze({
        address: challenge.address,
        workspaceId: config.workspaceId,
        chainId: DIANA_SESSION_CHAIN_ID,
      });
      sessions.set(tokenDigest(token), { identity, expiresAt });
      return { token, expiresAt: new Date(expiresAt).toISOString() };
    },

    async authorizeSession(input: { token: string; origin: string }): Promise<SessionIdentity> {
      checkOrigin(input.origin);
      if (!input.token || input.token.length > 256) invalid("SESSION_INVALID", "session is invalid or expired");
      const digest = tokenDigest(input.token);
      const at = now();
      pruneExpired(at);
      const session = sessions.get(digest);
      if (!session || session.expiresAt <= at) invalid("SESSION_INVALID", "session is invalid or expired");
      try {
        await checkMembership(session.identity.address);
      } catch (error) {
        // A revoked or unverifiable membership permanently invalidates this token.
        sessions.delete(digest);
        if (error instanceof SessionAuthError && error.code === "UNAUTHORIZED") {
          invalid("SESSION_INVALID", "session is invalid or expired");
        }
        throw error;
      }
      // Another operation could revoke/expire while membership was being checked.
      if (sessions.get(digest) !== session || session.expiresAt <= now()) {
        sessions.delete(digest);
        invalid("SESSION_INVALID", "session is invalid or expired");
      }
      return session.identity;
    },

    logout(input: { token: string; origin: string }): void {
      checkOrigin(input.origin);
      if (typeof input.token !== "string" || input.token.length > 256) return;
      sessions.delete(tokenDigest(input.token));
    },
  });
}

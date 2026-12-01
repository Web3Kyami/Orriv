import type {
  ServerlessSessionStore,
  SessionCapacityLimits,
  SessionChallengeRecord,
  SessionRecord,
} from "./serverless-session-auth.ts";

/** Minimal adapter seam: inject the Neon driver's transaction wrapper and its parameterized query method. */
export interface NeonSessionQueryResult<Row> {
  rows: Row[];
}

export interface NeonSessionTransaction {
  query<Row = Record<string, unknown>>(sql: string, parameters?: readonly unknown[]): Promise<NeonSessionQueryResult<Row>>;
}

export interface NeonSessionDatabase {
  transaction<T>(work: (transaction: NeonSessionTransaction) => Promise<T>): Promise<T>;
}

export interface NeonRateLimitStore {
  /** Consume one fixed-window request; false means rate denied or bounded storage is full. */
  consumeRateLimit(clientKey: string, operation: string, now: number, windowMs: number, limit: number, maxKeys: number): Promise<boolean>;
}

export interface NeonProposalCursorStore {
  has(cursor: string): Promise<boolean>;
  remember(cursor: string, expiresAtMs: number, maxEntries: number): Promise<void>;
}

type ChallengeRow = { address: string; message: string; expires_at_ms: string | number };
type SessionRow = {
  address: string;
  workspace_id: string;
  chain_id: number;
  expires_at_ms: string | number;
};

const CHALLENGE_CAP_LOCK = 781_240_001;
const SESSION_CAP_LOCK = 781_240_002;
const RATE_LIMIT_LOCK = 781_240_003;
const CURSOR_LOCK = 781_240_004;

function epochMs(value: string | number): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Neon returned an invalid session timestamp");
  return parsed;
}

/**
 * Shared Neon/Postgres store. All cap checks and inserts run in one transaction
 * behind a database-wide advisory lock for that capacity class. Database
 * errors propagate so the auth boundary fails closed; no in-memory fallback is
 * attempted. Store only SHA-256 token digests, never bearer tokens.
 */
export function createNeonSessionStore(database: NeonSessionDatabase): ServerlessSessionStore & NeonRateLimitStore & NeonProposalCursorStore {
  return Object.freeze({
    async putChallenge(id: string, record: SessionChallengeRecord, now: number, limits: SessionCapacityLimits) {
      return database.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [CHALLENGE_CAP_LOCK]);
        await tx.query("DELETE FROM orriv_session_challenges WHERE expires_at_ms <= $1", [now]);
        const counts = await tx.query<{ global_count: string | number; account_count: string | number }>(
          `SELECT count(*) AS global_count,
                  count(*) FILTER (WHERE lower(address) = lower($1)) AS account_count
             FROM orriv_session_challenges`, [record.address]);
        const row = counts.rows[0];
        if (!row || Number(row.global_count) >= limits.global || Number(row.account_count) >= limits.perAccount) return false;
        const inserted = await tx.query<{ id: string }>(
          `INSERT INTO orriv_session_challenges (challenge_id, address, message, expires_at_ms)
           VALUES ($1, $2, $3, $4) ON CONFLICT (challenge_id) DO NOTHING RETURNING challenge_id AS id`,
          [id, record.address, record.message, record.expiresAt]);
        return inserted.rows.length === 1;
      });
    },

    async takeChallenge(id: string, now: number) {
      return database.transaction(async (tx) => {
        const result = await tx.query<ChallengeRow>(
          `DELETE FROM orriv_session_challenges
            WHERE challenge_id = $1 AND expires_at_ms > $2
            RETURNING address, message, expires_at_ms`, [id, now]);
        // Remove an expired row too, while the delete above guarantees only a
        // single caller can receive a still-valid challenge.
        if (result.rows.length === 0) {
          await tx.query("DELETE FROM orriv_session_challenges WHERE challenge_id = $1 AND expires_at_ms <= $2", [id, now]);
          return null;
        }
        const row = result.rows[0]!;
        return { address: row.address as SessionChallengeRecord["address"], message: row.message, expiresAt: epochMs(row.expires_at_ms) };
      });
    },

    async createSession(tokenDigest: string, record: SessionRecord, now: number, limits: SessionCapacityLimits) {
      return database.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [SESSION_CAP_LOCK]);
        await tx.query("DELETE FROM orriv_session_records WHERE expires_at_ms <= $1", [now]);
        const counts = await tx.query<{ global_count: string | number; account_count: string | number }>(
          `SELECT count(*) AS global_count,
                  count(*) FILTER (WHERE lower(address) = lower($1)) AS account_count
             FROM orriv_session_records`, [record.identity.address]);
        const row = counts.rows[0];
        if (!row || Number(row.global_count) >= limits.global || Number(row.account_count) >= limits.perAccount) return false;
        const inserted = await tx.query<{ token_digest: string }>(
          `INSERT INTO orriv_session_records (token_digest, address, workspace_id, chain_id, expires_at_ms)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT (token_digest) DO NOTHING RETURNING token_digest`,
          [tokenDigest, record.identity.address, record.identity.workspaceId, record.identity.chainId, record.expiresAt]);
        return inserted.rows.length === 1;
      });
    },

    async getSession(tokenDigest: string, now: number) {
      return database.transaction(async (tx) => {
        await tx.query("DELETE FROM orriv_session_records WHERE token_digest = $1 AND expires_at_ms <= $2", [tokenDigest, now]);
        const result = await tx.query<SessionRow>(
          `SELECT address, workspace_id, chain_id, expires_at_ms
             FROM orriv_session_records WHERE token_digest = $1 AND expires_at_ms > $2`, [tokenDigest, now]);
        const row = result.rows[0];
        if (!row) return null;
        if (row.chain_id !== 9800) throw new Error("Neon returned a session for an unexpected chain");
        return {
          identity: { address: row.address as SessionRecord["identity"]["address"], workspaceId: row.workspace_id as SessionRecord["identity"]["workspaceId"], chainId: 9800 as const },
          expiresAt: epochMs(row.expires_at_ms),
        };
      });
    },

    async deleteSession(tokenDigest: string) {
      await database.transaction(async (tx) => {
        await tx.query("DELETE FROM orriv_session_records WHERE token_digest = $1", [tokenDigest]);
      });
    },

    async consumeRateLimit(clientKey: string, operation: string, now: number, windowMs: number, limit: number, maxKeys: number) {
      if (!clientKey || clientKey.length > 128 || /[\r\n]/.test(clientKey)
        || !operation || operation.length > 64 || !/^[a-z0-9._:-]+$/.test(operation)
        || !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(windowMs) || windowMs < 1
        || !Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(maxKeys) || maxKeys < 1) {
        throw new TypeError("invalid Neon rate-limit input");
      }
      if (!Number.isSafeInteger(now + windowMs)) throw new TypeError("invalid Neon rate-limit input");
      return database.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [RATE_LIMIT_LOCK]);
        await tx.query("DELETE FROM orriv_rate_limits WHERE expires_at_ms <= $1", [now]);
        const existing = await tx.query<{ request_count: number }>(
          `SELECT request_count FROM orriv_rate_limits
            WHERE client_key = $1 AND operation = $2 FOR UPDATE`, [clientKey, operation]);
        const bucket = existing.rows[0];
        if (bucket) {
          if (bucket.request_count >= limit) return false;
          await tx.query(
            `UPDATE orriv_rate_limits SET request_count = request_count + 1
              WHERE client_key = $1 AND operation = $2`, [clientKey, operation]);
          return true;
        }
        const size = await tx.query<{ key_count: string | number }>("SELECT count(*) AS key_count FROM orriv_rate_limits");
        if (!size.rows[0] || Number(size.rows[0].key_count) >= maxKeys) return false;
        await tx.query(
          `INSERT INTO orriv_rate_limits (client_key, operation, request_count, expires_at_ms)
           VALUES ($1, $2, 1, $3)`, [clientKey, operation, now + windowMs]);
        return true;
      });
    },

    async has(cursor: string) {
      if (typeof cursor !== "string" || cursor.length < 1 || cursor.length > 1024) throw new TypeError("invalid proposal cursor");
      return database.transaction(async (tx) => {
        const now = Date.now();
        await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [CURSOR_LOCK]);
        await tx.query("DELETE FROM orriv_proposal_cursors WHERE expires_at_ms <= $1", [now]);
        const result = await tx.query<{ cursor: string }>(
          "SELECT cursor FROM orriv_proposal_cursors WHERE cursor = $1 AND expires_at_ms > $2", [cursor, now]);
        return result.rows.length === 1;
      });
    },

    async remember(cursor: string, expiresAtMs: number, maxEntries: number) {
      if (typeof cursor !== "string" || cursor.length < 1 || cursor.length > 1024
        || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0
        || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 10_000) {
        throw new TypeError("invalid proposal cursor storage input");
      }
      await database.transaction(async (tx) => {
        const now = Date.now();
        await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [CURSOR_LOCK]);
        await tx.query("DELETE FROM orriv_proposal_cursors WHERE expires_at_ms <= $1", [now]);
        await tx.query("DELETE FROM orriv_proposal_cursors WHERE cursor = $1", [cursor]);
        // Match the existing process-local store: preserve newest issued
        // cursors and evict oldest entries until the cap has room.
        await tx.query(
          `DELETE FROM orriv_proposal_cursors WHERE cursor IN (
             SELECT cursor FROM orriv_proposal_cursors ORDER BY created_at_ms ASC, cursor ASC
             LIMIT GREATEST((SELECT count(*) FROM orriv_proposal_cursors) - $1 + 1, 0)
           )`, [maxEntries]);
        await tx.query("INSERT INTO orriv_proposal_cursors (cursor, expires_at_ms, created_at_ms) VALUES ($1, $2, $3)",
          [cursor, expiresAtMs, now]);
      });
    },
  });
}

-- Shared serverless session and rate-limit state for Orriv.
-- Apply only through the project's reviewed migration process. The application
-- must connect with a server-side database role; never expose these tables via
-- an unauthenticated client/API. No RLS policy is created because the adapter
-- uses a trusted server-side SQL connection and direct table access.

CREATE TABLE IF NOT EXISTS orriv_session_challenges (
  challenge_id text PRIMARY KEY CHECK (length(challenge_id) = 43),
  address text NOT NULL CHECK (address ~ '^0x[0-9A-Fa-f]{40}$'),
  message text NOT NULL CHECK (length(message) <= 2048),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms >= 0)
);
CREATE INDEX IF NOT EXISTS orriv_session_challenges_expiry_idx
  ON orriv_session_challenges (expires_at_ms);
CREATE INDEX IF NOT EXISTS orriv_session_challenges_account_expiry_idx
  ON orriv_session_challenges (lower(address), expires_at_ms);

CREATE TABLE IF NOT EXISTS orriv_session_records (
  token_digest text PRIMARY KEY CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  address text NOT NULL CHECK (address ~ '^0x[0-9A-Fa-f]{40}$'),
  workspace_id text NOT NULL CHECK (workspace_id ~ '^0x[0-9A-Fa-f]{40}$'),
  chain_id integer NOT NULL CHECK (chain_id = 9800),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms >= 0)
);
CREATE INDEX IF NOT EXISTS orriv_session_records_expiry_idx
  ON orriv_session_records (expires_at_ms);
CREATE INDEX IF NOT EXISTS orriv_session_records_account_expiry_idx
  ON orriv_session_records (lower(address), expires_at_ms);

-- The caller supplies only an IP obtained from a trusted platform-provided
-- header (for Vercel, the platform's verified client-IP header), never an
-- arbitrary forwarded header. Keep the composite key bounded in application
-- code; table growth is additionally capped by consumeRateLimit(maxKeys).
CREATE TABLE IF NOT EXISTS orriv_rate_limits (
  client_key text NOT NULL CHECK (length(client_key) BETWEEN 1 AND 128),
  operation text NOT NULL CHECK (operation ~ '^[a-z0-9._:-]{1,64}$'),
  request_count integer NOT NULL CHECK (request_count > 0),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms >= 0),
  PRIMARY KEY (client_key, operation)
);
CREATE INDEX IF NOT EXISTS orriv_rate_limits_expiry_idx
  ON orriv_rate_limits (expires_at_ms);

-- Proposal history cursors are HMAC-authenticated and contain no secret. Keep
-- the exact issued cursor so one shared serverless store can validate later
-- pages. remember() expires stale entries and evicts oldest live entries to
-- match the existing ProcessProposalCursorStore contract.
CREATE TABLE IF NOT EXISTS orriv_proposal_cursors (
  cursor text PRIMARY KEY CHECK (length(cursor) BETWEEN 1 AND 1024),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms >= 0),
  created_at_ms bigint NOT NULL CHECK (created_at_ms >= 0)
);
CREATE INDEX IF NOT EXISTS orriv_proposal_cursors_expiry_idx
  ON orriv_proposal_cursors (expires_at_ms);
CREATE INDEX IF NOT EXISTS orriv_proposal_cursors_oldest_idx
  ON orriv_proposal_cursors (created_at_ms, cursor);

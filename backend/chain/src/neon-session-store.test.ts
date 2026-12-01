import assert from "node:assert/strict";
import test from "node:test";
import { createNeonSessionStore, type NeonSessionDatabase, type NeonSessionTransaction } from "./neon-session-store.ts";

const addressA = "0x1111111111111111111111111111111111111111" as const;
const addressB = "0x2222222222222222222222222222222222222222" as const;
const workspace = "0x3333333333333333333333333333333333333333" as const;

/** Transactional SQL test double. It serializes transactions like the adapter's advisory locks. */
class MemoryNeon implements NeonSessionDatabase {
  challenges = new Map<string, { address: string; message: string; expires: number }>();
  sessions = new Map<string, { address: string; workspace: string; chain: number; expires: number }>();
  buckets = new Map<string, { count: number; expires: number }>();
  cursors = new Map<string, { expires: number; created: number }>();
  fail = false;
  private tail: Promise<void> = Promise.resolve();

  async transaction<T>(work: (tx: NeonSessionTransaction) => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.tail;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await work({ query: this.query.bind(this) }); }
    finally { release(); }
  }

  private async query<Row>(source: string, values: readonly unknown[] = []) {
    if (this.fail) throw new Error("database unavailable");
    const sql = source.replace(/\s+/g, " ").trim().toLowerCase();
    let rows: unknown[] = [];
    if (sql.startsWith("select pg_advisory_xact_lock")) {
      rows = [{}];
    } else if (sql === "delete from orriv_session_challenges where expires_at_ms <= $1") {
      for (const [id, row] of this.challenges) if (row.expires <= Number(values[0])) this.challenges.delete(id);
    } else if (sql.includes("count(*) filter (where lower(address) = lower($1))") && sql.includes("from orriv_session_challenges")) {
      const matches = [...this.challenges.values()];
      rows = [{ global_count: matches.length, account_count: matches.filter((row) => row.address.toLowerCase() === String(values[0]).toLowerCase()).length }];
    } else if (sql.startsWith("insert into orriv_session_challenges")) {
      const [id, address, message, expires] = values as [string, string, string, number];
      if (!this.challenges.has(id)) { this.challenges.set(id, { address, message, expires }); rows = [{ id }]; }
    } else if (sql.startsWith("delete from orriv_session_challenges where challenge_id = $1 and expires_at_ms > $2")) {
      const id = String(values[0]); const row = this.challenges.get(id);
      if (row && row.expires > Number(values[1])) { this.challenges.delete(id); rows = [{ address: row.address, message: row.message, expires_at_ms: row.expires }]; }
    } else if (sql.startsWith("delete from orriv_session_challenges where challenge_id = $1 and expires_at_ms <= $2")) {
      const id = String(values[0]); const row = this.challenges.get(id);
      if (row && row.expires <= Number(values[1])) this.challenges.delete(id);
    } else if (sql === "delete from orriv_session_records where expires_at_ms <= $1") {
      for (const [digest, row] of this.sessions) if (row.expires <= Number(values[0])) this.sessions.delete(digest);
    } else if (sql.includes("count(*) filter (where lower(address) = lower($1))") && sql.includes("from orriv_session_records")) {
      const matches = [...this.sessions.values()];
      rows = [{ global_count: matches.length, account_count: matches.filter((row) => row.address.toLowerCase() === String(values[0]).toLowerCase()).length }];
    } else if (sql.startsWith("insert into orriv_session_records")) {
      const [digest, address, ws, chain, expires] = values as [string, string, string, number, number];
      if (!this.sessions.has(digest)) { this.sessions.set(digest, { address, workspace: ws, chain, expires }); rows = [{ token_digest: digest }]; }
    } else if (sql.startsWith("delete from orriv_session_records where token_digest = $1 and expires_at_ms <= $2")) {
      const digest = String(values[0]); const row = this.sessions.get(digest);
      if (row && row.expires <= Number(values[1])) this.sessions.delete(digest);
    } else if (sql.startsWith("select address, workspace_id, chain_id, expires_at_ms from orriv_session_records")) {
      const row = this.sessions.get(String(values[0]));
      if (row && row.expires > Number(values[1])) rows = [{ address: row.address, workspace_id: row.workspace, chain_id: row.chain, expires_at_ms: row.expires }];
    } else if (sql.startsWith("delete from orriv_session_records where token_digest = $1")) {
      this.sessions.delete(String(values[0]));
    } else if (sql === "delete from orriv_rate_limits where expires_at_ms <= $1") {
      for (const [key, row] of this.buckets) if (row.expires <= Number(values[0])) this.buckets.delete(key);
    } else if (sql.startsWith("select request_count from orriv_rate_limits")) {
      const row = this.buckets.get(`${values[0]}|${values[1]}`); if (row) rows = [{ request_count: row.count }];
    } else if (sql.startsWith("update orriv_rate_limits")) {
      const row = this.buckets.get(`${values[0]}|${values[1]}`); if (row) row.count++;
    } else if (sql === "select count(*) as key_count from orriv_rate_limits") {
      rows = [{ key_count: this.buckets.size }];
    } else if (sql.startsWith("insert into orriv_rate_limits")) {
      const [client, operation, expires] = values as [string, string, number];
      this.buckets.set(`${client}|${operation}`, { count: 1, expires });
    } else if (sql === "delete from orriv_proposal_cursors where expires_at_ms <= $1") {
      for (const [cursor, row] of this.cursors) if (row.expires <= Number(values[0])) this.cursors.delete(cursor);
    } else if (sql.startsWith("select cursor from orriv_proposal_cursors")) {
      const row = this.cursors.get(String(values[0])); if (row && row.expires > Number(values[1])) rows = [{ cursor: String(values[0]) }];
    } else if (sql === "delete from orriv_proposal_cursors where cursor = $1") {
      this.cursors.delete(String(values[0]));
    } else if (sql.startsWith("delete from orriv_proposal_cursors where cursor in")) {
      const limit = Math.max(this.cursors.size - Number(values[0]) + 1, 0);
      const oldest = [...this.cursors.entries()].sort((a, b) => a[1].created - b[1].created || a[0].localeCompare(b[0])).slice(0, limit);
      for (const [cursor] of oldest) this.cursors.delete(cursor);
    } else if (sql.startsWith("insert into orriv_proposal_cursors")) {
      const [cursor, expires, created] = values as [string, number, number];
      this.cursors.set(cursor, { expires, created });
    } else {
      throw new Error(`unhandled SQL in test double: ${sql}`);
    }
    return { rows: rows as Row[] };
  }
}

test("challenge insertion enforces per-account and global limits under concurrent calls", async () => {
  const db = new MemoryNeon(); const store = createNeonSessionStore(db);
  const rec = (address: import("./serverless-session-auth.ts").SessionChallengeRecord["address"]) => ({ address, message: "proof", expiresAt: 10_000 });
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => store.putChallenge(`id-${i}`, rec(addressA), 0, { global: 20, perAccount: 3 })));
  assert.equal(results.filter(Boolean).length, 3);
  const other = await Promise.all(Array.from({ length: 4 }, (_, i) => store.putChallenge(`b-${i}`, rec(addressB), 0, { global: 4, perAccount: 8 })));
  assert.equal(other.filter(Boolean).length, 1);
});

test("challenge is consumed once and expiry cleanup is enforced", async () => {
  const db = new MemoryNeon(); const store = createNeonSessionStore(db);
  await store.putChallenge("once", { address: addressA, message: "m", expiresAt: 20 }, 0, { global: 2, perAccount: 2 });
  const consumed = await Promise.all([store.takeChallenge("once", 19), store.takeChallenge("once", 19)]);
  assert.equal(consumed.filter(Boolean).length, 1);
  await store.putChallenge("expired", { address: addressA, message: "m", expiresAt: 20 }, 0, { global: 2, perAccount: 2 });
  assert.equal(await store.takeChallenge("expired", 20), null);
  assert.equal(db.challenges.has("expired"), false);
});

test("session caps are atomic and session read, expiry, and revocation work", async () => {
  const db = new MemoryNeon(); const store = createNeonSessionStore(db);
  const record = { identity: { address: addressA, workspaceId: workspace, chainId: 9800 as const }, expiresAt: 30 };
  const inserted = await Promise.all(Array.from({ length: 7 }, (_, i) => store.createSession(`digest-${i}`, record, 1, { global: 10, perAccount: 2 })));
  assert.equal(inserted.filter(Boolean).length, 2);
  assert.deepEqual(await store.getSession("digest-0", 29), record);
  await store.deleteSession("digest-0"); assert.equal(await store.getSession("digest-0", 2), null);
  assert.equal(await store.getSession("digest-1", 30), null);
  assert.equal(db.sessions.has("digest-1"), false);
});

test("rate limiter is atomic, operation-scoped, bounded, and does not evict live keys", async () => {
  const store = createNeonSessionStore(new MemoryNeon());
  const attempts = await Promise.all(Array.from({ length: 12 }, () => store.consumeRateLimit("203.0.113.1", "challenge", 1_000, 1_000, 4, 2)));
  assert.equal(attempts.filter(Boolean).length, 4);
  assert.equal(await store.consumeRateLimit("203.0.113.1", "verify", 1_000, 1_000, 1, 2), true);
  assert.equal(await store.consumeRateLimit("203.0.113.2", "challenge", 1_000, 1_000, 4, 2), false);
  assert.equal(await store.consumeRateLimit("203.0.113.2", "challenge", 2_000, 1_000, 4, 2), true);
  await assert.rejects(store.consumeRateLimit("untrusted\nvalue", "challenge", 1, 1, 1, 1), TypeError);
});

test("database failures propagate instead of allowing an auth or limiter operation", async () => {
  const db = new MemoryNeon(); const store = createNeonSessionStore(db); db.fail = true;
  await assert.rejects(store.takeChallenge("id", 0), /database unavailable/);
  await assert.rejects(store.getSession("digest", 0), /database unavailable/);
  await assert.rejects(store.consumeRateLimit("203.0.113.1", "challenge", 0, 1000, 1, 2), /database unavailable/);
});

test("proposal cursors are shared, expire, and evict oldest entries at the configured cap", async () => {
  const db = new MemoryNeon(); const store = createNeonSessionStore(db); const now = Date.now();
  await store.remember("cursor-a", now + 60_000, 2);
  await store.remember("cursor-b", now + 60_000, 2);
  assert.equal(await store.has("cursor-a"), true);
  await store.remember("cursor-c", now + 60_000, 2);
  assert.equal(await store.has("cursor-a"), false);
  assert.equal(await store.has("cursor-b"), true);
  assert.equal(await store.has("cursor-c"), true);
  await store.remember("expired", now - 1, 2);
  assert.equal(await store.has("expired"), false);
});

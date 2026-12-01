import assert from "node:assert/strict";
import test from "node:test";
import {
  createServerlessSessionAuth,
  SessionAuthError,
  type SessionAuthConfig,
  type SessionAuthDependencies,
  type ServerlessSessionStore,
} from "./serverless-session-auth.ts";

const origin = "https://orriv.example";
const workspaceId = "0x00000000000000000000000000000000000000A1";
const address = "0x00000000000000000000000000000000000000b2";
const signature = `0x${"11".repeat(65)}`;

/** Fake with the same atomicity obligations a Redis adapter must provide. */
class AtomicMemoryStore implements ServerlessSessionStore {
  private challenges = new Map<string, { address: `0x${string}`; message: string; expiresAt: number }>();
  private sessions = new Map<string, { identity: { address: `0x${string}`; workspaceId: `0x${string}`; chainId: 9800 }; expiresAt: number }>();
  private tail: Promise<void> = Promise.resolve();

  private async atomic<T>(operation: () => T): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return operation(); } finally { release(); }
  }

  putChallenge(id: string, value: { address: `0x${string}`; message: string; expiresAt: number }, now: number,
    limits: { global: number; perAccount: number }): Promise<boolean> {
    return this.atomic(() => {
      for (const [key, challenge] of this.challenges) if (challenge.expiresAt <= now) this.challenges.delete(key);
      if (this.challenges.has(id) || this.challenges.size >= limits.global) return false;
      let count = 0;
      for (const challenge of this.challenges.values()) if (challenge.address === value.address) count++;
      if (count >= limits.perAccount) return false;
      this.challenges.set(id, value);
      return true;
    });
  }

  takeChallenge(id: string, now: number) {
    return this.atomic(() => {
      const challenge = this.challenges.get(id);
      this.challenges.delete(id);
      return !challenge || challenge.expiresAt <= now ? null : challenge;
    });
  }

  createSession(digest: string, value: { identity: { address: `0x${string}`; workspaceId: `0x${string}`; chainId: 9800 }; expiresAt: number }, now: number,
    limits: { global: number; perAccount: number }): Promise<boolean> {
    return this.atomic(() => {
      for (const [key, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(key);
      if (this.sessions.has(digest) || this.sessions.size >= limits.global) return false;
      let count = 0;
      for (const session of this.sessions.values()) if (session.identity.address === value.identity.address) count++;
      if (count >= limits.perAccount) return false;
      this.sessions.set(digest, value);
      return true;
    });
  }

  getSession(digest: string, now: number) {
    return this.atomic(() => {
      const session = this.sessions.get(digest);
      if (!session || session.expiresAt <= now) {
        this.sessions.delete(digest);
        return null;
      }
      return session;
    });
  }

  deleteSession(digest: string): Promise<void> {
    return this.atomic(() => { this.sessions.delete(digest); });
  }

  async counts() {
    return { challenges: this.challenges.size, sessions: this.sessions.size };
  }
}

function create(store = new AtomicMemoryStore(), overrides: Partial<SessionAuthConfig> = {}, dependencyOverrides: Partial<SessionAuthDependencies> = {}) {
  let clock = 1_800_000_000_000;
  const memberCalls: string[] = [];
  const auth = createServerlessSessionAuth({ origin, domain: "orriv.example", workspaceId, ...overrides }, {
    store,
    verifyPersonalSignature: async () => true,
    isWorkspaceMember: async (actor) => { memberCalls.push(actor); return true; },
    now: () => clock,
    ...dependencyOverrides,
  });
  return { auth, store, memberCalls, setNow: (value: number) => { clock = value; } };
}

async function issue(auth: ReturnType<typeof create>["auth"], account = address) {
  const challenge = await auth.createChallenge({ address: account, origin });
  const session = await auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin });
  return { challenge, session };
}

test("serverless session keeps exact-origin challenge proof and fresh membership semantics", async () => {
  const { auth, memberCalls } = create();
  const challenge = await auth.createChallenge({ address, origin });
  assert.match(challenge.message, /Chain ID: 9800/);
  assert.match(challenge.message, new RegExp(`Workspace: ${workspaceId}`));
  await assert.rejects(auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin: "https://orriv.example.evil" }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "INVALID_ORIGIN");
  const session = await auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin });
  assert.equal((await auth.authorizeSession({ token: session.token, origin })).address, address);
  assert.deepEqual(memberCalls, [address, address]);
});

test("challenge take is atomic across concurrent verification attempts and consumes invalid proof", async () => {
  const { auth } = create(undefined, {}, { verifyPersonalSignature: async () => false });
  const challenge = await auth.createChallenge({ address, origin });
  const attempts = await Promise.allSettled([
    auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin }),
    auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin }),
  ]);
  assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 0);
  assert.equal(attempts.filter((attempt) => attempt.status === "rejected").length, 2);
  await assert.rejects(auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "INVALID_CHALLENGE");
});

test("malformed challenge IDs are rejected before reaching shared storage", async () => {
  class TrackingStore extends AtomicMemoryStore {
    takeCalls = 0;
    override takeChallenge(id: string, now: number) {
      this.takeCalls++;
      return super.takeChallenge(id, now);
    }
  }
  const store = new TrackingStore();
  const { auth } = create(store);
  await assert.rejects(auth.verifyChallenge({ challengeId: "../unexpected", signature, origin }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "INVALID_CHALLENGE");
  assert.equal(store.takeCalls, 0);
});

test("atomic storage enforces per-account challenge and session caps", async () => {
  const { auth } = create();
  for (let index = 0; index < 8; index++) await auth.createChallenge({ address, origin });
  await assert.rejects(auth.createChallenge({ address, origin }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "INVALID_REQUEST");

  const second = create();
  for (let index = 0; index < 8; index++) await issue(second.auth);
  const ninthChallenge = await second.auth.createChallenge({ address, origin });
  await assert.rejects(second.auth.verifyChallenge({ challengeId: ninthChallenge.challengeId, signature, origin }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "UNAUTHORIZED");
});

test("concurrent verifications across distinct challenges persist within atomic session caps", async () => {
  const { auth, store } = create();
  const challenges = await Promise.all(Array.from({ length: 8 }, () => auth.createChallenge({ address, origin })));
  const outcomes = await Promise.allSettled(challenges.map(({ challengeId }) => auth.verifyChallenge({ challengeId, signature, origin })));
  assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 8);
  assert.equal((await store.counts()).sessions, 8);
});

test("atomic storage rejects sessions after the global cap across accounts", async () => {
  const { auth, store } = create();
  for (let accountIndex = 0; accountIndex < 128; accountIndex++) {
    const account = `0x${(accountIndex + 1).toString(16).padStart(40, "0")}`;
    for (let sessionIndex = 0; sessionIndex < 8; sessionIndex++) await issue(auth, account);
  }
  assert.equal((await store.counts()).sessions, 1024);
  const overCap = await auth.createChallenge({ address: `0x${(129).toString(16).padStart(40, "0")}`, origin });
  await assert.rejects(auth.verifyChallenge({ challengeId: overCap.challengeId, signature, origin }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "UNAUTHORIZED");
  assert.equal((await store.counts()).sessions, 1024);
});

test("expired challenge/session are rejected and logout or lost membership revokes session", async () => {
  let member = true;
  const { auth, setNow } = create(new AtomicMemoryStore(), { challengeTtlSeconds: 15, sessionTtlSeconds: 20 }, {
    isWorkspaceMember: async () => member,
  });
  const challenge = await auth.createChallenge({ address, origin });
  setNow(Date.parse(challenge.expiresAt));
  await assert.rejects(auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "INVALID_CHALLENGE");
  setNow(1_800_000_000_000);
  const { session: expiring } = await issue(auth);
  setNow(Date.parse(expiring.expiresAt));
  await assert.rejects(auth.authorizeSession({ token: expiring.token, origin }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "SESSION_INVALID");
  setNow(1_800_000_000_000);
  const { session } = await issue(auth);
  member = false;
  await assert.rejects(auth.authorizeSession({ token: session.token, origin }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "SESSION_INVALID");
  member = true;
  await assert.rejects(auth.authorizeSession({ token: session.token, origin }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "SESSION_INVALID");
  const { session: logoutSession } = await issue(auth);
  await auth.logout({ token: logoutSession.token, origin });
  await assert.rejects(auth.authorizeSession({ token: logoutSession.token, origin }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "SESSION_INVALID");
});

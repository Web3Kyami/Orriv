import assert from "node:assert/strict";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import {
  createSessionAuth,
  SessionAuthError,
  type SessionAuthConfig,
  type SessionAuthDependencies,
} from "./session-auth.ts";

const origin = "https://orriv.example";
const workspaceId = "0x00000000000000000000000000000000000000A1";
const zeroAddress = "0x0000000000000000000000000000000000000000";
const signature = `0x${"11".repeat(65)}`;
const address = "0x00000000000000000000000000000000000000b2";

function create(
  overrides: Partial<SessionAuthConfig> = {},
  dependencyOverrides: Partial<SessionAuthDependencies> = {},
) {
  let clock = 1_800_000_000_000;
  const membershipCalls: Array<[string, string]> = [];
  const config: SessionAuthConfig = { origin, domain: "orriv.example", workspaceId, ...overrides };
  const auth = createSessionAuth(config, {
    verifyPersonalSignature: async () => true,
    isWorkspaceMember: async (actor, workspace) => {
      membershipCalls.push([actor, workspace]);
      return true;
    },
    now: () => clock,
    ...dependencyOverrides,
  });
  return { auth, membershipCalls, setNow: (value: number) => { clock = value; } };
}

async function issue(auth: ReturnType<typeof create>["auth"], account = address) {
  const challenge = await auth.createChallenge({ address: account, origin });
  const session = await auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin });
  return { challenge, session };
}

test("challenge binds exact HTTPS origin, domain, Diana chain, and server-owned workspace", async () => {
  const { auth } = create();
  const challenge = await auth.createChallenge({ address, origin });
  assert.match(challenge.message, /Domain: orriv\.example/);
  assert.match(challenge.message, /Origin: https:\/\/orriv\.example/);
  assert.match(challenge.message, /Chain ID: 9800/);
  assert.match(challenge.message, new RegExp(`Workspace: ${workspaceId}`));
  assert.match(challenge.message, new RegExp(`Account: ${address}`));
  assert.match(challenge.message, /not a PQ approval/);
  assert.equal(challenge.challengeId.length, 43);

  await assert.rejects(auth.createChallenge({ address, origin: "http://orriv.example" }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "INVALID_ORIGIN");
  await assert.rejects(auth.createChallenge({ address, origin: "https://orriv.example.evil" }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "INVALID_ORIGIN");
  await assert.rejects(auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin: "https://other.example" }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "INVALID_ORIGIN");
});

test("valid identity proof creates an opaque session scoped to the configured workspace and fresh membership checks run on every authorization", async () => {
  const { auth, membershipCalls } = create();
  const { session } = await issue(auth);
  assert.match(session.token, /^[A-Za-z0-9_-]{43}$/);
  const identity = await auth.authorizeSession({ token: session.token, origin });
  assert.deepEqual(identity, { address, workspaceId, chainId: 9800 });
  assert.deepEqual(membershipCalls, [[address, workspaceId], [address, workspaceId]]);

  await assert.rejects(auth.authorizeSession({ token: "forged", origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "SESSION_INVALID");
});

test("invalid signatures consume their challenge and cannot be replayed", async () => {
  const { auth } = create({}, { verifyPersonalSignature: async () => false });
  const challenge = await auth.createChallenge({ address, origin });
  await assert.rejects(auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "INVALID_SIGNATURE");
  await assert.rejects(auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "INVALID_CHALLENGE");
  await assert.rejects(auth.verifyChallenge({ challengeId: "missing", signature, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "INVALID_CHALLENGE");
});

test("challenge verification is claimed before awaiting signature recovery, preventing concurrent replay", async () => {
  let release!: (valid: boolean) => void;
  const pending = new Promise<boolean>((resolve) => { release = resolve; });
  const { auth } = create({}, { verifyPersonalSignature: async () => pending });
  const challenge = await auth.createChallenge({ address, origin });
  const first = auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin });
  await assert.rejects(auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "INVALID_CHALLENGE");
  release(true);
  const session = await first;
  assert.ok(session.token);
});

test("challenge expiration still applies when signature verification is slow", async () => {
  let release!: (valid: boolean) => void;
  const pending = new Promise<boolean>((resolve) => { release = resolve; });
  const { auth, setNow } = create({ challengeTtlSeconds: 15 }, { verifyPersonalSignature: async () => pending });
  const challenge = await auth.createChallenge({ address, origin });
  const checking = auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin });
  setNow(Date.parse(challenge.expiresAt));
  release(true);
  await assert.rejects(checking, (error: unknown) =>
    error instanceof SessionAuthError && error.code === "INVALID_CHALLENGE");
});

test("expired challenges and sessions are rejected", async () => {
  const { auth, setNow } = create({ challengeTtlSeconds: 15, sessionTtlSeconds: 20 });
  const challenge = await auth.createChallenge({ address, origin });
  setNow(Date.parse(challenge.expiresAt));
  await assert.rejects(auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "INVALID_CHALLENGE");

  setNow(1_800_000_000_000);
  const { session } = await issue(auth);
  setNow(Date.parse(session.expiresAt));
  await assert.rejects(auth.authorizeSession({ token: session.token, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "SESSION_INVALID");
});

test("membership is rechecked on each use, and logout revokes the opaque token", async () => {
  let member = true;
  const { auth } = create({}, { isWorkspaceMember: async () => member });
  const { session } = await issue(auth);
  assert.equal((await auth.authorizeSession({ token: session.token, origin })).address, address);
  member = false;
  await assert.rejects(auth.authorizeSession({ token: session.token, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "SESSION_INVALID");
  member = true;
  await assert.rejects(auth.authorizeSession({ token: session.token, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "SESSION_INVALID");
  assert.throws(() => auth.logout({ token: session.token, origin: "https://other.example" }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "INVALID_ORIGIN");
  auth.logout({ token: session.token, origin });
  await assert.rejects(auth.authorizeSession({ token: session.token, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "SESSION_INVALID");
});

test("membership gateway failures fail closed and do not issue a session", async () => {
  const { auth } = create({}, { isWorkspaceMember: async () => { throw new Error("private provider detail"); } });
  const challenge = await auth.createChallenge({ address, origin });
  await assert.rejects(auth.verifyChallenge({ challengeId: challenge.challengeId, signature, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "UNAUTHORIZED" && !error.message.includes("private provider detail"));
});

test("default viem verifier accepts a real personal_sign signature and rejects altered proof", async () => {
  const account = privateKeyToAccount(`0x${"12".repeat(32)}`);
  const { auth } = create({}, { verifyPersonalSignature: undefined });
  const challenge = await auth.createChallenge({ address: account.address, origin });
  const signed = await account.signMessage({ message: challenge.message });
  const session = await auth.verifyChallenge({ challengeId: challenge.challengeId, signature: signed, origin });
  assert.equal((await auth.authorizeSession({ token: session.token, origin })).address, account.address);

  const altered = await auth.createChallenge({ address: account.address, origin });
  const wrongSignature = await account.signMessage({ message: altered.message + " altered" });
  await assert.rejects(auth.verifyChallenge({ challengeId: altered.challengeId, signature: wrongSignature, origin }),
    (error: unknown) => error instanceof SessionAuthError && error.code === "INVALID_SIGNATURE");
});

test("invalid HTTPS/domain configuration and unbounded lifetimes are rejected", () => {
  for (const config of [
    { origin: "http://orriv.example", domain: "orriv.example" },
    { origin, domain: "other.example" },
    { origin: `${origin}/path`, domain: "orriv.example" },
    { origin, domain: "orriv.example", challengeTtlSeconds: 301 },
    { origin, domain: "orriv.example", sessionTtlSeconds: 1801 },
  ]) {
    assert.throws(() => createSessionAuth({ workspaceId, ...config }, { isWorkspaceMember: async () => true }));
  }
  assert.throws(() => createSessionAuth({ origin, domain: "orriv.example", workspaceId: zeroAddress }, {
    isWorkspaceMember: async () => true,
  }), (error: unknown) => error instanceof SessionAuthError && error.code === "INVALID_REQUEST");
});

test("zero account identities are rejected before challenge creation", async () => {
  const { auth } = create();
  await assert.rejects(auth.createChallenge({ address: zeroAddress, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "INVALID_REQUEST");
});

test("pending challenges and active sessions are capped per account", async () => {
  const { auth } = create();
  for (let index = 0; index < 8; index++) await auth.createChallenge({ address, origin });
  await assert.rejects(auth.createChallenge({ address, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "INVALID_REQUEST");

  const { auth: sessionAuth } = create();
  for (let index = 0; index < 8; index++) await issue(sessionAuth);
  const ninth = await sessionAuth.createChallenge({ address, origin });
  await assert.rejects(sessionAuth.verifyChallenge({ challengeId: ninth.challengeId, signature, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "UNAUTHORIZED");
});

test("expired sessions are pruned before per-account capacity checks", async () => {
  const { auth, setNow } = create({ sessionTtlSeconds: 20 });
  for (let index = 0; index < 8; index++) await issue(auth);
  const full = await auth.createChallenge({ address, origin });
  await assert.rejects(auth.verifyChallenge({ challengeId: full.challengeId, signature, origin }), (error: unknown) =>
    error instanceof SessionAuthError && error.code === "UNAUTHORIZED");

  setNow(1_800_000_021_000);
  const afterExpiry = await issue(auth);
  assert.ok(afterExpiry.session.token);
});

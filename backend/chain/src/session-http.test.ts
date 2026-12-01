import assert from "node:assert/strict";
import test from "node:test";
import { createSessionAuth, SessionAuthError } from "./session-auth.ts";
import { ChainReadError } from "./index.ts";
import { createSessionHttpHandler, type SessionHttpRateOperation } from "./session-http.ts";

const origin = "https://orriv.example";
const address = "0x00000000000000000000000000000000000000b2";
const workspaceId = "0x00000000000000000000000000000000000000A1";
const signature = `0x${"11".repeat(65)}`;

function setup(overrides: {
  allowed?: boolean;
  rateAllowed?: boolean;
  key?: string;
  rateFailure?: boolean;
  verify?: boolean;
} = {}) {
  const rates: Array<{ key: string; operation: SessionHttpRateOperation }> = [];
  const auth = createSessionAuth({ origin, domain: "orriv.example", workspaceId }, {
    verifyPersonalSignature: async () => overrides.verify ?? true,
    isWorkspaceMember: async () => overrides.allowed ?? true,
  });
  const handler = createSessionHttpHandler({ origin }, {
    auth,
    getTrustedRateLimitKey: async () => overrides.key ?? "trusted-edge-client-42",
    consumeRateLimit: async (key, operation) => {
      rates.push({ key, operation });
      if (overrides.rateFailure) throw new Error("private limiter error");
      return overrides.rateAllowed ?? true;
    },
    readWorkspace: async (identity) => ({ identity, observedAt: 123n }),
    readProposal: async (identity, proposalId) => ({ proposal: { proposer: identity.address, proposalId } }),
    readHistory: async (identity, cursor) => {
      if (cursor === "invalid") throw new ChainReadError("INVALID_INPUT", "private cursor detail");
      return { identity, cursor: cursor ?? null, complete: false };
    },
    readApprovalContext: async (identity, proposalId) => ({ signer: identity.address, proposalId }),
    readApprovalReceipt: async (identity, input) => ({ signer: identity.address, status: "unknown", transactionHash: input.transactionHash }),
    prepareProposal: async (identity, action, expiry) => ({ actor: identity.address, action, expiry }),
    prepareExecution: async (identity, proposalId) => ({ actor: identity.address, proposalId }),
    readExecutionReceipt: async (identity, proposalId, transactionHash) => ({ actor: identity.address, proposalId, transactionHash, status: "unknown" }),
    inspectCandidateSigner: async (identity, candidateAddress, currentSigner) => ({ actor: identity.address, candidateAddress, currentSigner: currentSigner ?? null, eligible: true }),
    inspectCandidateTarget: async (identity, candidateAddress, kind) => ({ actor: identity.address, candidateAddress, kind, runtimeCodeHash: `0x${"cd".repeat(32)}` }),
  });
  return { handler, rates };
}

function post(path: string, body: string, options: { origin?: string; contentType?: string; cookie?: string; headers?: Record<string, string> } = {}) {
  const headers = new Headers(options.headers);
  if (options.origin !== undefined) headers.set("Origin", options.origin);
  else headers.set("Origin", origin);
  if (options.contentType !== undefined) headers.set("Content-Type", options.contentType);
  else headers.set("Content-Type", "application/json");
  if (options.cookie !== undefined) headers.set("Cookie", options.cookie);
  return new Request(`${origin}${path}`, { method: "POST", headers, body });
}

test("logout waits for durable revocation and clears cookie even when storage fails", async () => {
  const base = createSessionAuth({ origin, domain: "orriv.example", workspaceId }, {
    verifyPersonalSignature: async () => true, isWorkspaceMember: async () => true,
  });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let fail = false, completed = false;
  const handler = createSessionHttpHandler({ origin }, {
    auth: { ...base, logout: async () => { await pending; if (fail) throw new Error("private"); } },
    getTrustedRateLimitKey: async () => "test", consumeRateLimit: async () => true,
    readWorkspace: async () => ({}),
  });
  const cookie = `__Host-orriv_session=${"a".repeat(43)}`;
  const response = handler(post("/session/logout", "{}", { cookie })).then(value => { completed = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(completed, false);
  release();
  assert.equal((await response).status, 204);
  fail = true;
  const rejected = await handler(post("/session/logout", "{}", { cookie }));
  assert.equal(rejected.status, 503);
  assert.match(rejected.headers.get("set-cookie") ?? "", /Max-Age=0/);
});

async function json(response: Response): Promise<any> {
  return await response.json();
}

test("challenge and verification issue only a secure cookie, with trusted rate key and no-store/no-CORS responses", async () => {
  const { handler, rates } = setup();
  const challengeResponse = await handler(post("/session/challenge", JSON.stringify({ address }), {
    headers: { "X-Forwarded-For": "198.51.100.9" },
  }));
  assert.equal(challengeResponse.status, 200);
  assert.equal(challengeResponse.headers.get("cache-control"), "no-store");
  assert.equal(challengeResponse.headers.get("access-control-allow-origin"), null);
  const challenge = await json(challengeResponse);
  assert.equal(typeof challenge.message, "string");
  assert.equal(challenge.message.includes("Chain ID: 9800"), true);

  const verifyResponse = await handler(post("/session/verify", JSON.stringify({
    challengeId: challenge.challengeId,
    signature,
  })));
  assert.equal(verifyResponse.status, 200);
  assert.equal(verifyResponse.headers.get("cache-control"), "no-store");
  const cookie = verifyResponse.headers.get("set-cookie");
  assert.match(cookie ?? "", /^__Host-orriv_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=\d+$/);
  const sessionToken = cookie!.split("=", 2)[1]!.split(";", 1)[0]!;
  const responseBody = await json(verifyResponse);
  assert.deepEqual(Object.keys(responseBody), ["expiresAt"]);
  assert.equal(JSON.stringify(responseBody).includes(sessionToken), false);
  assert.deepEqual(rates.map((entry) => entry.operation), ["challenge", "verify"]);
  assert.ok(rates.every((entry) => entry.key === "trusted-edge-client-42"));
});

test("execution routes require a session and accept no client calldata or executor", async () => {
  const { handler } = setup(); const hash = `0x${"ab".repeat(32)}`;
  assert.equal((await handler(post("/workspace/execution-prepare", JSON.stringify({ proposalId: hash })))).status, 401);
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;
  assert.equal((await handler(post("/workspace/execution-prepare", JSON.stringify({ proposalId: hash, data: "0x" }), { cookie }))).status, 400);
  const response = await handler(post("/workspace/execution-receipt", JSON.stringify({ proposalId: hash, transactionHash: hash }), { cookie }));
  assert.equal((await json(response)).status, "unknown");
});

test("proposal preparation requires a session and refuses extra fields or calldata", async () => {
  const { handler } = setup();
  const body = { action: { kind: "pause", target: workspaceId }, expiry: "1800000000" };
  assert.equal((await handler(post("/workspace/proposal-prepare", JSON.stringify(body)))).status, 401);
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;
  const response = await handler(post("/workspace/proposal-prepare", JSON.stringify(body), { cookie }));
  assert.equal((await json(response)).actor, address);
  assert.equal((await handler(post("/workspace/proposal-prepare", JSON.stringify({ ...body, data: "0x" }), { cookie }))).status, 400);
});

test("candidate inspection routes are authenticated, strict, and rate-limited by operation", async () => {
  const { handler, rates } = setup();
  const candidateAddress = "0x00000000000000000000000000000000000000c3";
  assert.equal((await handler(post("/workspace/candidate-signer", JSON.stringify({ candidateAddress })))).status, 401);
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;
  const add = await handler(post("/workspace/candidate-signer", JSON.stringify({ candidateAddress }), { cookie }));
  assert.deepEqual(await json(add), { actor: address, candidateAddress, currentSigner: null, eligible: true });
  const replacement = await handler(post("/workspace/candidate-signer", JSON.stringify({ candidateAddress, currentSigner: address }), { cookie }));
  assert.equal((await json(replacement)).currentSigner, address);
  const target = await handler(post("/workspace/candidate-target", JSON.stringify({ candidateAddress, kind: "pause" }), { cookie }));
  assert.deepEqual(await json(target), { actor: address, candidateAddress, kind: "pause", runtimeCodeHash: `0x${"cd".repeat(32)}` });
  assert.equal((await handler(post("/workspace/candidate-signer", JSON.stringify({ candidateAddress, extra: true }), { cookie }))).status, 400);
  assert.equal((await handler(post("/workspace/candidate-target", JSON.stringify({ candidateAddress, kind: "invalid" }), { cookie }))).status, 400);
  assert.deepEqual(rates.map((entry) => entry.operation).filter((operation) => operation.startsWith("candidate-")), [
    "candidate-signer-inspect", "candidate-signer-inspect", "candidate-signer-inspect",
    "candidate-target-inspect", "candidate-signer-inspect", "candidate-target-inspect",
  ]);
});

test("proposal receipt requires a session and rejects extra fields", async () => {
  const { handler } = setup();
  const body = { transactionHash: `0x${"ab".repeat(32)}`, calldataSha256: "ab".repeat(32) };
  assert.equal((await handler(post("/workspace/proposal-receipt", JSON.stringify(body)))).status, 401);
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;
  assert.equal((await handler(post("/workspace/proposal-receipt", JSON.stringify({ ...body, data: "0x" }), { cookie }))).status, 400);
  assert.equal((await handler(post("/workspace/proposal-receipt", JSON.stringify(body), { cookie }))).status, 503);
});

test("approval receipt accepts only bounded public reconciliation fields", async () => {
  const { handler } = setup();
  const hash = `0x${"ab".repeat(32)}`;
  const body = { proposalId: hash, fingerprint: hash, transactionHash: hash, calldataSha256: "ab".repeat(32) };
  assert.equal((await handler(post("/workspace/approval-receipt", JSON.stringify(body)))).status, 401);
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;
  const response = await handler(post("/workspace/approval-receipt", JSON.stringify(body), { cookie }));
  assert.equal((await json(response)).status, "unknown");
  assert.equal((await handler(post("/workspace/approval-receipt", JSON.stringify({ ...body, signature }), { cookie }))).status, 400);
});

test("approval context is scoped to the authenticated account", async () => {
  const { handler } = setup();
  const proposalId = `0x${"ab".repeat(32)}`;
  assert.equal((await handler(post("/workspace/approval-context", JSON.stringify({ proposalId })))).status, 401);
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;
  const response = await handler(post("/workspace/approval-context", JSON.stringify({ proposalId }), { cookie }));
  assert.deepEqual(await json(response), { signer: address, proposalId });
  assert.equal((await handler(post("/workspace/approval-context", JSON.stringify({ proposalId, signer: workspaceId }), { cookie }))).status, 400);
});

test("history requires a valid session and accepts only a bounded cursor", async () => {
  const { handler, rates } = setup();
  assert.equal((await handler(post("/workspace/history", "{}"))).status, 401);
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;
  const response = await handler(post("/workspace/history", JSON.stringify({ cursor: "next" }), { cookie }));
  assert.equal(response.status, 200);
  assert.equal((await json(response)).cursor, "next");
  assert.equal(rates.at(-1)?.operation, "history-read");
  assert.equal((await handler(post("/workspace/history", JSON.stringify({ cursor: "x", extra: true }), { cookie }))).status, 400);
  const invalid = await handler(post("/workspace/history", JSON.stringify({ cursor: "invalid" }), { cookie }));
  assert.equal(invalid.status, 400);
  assert.deepEqual(await json(invalid), { error: "Invalid request" });
});

test("direct proposal lookup requires a session, validates exact ID input, and is rate-limited", async () => {
  const { handler, rates } = setup();
  const proposalId = `0x${"cd".repeat(32)}`;
  assert.equal((await handler(post("/workspace/proposal", JSON.stringify({ proposalId })))).status, 401);
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;
  const response = await handler(post("/workspace/proposal", JSON.stringify({ proposalId }), { cookie }));
  assert.equal(response.status, 200);
  assert.deepEqual(await json(response), { proposal: { proposer: address, proposalId } });
  assert.equal(rates.at(-1)?.operation, "proposal-read");
  assert.equal((await handler(post("/workspace/proposal", JSON.stringify({ proposalId, action: "extra" }), { cookie }))).status, 400);
  assert.equal((await handler(post("/workspace/proposal", JSON.stringify({ proposalId: "not-a-hash" }), { cookie }))).status, 400);
});

test("protected read extracts cookie, reauthorizes current membership, and serializes bigint safely", async () => {
  const { handler } = setup();
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;

  const response = await handler(post("/workspace/read", "{}", { cookie }));
  assert.equal(response.status, 200);
  assert.deepEqual(await json(response), {
    identity: { address, workspaceId, chainId: 9800 },
    observedAt: "123",
  });
});

test("logout revokes cookie session and returns a secure expired cookie", async () => {
  const { handler } = setup();
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;
  const logout = await handler(post("/session/logout", "{}", { cookie }));
  assert.equal(logout.status, 204);
  assert.equal(logout.headers.get("cache-control"), "no-store");
  assert.match(logout.headers.get("set-cookie") ?? "", /^__Host-orriv_session=; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT$/);

  const denied = await handler(post("/workspace/read", "{}", { cookie }));
  assert.equal(denied.status, 401);
  assert.deepEqual(await json(denied), { error: "Authentication failed" });
});

test("cross-origin requests, unsupported methods, routes, and query strings are rejected without CORS", async () => {
  const { handler, rates } = setup();
  const crossOrigin = await handler(post("/session/challenge", JSON.stringify({ address }), { origin: "https://evil.example" }));
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.headers.get("access-control-allow-origin"), null);
  assert.equal(rates.length, 0);

  const getResponse = await handler(new Request(`${origin}/session/challenge`, { method: "GET", headers: { Origin: origin } }));
  assert.equal(getResponse.status, 405);
  assert.equal(getResponse.headers.get("allow"), "POST");
  const query = await handler(post("/session/challenge?next=https://evil.example", JSON.stringify({ address })));
  assert.equal(query.status, 404);
});

test("JSON content type, strict payload shape, and actual streamed byte limit are enforced", async () => {
  const { handler } = setup();
  assert.equal((await handler(post("/session/challenge", JSON.stringify({ address }), { contentType: "text/plain" }))).status, 400);
  assert.equal((await handler(post("/session/challenge", JSON.stringify({ address, workspaceId })))).status, 400);
  assert.equal((await handler(post("/session/challenge", "{"))).status, 400);

  const smallBodyHandler = createSessionHttpHandler({ origin, maxBodyBytes: 64 }, {
    auth: createSessionAuth({ origin, domain: "orriv.example", workspaceId }, { isWorkspaceMember: async () => true }),
    getTrustedRateLimitKey: async () => "edge-client",
    consumeRateLimit: async () => true,
    readWorkspace: async () => ({}),
  });
  const oversized = await smallBodyHandler(post("/session/challenge", JSON.stringify({ address, extra: "x".repeat(100) })));
  assert.equal(oversized.status, 413);
  assert.deepEqual(await json(oversized), { error: "Request body is too large" });
});

test("rate limiting runs before unauthenticated actions and fails closed when key or limiter is unavailable", async () => {
  const denied = setup({ rateAllowed: false });
  const throttled = await denied.handler(post("/session/challenge", JSON.stringify({ address })));
  assert.equal(throttled.status, 429);
  assert.deepEqual(await json(throttled), { error: "Too many requests" });
  assert.deepEqual(denied.rates.map((entry) => entry.operation), ["challenge"]);

  const missingKey = setup({ key: "" });
  assert.equal((await missingKey.handler(post("/session/challenge", JSON.stringify({ address })))).status, 503);
  const brokenLimiter = setup({ rateFailure: true });
  assert.equal((await brokenLimiter.handler(post("/session/challenge", JSON.stringify({ address })))).status, 503);
});

test("auth, membership, and read failures return generic messages without token or provider details", async () => {
  const badSignature = setup({ verify: false });
  const challenge = await json(await badSignature.handler(post("/session/challenge", JSON.stringify({ address }))));
  const response = await badSignature.handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  assert.equal(response.status, 401);
  assert.deepEqual(await json(response), { error: "Authentication failed" });

  const deniedMembership = setup({ allowed: false });
  const deniedChallenge = await json(await deniedMembership.handler(post("/session/challenge", JSON.stringify({ address }))));
  const denied = await deniedMembership.handler(post("/session/verify", JSON.stringify({ challengeId: deniedChallenge.challengeId, signature })));
  assert.equal(denied.status, 401);
  assert.deepEqual(await json(denied), { error: "Authentication failed" });

  const broken = createSessionHttpHandler({ origin }, {
    auth: createSessionAuth({ origin, domain: "orriv.example", workspaceId }, {
      verifyPersonalSignature: async () => true,
      isWorkspaceMember: async () => true,
    }),
    getTrustedRateLimitKey: async () => "edge-client",
    consumeRateLimit: async () => true,
    readWorkspace: async () => { throw new Error("private provider payload"); },
  });
  const good = await json(await broken(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await broken(post("/session/verify", JSON.stringify({ challengeId: good.challengeId, signature })));
  const token = verified.headers.get("set-cookie")!.split(";", 1)[0]!;
  const readFailure = await broken(post("/workspace/read", "{}", { cookie: token }));
  assert.equal(readFailure.status, 503);
  const failureBody = await readFailure.text();
  assert.deepEqual(JSON.parse(failureBody), { error: "Service unavailable" });
  assert.equal(failureBody.includes("private provider payload"), false);
});

test("post-auth membership revocation returns 401, clears the cookie, and permanently revokes that token", async () => {
  let member = true;
  const handler = createSessionHttpHandler({ origin }, {
    auth: createSessionAuth({ origin, domain: "orriv.example", workspaceId }, {
      verifyPersonalSignature: async () => true,
      isWorkspaceMember: async () => member,
    }),
    getTrustedRateLimitKey: async () => "edge-client",
    consumeRateLimit: async () => true,
    readWorkspace: async () => {
      member = false;
      throw new SessionAuthError("SESSION_INVALID", "session is invalid or expired");
    },
  });
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;
  const rejected = await handler(post("/workspace/read", "{}", { cookie }));
  assert.equal(rejected.status, 401);
  assert.deepEqual(await json(rejected), { error: "Authentication failed" });
  assert.match(rejected.headers.get("set-cookie") ?? "", /^__Host-orriv_session=; .*Max-Age=0/);

  member = true;
  const replay = await handler(post("/workspace/read", "{}", { cookie }));
  assert.equal(replay.status, 401);
  assert.match(replay.headers.get("set-cookie") ?? "", /^__Host-orriv_session=; .*Max-Age=0/);
});

test("membership revoked before authorization expires the cookie and invalidates the token", async () => {
  let member = true;
  const handler = createSessionHttpHandler({ origin }, {
    auth: createSessionAuth({ origin, domain: "orriv.example", workspaceId }, {
      verifyPersonalSignature: async () => true,
      isWorkspaceMember: async () => member,
    }),
    getTrustedRateLimitKey: async () => "edge-client",
    consumeRateLimit: async () => true,
    readWorkspace: async identity => ({ identity }),
  });
  const challenge = await json(await handler(post("/session/challenge", JSON.stringify({ address }))));
  const verified = await handler(post("/session/verify", JSON.stringify({ challengeId: challenge.challengeId, signature })));
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0]!;

  member = false;
  const revoked = await handler(post("/workspace/read", "{}", { cookie }));
  assert.equal(revoked.status, 401);
  assert.deepEqual(await json(revoked), { error: "Authentication failed" });
  assert.match(revoked.headers.get("set-cookie") ?? "", /^__Host-orriv_session=; .*Max-Age=0/);

  member = true;
  const replay = await handler(post("/workspace/read", "{}", { cookie }));
  assert.equal(replay.status, 401);
  assert.match(replay.headers.get("set-cookie") ?? "", /^__Host-orriv_session=; .*Max-Age=0/);
});

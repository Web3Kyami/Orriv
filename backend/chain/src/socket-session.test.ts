import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import https from "node:https";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSessionAuth } from "./session-auth.ts";
import {
  createBoundedSocketSessionRateLimiter,
  createSocketSessionHttpsServer,
  createSocketSessionRequestListener,
} from "./socket-session.ts";

const origin = "https://127.0.0.1";
const address = "0x00000000000000000000000000000000000000b2";
const workspaceId = "0x00000000000000000000000000000000000000A1";

async function certificate() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "orriv-socket-session-"));
  const keyPath = path.join(directory, "key.pem");
  const certPath = path.join(directory, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-keyout", keyPath, "-out", certPath,
  ], { stdio: "ignore" });
  return {
    directory,
    key: await readFile(keyPath),
    cert: await readFile(certPath),
  };
}

function listen(server: http.Server | https.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") reject(new Error("test server did not bind TCP"));
      else resolve(address.port);
    });
  });
}

function close(server: http.Server | https.Server): Promise<void> {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function post(
  port: number,
  secure: boolean,
  body = JSON.stringify({ address }),
  headers: Record<string, string> = {},
  path = "/session/challenge",
  chunked = false,
) {
  const transport = secure ? https : http;
  return new Promise<{ status: number; body: string; setCookie: string | string[] | undefined }>((resolve, reject) => {
    const request = transport.request({
      hostname: "127.0.0.1",
      port,
      path,
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        Host: "127.0.0.1",
        ...(chunked ? {} : { "Content-Length": Buffer.byteLength(body) }),
        ...headers,
      },
      ...(secure ? { rejectUnauthorized: false } : {}),
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString("utf8"),
        setCookie: response.headers["set-cookie"],
      }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

function auth() {
  return createSessionAuth({ origin, domain: "127.0.0.1", workspaceId }, {
    verifyPersonalSignature: async () => true,
    isWorkspaceMember: async () => true,
  });
}

test("actual TLS socket address is the limiter key; forwarded headers cannot rotate it", async t => {
  const tls = await certificate();
  const server = createSocketSessionHttpsServer(tls, { origin }, {
    auth: auth(),
    readWorkspace: async () => ({}),
    rateLimit: { limits: { challenge: 1 } },
  });
  t.after(async () => {
    await close(server);
    await rm(tls.directory, { recursive: true, force: true });
  });

  const port = await listen(server);
  const first = await post(port, true, undefined, { "X-Forwarded-For": "198.51.100.1" });
  assert.equal(first.status, 200);
  assert.equal(typeof JSON.parse(first.body).challengeId, "string");

  const forwardedAddressChanged = await post(port, true, undefined, { "X-Forwarded-For": "203.0.113.77" });
  assert.equal(forwardedAddressChanged.status, 429);
  assert.deepEqual(JSON.parse(forwardedAddressChanged.body), { error: "Too many requests" });
});

test("plaintext TCP requests fail closed before reaching the session handler", async t => {
  const server = http.createServer(createSocketSessionRequestListener({ origin }, {
    auth: auth(),
    readWorkspace: async () => ({}),
  }));
  t.after(() => close(server));

  const port = await listen(server);
  const response = await post(port, false);
  assert.equal(response.status, 400);
  assert.equal(response.body, "Secure transport required");
});

test("socket adapter rejects host mismatch and streams oversized bodies through the byte cap", async t => {
  const tls = await certificate();
  const server = createSocketSessionHttpsServer(tls, { origin, maxBodyBytes: 64 }, {
    auth: auth(),
    readWorkspace: async () => ({}),
  });
  t.after(async () => {
    await close(server);
    await rm(tls.directory, { recursive: true, force: true });
  });

  const port = await listen(server);
  const wrongHost = await post(port, true, undefined, { Host: "attacker.example" });
  assert.equal(wrongHost.status, 400);
  const absoluteAuthority = await post(port, true, undefined, {}, "//attacker.example/session/challenge");
  assert.equal(absoluteAuthority.status, 400);
  const normalizedBackslashAuthority = await post(port, true, undefined, {}, "/\\attacker.example/session/challenge");
  assert.equal(normalizedBackslashAuthority.status, 403);

  const tooLarge = await post(port, true, JSON.stringify({ address }) + " ".repeat(256), {}, "/session/challenge", true);
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(JSON.parse(tooLarge.body), { error: "Request body is too large" });
});

test("HTTPS adapter preserves HttpOnly cookie set, read, and clearing headers", async t => {
  const tls = await certificate();
  const server = createSocketSessionHttpsServer(tls, { origin }, {
    auth: auth(),
    readWorkspace: async identity => ({ account: identity.address }),
  });
  t.after(async () => {
    await close(server);
    await rm(tls.directory, { recursive: true, force: true });
  });

  const port = await listen(server);
  const challengeResponse = await post(port, true);
  assert.equal(challengeResponse.status, 200);
  const challenge = JSON.parse(challengeResponse.body) as { challengeId: string };
  const signature = `0x${"11".repeat(65)}`;
  const verifyResponse = await post(
    port,
    true,
    JSON.stringify({ challengeId: challenge.challengeId, signature }),
    {},
    "/session/verify",
  );
  assert.equal(verifyResponse.status, 200);
  const setCookie = Array.isArray(verifyResponse.setCookie) ? verifyResponse.setCookie[0] : verifyResponse.setCookie;
  assert.match(setCookie ?? "", /^__Host-orriv_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=\d+$/);
  const cookie = setCookie!.split(";", 1)[0]!;
  assert.deepEqual(Object.keys(JSON.parse(verifyResponse.body)), ["expiresAt"]);

  const readResponse = await post(port, true, "{}", { Cookie: cookie }, "/workspace/read");
  assert.equal(readResponse.status, 200);
  assert.deepEqual(JSON.parse(readResponse.body), { account: address });

  const logoutResponse = await post(port, true, "{}", { Cookie: cookie }, "/session/logout");
  assert.equal(logoutResponse.status, 204);
  const expiredCookie = Array.isArray(logoutResponse.setCookie) ? logoutResponse.setCookie[0] : logoutResponse.setCookie;
  assert.match(expiredCookie ?? "", /^__Host-orriv_session=; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=0;/);
});

test("rate limiter bounds client-operation buckets and resets expired windows", () => {
  let clock = 10_000;
  const consume = createBoundedSocketSessionRateLimiter({
    windowMs: 1_000,
    maxBuckets: 1,
    limits: { challenge: 1 },
    now: () => clock,
  });
  assert.equal(consume("127.0.0.1", "challenge"), true);
  assert.equal(consume("127.0.0.1", "challenge"), false);
  assert.equal(consume("127.0.0.1", "verify"), false);
  clock += 1_000;
  assert.equal(consume("127.0.0.1", "verify"), true);
  assert.equal(consume("not-an-ip", "challenge"), false);
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import test, { beforeEach, mock } from "node:test";

const require = createRequire(import.meta.url);
const now = new Date("2026-12-30T04:00:00.000Z");
const calls = [];
const logs = [];
let tokens, audits, memberships, session, requestHeaders, failOperation, inTransaction;

function select(record, fields) {
  if (!record) return null;
  if (!fields) return structuredClone(record);
  return Object.fromEntries(Object.entries(fields).map(([name, field]) => [
    name, field === true ? record[name] : select(record[name], field.select),
  ]));
}

function invoke(name, options) {
  calls.push({ name, options, inTransaction });
  if (name === failOperation) throw new Error("private database credentials must not reach the client");
}

const prisma = {
  user: {
    async findUnique(options) {
      invoke("user.findUnique", options);
      return select({ id: "user_1", activeWorkspaceId: "home" }, options.select);
    },
  },
  workspaceMember: {
    async findUnique(options) {
      invoke("workspaceMember.findUnique", options);
      const { workspaceId, userId } = options.where.workspaceId_userId;
      return select(memberships.find((row) => row.workspaceId === workspaceId && row.userId === userId), options.select);
    },
    async findFirst(options) {
      invoke("workspaceMember.findFirst", options);
      return select(memberships.find((row) => row.userId === options.where.userId), options.select);
    },
  },
  mcpAccessToken: {
    async findMany(options) {
      invoke("mcpAccessToken.findMany", options);
      return tokens.filter((row) => Object.entries(options.where).every(([key, value]) => row[key] === value))
        .slice(0, options.take).map((row) => select(row, options.select));
    },
    async findFirst(options) {
      invoke("mcpAccessToken.findFirst", options);
      return select(tokens.find((row) => Object.entries(options.where).every(([key, value]) => row[key] === value)), options.select);
    },
    async create(options) {
      invoke("mcpAccessToken.create", options);
      assert.equal(inTransaction, true);
      const row = token({ id: "new_token", ...options.data });
      tokens.push(row);
      return select(row, options.select);
    },
    async update(options) {
      invoke("mcpAccessToken.update", options);
      assert.equal(inTransaction, true);
      const row = tokens.find(({ id }) => id === options.where.id);
      assert.ok(row, "A token must be found in the authorized workspace before updating it");
      Object.assign(row, options.data);
      return select(row, options.select);
    },
  },
  workspaceAuditLog: {
    async create(options) {
      invoke("workspaceAuditLog.create", options);
      assert.equal(inTransaction, true);
      audits.push(structuredClone(options.data));
      return { id: "audit_1", ...options.data };
    },
  },
  async $transaction(callback) {
    invoke("transaction.begin");
    const snapshot = structuredClone({ tokens, audits });
    inTransaction = true;
    try { return await callback(prisma); }
    catch (error) { ({ tokens, audits } = snapshot); throw error; }
    finally { inTransaction = false; }
  },
};

mock.module("../lib/prisma.ts", { namedExports: { prisma } });
mock.module("../lib/server-session.ts", { namedExports: {
  getDatabaseReadyServerSession: async () => session,
} });
mock.module("../lib/database-readiness.ts", { namedExports: {
  ensureDatabaseReady: async () => invoke("database.ready"),
} });
mock.module("next/headers", { namedExports: {
  headers: async () => requestHeaders,
  cookies: async () => ({ get: () => undefined }),
} });
mock.module("../lib/observability/logger.ts", { namedExports: {
  logEvent: (...args) => logs.push(args),
} });

const collection = require("../app/api/mcp/tokens/route.ts");
const single = require("../app/api/mcp/tokens/[id]/route.ts");

function token(extra = {}) {
  return {
    id: "token_1", workspaceId: "home", userId: "user_1", name: "Desktop",
    tokenPrefix: "nest_mcp_abcd1234", tokenHash: "private-token-hash", scope: "READ",
    expiresAt: null, lastUsedAt: null, revokedAt: null, createdAt: now,
    user: { name: "Token owner", email: "owner@example.test" }, ...extra,
  };
}

function request(method = "GET", body, { query = "?workspaceId=home", headers = {}, raw } = {}) {
  requestHeaders = new Headers({ "content-type": "application/json", ...headers });
  return new Request(`https://nest.example.test/api/mcp/tokens${method === "DELETE" ? "/token_1" : ""}${query}`, {
    method, headers: requestHeaders,
    ...(raw === undefined && body === undefined ? {} : { body: raw ?? JSON.stringify(body) }),
  });
}

function context(id = "token_1") {
  return { params: Promise.resolve({ id }) };
}

function role(value) { memberships[0].role = value; }
function operations(name) { return calls.filter((call) => call.name === name); }
function assertNoTokenWrites() {
  assert.deepEqual(calls.filter(({ name }) => /(?:mcpAccessToken\.(?:create|update)|workspaceAuditLog\.create|transaction\.begin)/.test(name)), []);
}
async function bodyOf(response, status = 200) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("vary"), /Cookie/);
  assert.match(response.headers.get("x-request-id"), /^[a-f\d-]{36}$/);
  return response.json();
}

beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const previousOrigin = process.env.NEXTAUTH_URL;
  process.env.NEXTAUTH_URL = "https://nest.example.test";
  t.after(() => {
    if (previousOrigin === undefined) delete process.env.NEXTAUTH_URL;
    else process.env.NEXTAUTH_URL = previousOrigin;
  });
  calls.length = 0;
  logs.length = 0;
  tokens = [token(), token({ id: "colleague_token", userId: "user_2" }), token({ id: "foreign_token", workspaceId: "foreign" })];
  audits = [];
  memberships = [{ workspaceId: "home", userId: "user_1", role: "EDITOR" }];
  session = { user: { id: "user_1", authenticatedAt: now.getTime() / 1000 } };
  requestHeaders = new Headers();
  failOperation = null;
  inTransaction = false;
});

test("owners list workspace token metadata without leaking hashes or another workspace's tokens", async () => {
  role("OWNER");
  tokens[0] = token({ scope: "WRITE", expiresAt: now, lastUsedAt: now, revokedAt: now });
  tokens[1] = token({ id: "colleague_token", userId: "user_2", scope: "LEGACY", user: { name: null, email: null } });
  const body = await bodyOf(await collection.GET(request()));
  assert.deepEqual(body.tokens.map(({ id }) => id), ["token_1", "colleague_token"]);
  assert.equal(body.canCreateWriteToken, true);
  assert.equal(body.tokens[0].scope, "WRITE");
  assert.equal(body.tokens[0].expiresAt, now.toISOString());
  assert.equal(body.tokens[0].lastUsedAt, now.toISOString());
  assert.equal(body.tokens[0].revokedAt, now.toISOString());
  assert.equal(body.tokens[0].createdAt, now.toISOString());
  assert.equal(body.tokens[0].createdByEmail, "owner@example.test");
  assert.equal(body.tokens[1].scope, "READ");
  assert.equal(body.tokens[1].expiresAt, null);
  assert.equal(body.tokens[1].lastUsedAt, null);
  assert.equal(body.tokens[1].revokedAt, null);
  assert.equal(body.tokens[1].createdByName, null);
  assert.equal(body.tokens[1].createdByEmail, null);
  assert.doesNotMatch(JSON.stringify(body), /tokenHash|rawToken|private-token-hash|foreign_token/);
  const { options } = operations("mcpAccessToken.findMany")[0];
  assert.deepEqual(options.where, { workspaceId: "home" });
  assert.equal(options.select.tokenHash, undefined);
  assert.equal(options.take, 100);
  assertNoTokenWrites();
});

for (const [userRole, canCreateWriteToken] of [["VIEWER", false], ["EDITOR", true]]) {
  test(`${userRole} lists only their own tokens and receives accurate write eligibility`, async () => {
    role(userRole);
    const body = await bodyOf(await collection.GET(request()));
    assert.deepEqual(body.tokens.map(({ id }) => id), ["token_1"]);
    assert.equal(body.canCreateWriteToken, canCreateWriteToken);
    assert.deepEqual(operations("mcpAccessToken.findMany")[0].options.where, { workspaceId: "home", userId: "user_1" });
    assertNoTokenWrites();
  });
}

for (const query of ["", "?workspaceId=", "?workspaceId=%20home%20"]) {
  test(`token listing resolves the authorized workspace for query ${JSON.stringify(query)}`, async () => {
    const body = await bodyOf(await collection.GET(request("GET", undefined, { query })));
    assert.deepEqual(body.tokens.map(({ id }) => id), ["token_1"]);
    assert.equal(operations("mcpAccessToken.findMany")[0].options.where.workspaceId, "home");
  });
}

for (const [method, invokeRoute] of [
  ["GET", () => collection.GET(request())],
  ["POST", () => collection.POST(request("POST", { workspaceId: "home", name: "Desktop" }))],
  ["DELETE", () => single.DELETE(request("DELETE"), context())],
]) {
  test(`${method} token management rejects missing sessions before database reads or mutations`, async () => {
    session = null;
    const body = await bodyOf(await invokeRoute(), 401);
    assert.equal(body.error, "Unauthorized");
    assert.deepEqual(calls, []);
  });
}

test("token metadata remains inaccessible to a non-member even if they know a workspace ID", async () => {
  const body = await bodyOf(await collection.GET(request("GET", undefined, { query: "?workspaceId=foreign" })), 403);
  assert.equal(body.error, "Forbidden");
  assert.equal(operations("mcpAccessToken.findMany").length, 0);
  assertNoTokenWrites();
});

test("token list database errors are redacted", async () => {
  failOperation = "mcpAccessToken.findMany";
  const body = await bodyOf(await collection.GET(request()), 500);
  assert.equal(body.error, "Failed to load MCP access tokens.");
  assert.doesNotMatch(JSON.stringify(body), /private database/);
});

test("a viewer can create a default READ token while only its hash is stored and audited atomically", async () => {
  role("VIEWER");
  const body = await bodyOf(await collection.POST(request("POST", { workspaceId: "home", name: "  Desktop  " })), 201);
  assert.match(body.rawToken, /^nest_mcp_[A-Za-z0-9_-]{43}$/);
  assert.equal(body.token.name, "Desktop");
  assert.equal(body.token.scope, "READ");
  assert.equal(body.token.expiresAt, null);
  assert.equal(body.token.userId, "user_1");
  assert.equal(body.token.workspaceId, "home");
  assert.equal(body.token.tokenHash, undefined);
  const stored = tokens.find(({ id }) => id === "new_token");
  assert.equal(stored.tokenHash, createHash("sha256").update(body.rawToken).digest("hex"));
  assert.equal(stored.tokenPrefix, body.rawToken.slice(0, 16));
  assert.equal(stored.rawToken, undefined);
  assert.equal(operations("mcpAccessToken.create")[0].options.select.tokenHash, undefined);
  assert.equal(audits[0].action, "MCP_TOKEN_CREATED");
  assert.equal(audits[0].actorUserId, "user_1");
  assert.deepEqual(JSON.parse(audits[0].details), { tokenId: "new_token", name: "Desktop", scope: "READ" });
  assert.ok(!JSON.stringify(audits).includes(body.rawToken));
  assert.ok(!JSON.stringify(audits).includes(stored.tokenHash));
});

for (const expiresInDays of [30, null]) {
  test(`an editor creates a WRITE token with ${expiresInDays === null ? "no expiration" : "a bounded expiration"}`, async () => {
    const body = await bodyOf(await collection.POST(request("POST", {
      workspaceId: "home", name: "Automation", scope: "WRITE", expiresInDays,
    })), 201);
    assert.equal(body.token.scope, "WRITE");
    assert.equal(body.token.expiresAt, expiresInDays === null ? null : new Date(now.getTime() + 30 * 86_400_000).toISOString());
  });
}

test("WRITE token creation rechecks the target workspace role instead of trusting active-workspace access", async () => {
  role("OWNER");
  memberships.push({ workspaceId: "shared", userId: "user_1", role: "VIEWER" });
  const body = await bodyOf(await collection.POST(request("POST", { workspaceId: "shared", name: "Automation", scope: "WRITE" })), 403);
  assert.match(body.error, /WRITE tokens require EDITOR or OWNER/);
  assert.equal(operations("database.ready").length, 0);
  assertNoTokenWrites();
});

test("creation binds a token to the authorized body workspace and authenticated user", async () => {
  memberships.push({ workspaceId: "shared", userId: "user_1", role: "EDITOR" });
  const body = await bodyOf(await collection.POST(request("POST", { workspaceId: "shared", name: "Shared" })), 201);
  assert.equal(body.token.workspaceId, "shared");
  assert.equal(body.token.userId, "user_1");
  assert.equal(audits[0].workspaceId, "shared");
});

test("creation rejects non-member workspaces without issuing a token", async () => {
  const body = await bodyOf(await collection.POST(request("POST", { workspaceId: "foreign", name: "Unauthorized" })), 403);
  assert.equal(body.error, "Forbidden");
  assertNoTokenWrites();
});

for (const [label, change] of [
  ["blank names", { name: " \n " }],
  ["overlong names", { name: "x".repeat(121) }],
  ["unknown scopes", { scope: "ADMIN" }],
  ["nonpositive lifetimes", { expiresInDays: 0 }],
  ["unbounded lifetimes", { expiresInDays: 366 }],
  ["fractional lifetimes", { expiresInDays: 1.5 }],
  ["empty workspace IDs", { workspaceId: "" }],
  ["injected owners", { userId: "user_2" }],
  ["injected token material", { rawToken: "nest_mcp_injected" }],
]) {
  test(`token creation rejects ${label} before starting a transaction`, async () => {
    await bodyOf(await collection.POST(request("POST", { workspaceId: "home", name: "Desktop", ...change })), 422);
    assertNoTokenWrites();
  });
}

for (const [label, raw, headers, status] of [
  ["malformed JSON", "{", {}, 400],
  ["unsupported content types", "{}", { "content-type": "text/plain" }, 415],
  ["oversized declared bodies", "{}", { "content-length": "70000" }, 413],
  ["oversized actual bodies", JSON.stringify({ name: "x".repeat(70_000) }), {}, 413],
]) {
  test(`token creation rejects ${label}`, async () => {
    await bodyOf(await collection.POST(request("POST", undefined, { raw, headers })), status);
    assertNoTokenWrites();
  });
}

for (const method of ["POST", "DELETE"]) {
  for (const headers of [{ origin: "https://foreign.example.test" }, { "sec-fetch-site": "cross-site" }]) {
    test(`${method} denies cross-origin cookie requests before authentication or database access (${JSON.stringify(headers)})`, async () => {
      const req = request(method, method === "POST" ? { workspaceId: "home", name: "Desktop" } : undefined, { headers });
      const response = method === "POST" ? await collection.POST(req) : await single.DELETE(req, context());
      await bodyOf(response, 403);
      assert.deepEqual(calls, []);
    });
  }
}

for (const failure of ["database.ready", "mcpAccessToken.create", "workspaceAuditLog.create"]) {
  test(`creation fails safely and rolls back token issuance when ${failure} fails`, async () => {
    const initialTokens = structuredClone(tokens);
    failOperation = failure;
    const body = await bodyOf(await collection.POST(request("POST", { workspaceId: "home", name: "Desktop" })), 500);
    assert.equal(body.error, "Failed to create MCP access token.");
    assert.equal(body.rawToken, undefined);
    assert.doesNotMatch(JSON.stringify(body), /private database|nest_mcp_/);
    assert.deepEqual(tokens, initialTokens);
    assert.deepEqual(audits, []);
  });
}

for (const [userRole, id] of [["VIEWER", "token_1"], ["EDITOR", "token_1"], ["OWNER", "colleague_token"]]) {
  test(`${userRole} can revoke ${id === "token_1" ? "their own" : "another member's"} workspace token with a matching audit record`, async () => {
    role(userRole);
    const body = await bodyOf(await single.DELETE(request("DELETE"), context(id)));
    assert.deepEqual(body, { id, revokedAt: now.toISOString() });
    assert.equal(tokens.find((row) => row.id === id).revokedAt.toISOString(), now.toISOString());
    assert.deepEqual(operations("mcpAccessToken.findFirst")[0].options.where, { id, workspaceId: "home" });
    assert.equal(audits[0].workspaceId, "home");
    assert.equal(audits[0].actorUserId, "user_1");
    assert.equal(audits[0].action, "MCP_TOKEN_REVOKED");
    assert.equal(JSON.parse(audits[0].details).tokenId, id);
    assert.doesNotMatch(JSON.stringify(body), /tokenHash|private-token-hash/);
    assert.equal(tokens.find((row) => row.id === "foreign_token").revokedAt, null);
  });
}

for (const userRole of ["VIEWER", "EDITOR"]) {
  test(`${userRole} cannot revoke another member's token, including an already revoked token`, async () => {
    role(userRole);
    tokens.find(({ id }) => id === "colleague_token").revokedAt = now;
    const body = await bodyOf(await single.DELETE(request("DELETE"), context("colleague_token")), 403);
    assert.match(body.error, /Only workspace owners/);
    assertNoTokenWrites();
  });
}

for (const id of ["missing_token", "foreign_token"]) {
  test(`revocation does not reveal or modify an inaccessible token (${id})`, async () => {
    role("OWNER");
    const body = await bodyOf(await single.DELETE(request("DELETE"), context(id)), 404);
    assert.equal(body.error, "MCP access token not found.");
    assertNoTokenWrites();
  });
}

for (const id of ["", "x".repeat(192)]) {
  test(`revocation rejects ${id ? "overlong" : "empty"} token IDs before a token lookup`, async () => {
    const body = await bodyOf(await single.DELETE(request("DELETE"), context(id)), 400);
    assert.equal(body.error, "Invalid token ID.");
    assert.equal(operations("mcpAccessToken.findFirst").length, 0);
    assertNoTokenWrites();
  });
}

test("revocation is idempotent and preserves the original revocation timestamp", async () => {
  const revokedAt = new Date("2026-12-29T04:00:00.000Z");
  tokens[0].revokedAt = revokedAt;
  const body = await bodyOf(await single.DELETE(request("DELETE", undefined, { query: "" }), context()));
  assert.deepEqual(body, { id: "token_1", revokedAt: revokedAt.toISOString(), alreadyRevoked: true });
  assertNoTokenWrites();
});

for (const failure of ["mcpAccessToken.findFirst", "mcpAccessToken.update", "workspaceAuditLog.create"]) {
  test(`revocation errors stay private and retain prior token state when ${failure} fails`, async () => {
    const initialTokens = structuredClone(tokens);
    failOperation = failure;
    const body = await bodyOf(await single.DELETE(request("DELETE"), context()), 500);
    assert.equal(body.error, "Failed to revoke MCP access token.");
    assert.doesNotMatch(JSON.stringify(body), /private database/);
    assert.deepEqual(tokens, initialTokens);
    assert.deepEqual(audits, []);
  });
}

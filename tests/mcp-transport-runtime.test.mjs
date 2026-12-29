import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach, mock } from "node:test";

const require = createRequire(import.meta.url);
const token = "nest_mcp_transport_test_012345678901234567890123456789";
const origin = "https://nest.example.test";
let record, membership, queries, sequence, rateLimitError;

mock.module("../lib/database-readiness.ts", { namedExports: { ensureDatabaseReady: async () => {} } });
mock.module("../lib/security-rate-limit.ts", { namedExports: {
  enforceDistributedRateLimit: async () => { if (rateLimitError) throw rateLimitError; },
  rateLimitResponse: (error) => error?.retryAfter
    ? Response.json({ error: "Too many requests", code: "RATE_LIMITED" }, { status: 429, headers: { "Retry-After": String(error.retryAfter) } })
    : null,
} });
mock.module("../lib/prisma.ts", { namedExports: { prisma: {
  mcpAccessToken: {
    findUnique: async ({ where }) => {
      queries.push(["token", where]);
      return where.tokenHash === hashMcpToken(token) ? { ...record, tokenHash: where.tokenHash } : null;
    },
    update: async (args) => { queries.push(["token-touch", args]); },
  },
  workspaceMember: { findUnique: async (args) => { queries.push(["member", args]); return membership; } },
  workspace: { findUnique: async (args) => {
    queries.push(["workspace", args]);
    return { id: "home", name: "Home", baseCurrency: "SGD" };
  } },
} } });

const { hashMcpToken } = require("../lib/mcp/auth.ts");
const { POST, GET, DELETE, OPTIONS } = require("../app/api/mcp/route.ts");

beforeEach((t) => {
  for (const key of ["NEXTAUTH_URL", "MCP_ALLOWED_ORIGINS"]) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  process.env.NEXTAUTH_URL = origin;
  delete process.env.MCP_ALLOWED_ORIGINS;
  record = {
    id: "token-one", name: "Test", workspaceId: "home", userId: "owner", scope: "READ",
    expiresAt: null, revokedAt: null, lastUsedAt: new Date(), workspace: { baseCurrency: "SGD" },
  };
  membership = { role: "OWNER" };
  queries = [];
  sequence = 0;
  rateLimitError = null;
});

async function rpc(method, params, headers = {}) {
  const id = ++sequence;
  const response = await POST(new Request(`${origin}/api/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json",
      accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }),
  }));
  const body = await response.json();
  if (response.status === 200) assert.equal(body.id, id);
  return { response, body };
}

test("real SDK initializes a stateless connection and serves workspace-scoped tools and resources", async () => {
  const initialized = await rpc("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0" },
  });
  assert.equal(initialized.response.status, 200);
  assert.equal(initialized.body.result.serverInfo.name, "nest-finance");
  assert.equal(initialized.response.headers.get("mcp-session-id"), null);
  assert.equal(initialized.response.headers.get("cache-control"), "no-store");
  assert.match(initialized.response.headers.get("vary"), /Authorization/);
  assert.match(initialized.response.headers.get("vary"), /Origin/);

  const tools = await rpc("tools/list");
  assert.ok(tools.body.result.tools.some(({ name }) => name === "get_workspace_info"));
  assert.ok(!tools.body.result.tools.some(({ name }) => name === "create_transaction"));
  const resource = await rpc("resources/read", { uri: "nest://workspace/data-map" });
  assert.equal(JSON.parse(resource.body.result.contents[0].text).workspaceId, "home");
  const workspace = await rpc("tools/call", { name: "get_workspace_info", arguments: {} });
  assert.equal(JSON.parse(workspace.body.result.content[0].text).workspace.id, "home");
  assert.deepEqual(queries.find(([kind]) => kind === "workspace")[1].where, { id: "home" });
  assert.deepEqual(queries.find(([kind]) => kind === "member")[1].where, {
    workspaceId_userId: { workspaceId: "home", userId: "owner" },
  });
});

test("every request rechecks scope, live role, and membership before exposing write tools", async () => {
  record.scope = "WRITE";
  assert.ok((await rpc("tools/list")).body.result.tools.some(({ name }) => name === "create_transaction"));
  membership = { role: "VIEWER" };
  const downgraded = await rpc("tools/list");
  assert.ok(!downgraded.body.result.tools.some(({ name }) => name === "create_transaction"));
  assert.ok(!downgraded.body.result.tools.some(({ name }) => name === "list_audit_logs"));
  const deniedCall = await rpc("tools/call", { name: "create_transaction", arguments: {} });
  assert.equal(deniedCall.body.result.isError, true);
  membership = null;
  const removed = await rpc("tools/list");
  assert.equal(removed.response.status, 403);
  assert.equal(removed.body.error.data.code, "MEMBERSHIP_REVOKED");
});

test("cookies cannot replace bearer authentication and expired or revoked tokens are rejected", async () => {
  for (const authorization of ["", "Basic test", "Bearer nest_mcp_unknown_01234567890123456789"]) {
    const result = await rpc("tools/list", undefined, { authorization, cookie: "next-auth.session-token=browser-session" });
    assert.equal(result.response.status, 401);
    assert.equal(result.response.headers.get("www-authenticate"), 'Bearer realm="nest-mcp"');
  }
  record.revokedAt = new Date();
  assert.equal((await rpc("tools/list")).body.error.data.code, "TOKEN_REVOKED");
  record.revokedAt = null;
  record.expiresAt = new Date(Date.now() - 1000);
  assert.equal((await rpc("tools/list")).body.error.data.code, "TOKEN_EXPIRED");
});

test("untrusted browser origins are rejected before token or workspace access on every method", async () => {
  for (const untrusted of ["https://untrusted.example", "null", `${origin}.evil.test`, `${origin}/path`]) {
    const result = await rpc("tools/list", undefined, { origin: untrusted });
    assert.equal(result.response.status, 403);
    assert.equal(result.body.error.data.code, "ORIGIN_NOT_ALLOWED");
    assert.equal(result.response.headers.get("access-control-allow-origin"), null);
    for (const [method, handler] of [["GET", GET], ["DELETE", DELETE], ["OPTIONS", OPTIONS]]) {
      assert.equal((await handler(new Request(`${origin}/api/mcp`, { method, headers: { origin: untrusted } }))).status, 403);
    }
  }
  assert.deepEqual(queries, []);
  assert.equal((await rpc("tools/list", undefined, { "sec-fetch-site": "cross-site" })).response.status, 403);
});

test("explicit browser origins receive usable preflight and response headers without cookie credentials", async () => {
  const inspector = "http://localhost:6274";
  process.env.MCP_ALLOWED_ORIGINS = `${inspector}, https://client.example.test, *, null, https://invalid.example/path`;
  for (const permitted of [origin, inspector, "https://client.example.test"]) {
    const preflight = await OPTIONS(new Request(`${origin}/api/mcp`, {
      method: "OPTIONS",
      headers: { origin: permitted, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type,mcp-protocol-version" },
    }));
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), permitted);
    assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
    assert.match(preflight.headers.get("access-control-allow-headers"), /Authorization/);
    assert.match(preflight.headers.get("access-control-allow-headers"), /MCP-Protocol-Version/);
    const result = await rpc("tools/list", undefined, { origin: permitted });
    assert.equal(result.response.status, 200);
    assert.equal(result.response.headers.get("access-control-allow-origin"), permitted);
  }
  assert.equal((await rpc("tools/list", undefined, { origin: "https://invalid.example" })).response.status, 403);
  const unauthorized = await rpc("tools/list", undefined, { origin: inspector, authorization: "" });
  assert.equal(unauthorized.response.status, 401);
  assert.equal(unauthorized.response.headers.get("access-control-allow-origin"), inspector);
  rateLimitError = Object.assign(new Error("limited"), { retryAfter: 30 });
  const limited = await rpc("tools/list", undefined, { origin: inspector });
  assert.equal(limited.response.status, 429);
  assert.equal(limited.response.headers.get("retry-after"), "30");
  assert.match(limited.response.headers.get("access-control-expose-headers"), /Retry-After/);
});

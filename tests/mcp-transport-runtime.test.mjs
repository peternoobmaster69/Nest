import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach, mock } from "node:test";
import { Prisma } from "@prisma/client";

const require = createRequire(import.meta.url);
const token = "nest_mcp_transport_test_012345678901234567890123456789";
const origin = "https://nest.example.test";
let record, membership, queries, sequence, rateLimitError;
const writeAudits = new Map();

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
  workspaceAuditLog: {
    create: async ({ data }) => {
      queries.push(["audit:start", data]);
      if (writeAudits.has(data.id)) {
        throw new Prisma.PrismaClientKnownRequestError("Unique audit id", { code: "P2002", clientVersion: "test" });
      }
      writeAudits.set(data.id, { ...data });
      return { id: data.id };
    },
    update: async ({ where, data }) => {
      queries.push(["audit:finish", data]);
      Object.assign(writeAudits.get(where.id), data);
      return writeAudits.get(where.id);
    },
  },
  financialAccount: { create: async ({ data }) => {
    queries.push(["account:create", data]);
    assert.equal(writeAudits.size, 1);
    assert.equal(JSON.parse([...writeAudits.values()][0].details).outcome, "STARTED");
    return { id: "new-bank", ...data };
  } },
} } });

const { hashMcpToken } = require("../lib/mcp/auth.ts");
const { POST, GET, DELETE, OPTIONS } = require("../app/api/mcp/route.ts");

beforeEach((t) => {
  for (const key of ["NEXTAUTH_URL", "MCP_ALLOWED_ORIGINS", "NEXTAUTH_SECRET"]) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  process.env.NEXTAUTH_URL = origin;
  process.env.NEXTAUTH_SECRET = "mcp-transport-tests-confirmation-signing-key";
  delete process.env.MCP_ALLOWED_ORIGINS;
  record = {
    id: "token-one", name: "Test", workspaceId: "home", userId: "owner", scope: "READ",
    expiresAt: null, revokedAt: null, lastUsedAt: new Date(), workspace: { baseCurrency: "SGD" },
  };
  membership = { role: "OWNER" };
  queries = [];
  sequence = 0;
  rateLimitError = null;
  writeAudits.clear();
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

test("every discovered WRITE tool across all domains advertises optional explicit confirmation", async () => {
  record.scope = "WRITE";
  const listed = await rpc("tools/list");
  const writes = listed.body.result.tools.filter((tool) => tool.annotations.readOnlyHint === false);
  assert.ok(writes.length > 30);
  for (const name of [
    "create_transaction", "reverse_transaction", "create_credit_card", "update_card_alert_status",
    "create_investment_account", "update_cio_policy", "create_note", "upsert_frequent_flyer_account",
  ]) assert.ok(writes.some((tool) => tool.name === name), `Missing WRITE tool ${name}`);
  for (const tool of writes) {
    const confirmation = tool.inputSchema.properties.confirmation;
    assert.ok(confirmation, `${tool.name} must expose the shared confirmation input`);
    assert.deepEqual(new Set(confirmation.required), new Set(["token", "confirmed"]));
    assert.equal(confirmation.properties.token.type, "string");
    assert.equal(confirmation.properties.confirmed.const, true);
    assert.equal(confirmation.additionalProperties, false);
    assert.ok(!tool.inputSchema.required?.includes("confirmation"));
    assert.match(tool.description, /preview.*approval/i);
  }
  for (const tool of listed.body.result.tools.filter((item) => item.annotations.readOnlyHint === true)) {
    assert.equal(tool.inputSchema.properties.confirmation, undefined);
  }
});

const accountInput = { name: "Savings", startingCents: 2500 };
async function previewAccount() {
  record.scope = "WRITE";
  const result = await rpc("tools/call", { name: "create_account", arguments: accountInput });
  assert.equal(result.response.status, 200);
  assert.notEqual(result.body.result.isError, true);
  const receipt = JSON.parse(result.body.result.content[0].text);
  assert.equal(receipt.status, "PREVIEW");
  assert.equal(receipt.workspaceId, "home");
  assert.deepEqual(receipt.arguments, accountInput);
  assert.equal(writeAudits.size, 0);
  assert.equal(queries.filter(([kind]) => kind === "account:create").length, 0);
  return receipt;
}
function confirmAccount(receipt) {
  return rpc("tools/call", { name: "create_account", arguments: {
    ...accountInput, confirmation: { token: receipt.confirmationToken, confirmed: true },
  } });
}

test("separate HTTP requests preview then confirm one write and reject a replay", async () => {
  const receipt = await previewAccount();
  const result = await confirmAccount(receipt);
  assert.equal(result.response.status, 200);
  assert.notEqual(result.body.result.isError, true);
  assert.equal(JSON.parse(result.body.result.content[0].text).id, "new-bank");
  const writes = queries.filter(([kind]) => kind === "account:create");
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].workspaceId, "home");
  assert.equal(writes[0][1].startingCents, accountInput.startingCents);
  assert.equal(writes[0][1].confirmation, undefined);
  const replay = await confirmAccount(receipt);
  assert.equal(replay.body.result.isError, true);
  assert.match(replay.body.result.content[0].text, /already|used|repeat/i);
  assert.equal(queries.filter(([kind]) => kind === "account:create").length, 1);
  assert.equal(queries.filter(([kind]) => kind === "token").length, 3);
  assert.equal(queries.filter(([kind]) => kind === "member").length, 3);
});

for (const [label, invalidate, status, code] of [
  ["token revocation", () => { record.revokedAt = new Date(); }, 401, "TOKEN_REVOKED"],
  ["token expiration", () => { record.expiresAt = new Date(Date.now() - 1000); }, 401, "TOKEN_EXPIRED"],
  ["scope downgrade", () => { record.scope = "READ"; }, 200, null],
  ["role downgrade", () => { membership = { role: "VIEWER" }; }, 200, null],
  ["membership removal", () => { membership = null; }, 403, "MEMBERSHIP_REVOKED"],
]) {
  test(`confirmation rechecks ${label} after the preview without any write`, async () => {
    const receipt = await previewAccount();
    invalidate();
    const rejected = await confirmAccount(receipt);
    assert.equal(rejected.response.status, status);
    if (code) assert.equal(rejected.body.error.data.code, code);
    else assert.equal(rejected.body.result.isError, true);
    assert.equal(writeAudits.size, 0);
    assert.equal(queries.filter(([kind]) => kind === "account:create").length, 0);
  });
}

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

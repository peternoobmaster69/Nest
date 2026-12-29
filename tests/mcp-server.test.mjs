import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { NextRequest } from "next/server";

process.env.DATABASE_URL ??= "sqlserver://localhost:1433;database=mcp_test;user=test;password=test";

const {
  assertMcpWriteAccess,
  extractBearerToken,
  generateMcpToken,
  hashMcpToken,
} = await import("../lib/mcp/auth.ts");
const {
  MCP_TOKEN_PREFIX,
  McpAccessError,
  parseMcpDateInput,
  serializeMcpValue,
} = await import("../lib/mcp/contracts.ts");
const { createNestMcpServer } = await import("../lib/mcp/server.ts");
const { DELETE: mcpDelete, GET: mcpGet, OPTIONS: mcpOptions } = await import("../app/api/mcp/route.ts");
const { proxy } = await import("../proxy.ts");

function makeContext(overrides = {}) {
  return {
    tokenId: "tok_1",
    tokenName: "Test Token",
    workspaceId: "ws_1",
    userId: "user_1",
    role: "EDITOR",
    scope: "READ",
    canWrite: false,
    currency: "SGD",
    ...overrides,
  };
}

function listRegisteredToolNames(server) {
  return Object.keys(server._registeredTools ?? {});
}

test("generateMcpToken returns prefixed high-entropy token and matching sha256 hash", () => {
  const first = generateMcpToken();
  const second = generateMcpToken();
  assert.ok(first.rawToken.startsWith(MCP_TOKEN_PREFIX));
  assert.ok(first.rawToken.length >= 48);
  assert.equal(first.tokenPrefix, first.rawToken.slice(0, 16));
  assert.equal(first.tokenHash, hashMcpToken(first.rawToken));
  assert.notEqual(first.rawToken, second.rawToken);
  assert.notEqual(first.tokenHash, second.tokenHash);
});

test("extractBearerToken handles valid Bearer headers and rejects invalid ones", () => {
  assert.equal(
    extractBearerToken(new Request("https://example.test/api/mcp", { headers: { Authorization: "Bearer nest_mcp_abc123" } })),
    "nest_mcp_abc123",
  );
  assert.equal(
    extractBearerToken(new Request("https://example.test/api/mcp", { headers: { authorization: "bearer nest_mcp_xyz" } })),
    "nest_mcp_xyz",
  );
  assert.equal(extractBearerToken(new Request("https://example.test/api/mcp")), null);
  assert.equal(
    extractBearerToken(new Request("https://example.test/api/mcp", { headers: { Authorization: "Basic dXNlcjpwYXNz" } })),
    null,
  );
});

test("assertMcpWriteAccess enforces both token scope and live workspace role", () => {
  assert.throws(
    () => assertMcpWriteAccess(makeContext({ role: "OWNER", scope: "READ", canWrite: false })),
    (error) => error instanceof McpAccessError && error.status === 403 && error.code === "TOKEN_READ_ONLY",
  );
  assert.throws(
    () => assertMcpWriteAccess(makeContext({ role: "VIEWER", scope: "WRITE", canWrite: false })),
    (error) => error instanceof McpAccessError && error.status === 403 && error.code === "INSUFFICIENT_ROLE",
  );
  assert.doesNotThrow(() =>
    assertMcpWriteAccess(makeContext({ role: "EDITOR", scope: "WRITE", canWrite: true })),
  );
  assert.throws(
    () => assertMcpWriteAccess(makeContext({ role: "EDITOR", scope: "WRITE", canWrite: true }), "OWNER"),
    (error) => error instanceof McpAccessError && error.status === 403 && error.code === "INSUFFICIENT_ROLE",
  );
});

test("createNestMcpServer exposes read tools across all domains and hides write tools for read-only tokens", () => {
  const readServer = createNestMcpServer(makeContext({ scope: "READ", canWrite: false, role: "OWNER" }));
  const readTools = listRegisteredToolNames(readServer);

  const expectedReadTools = [
    "get_workspace_info",
    "list_collaborators",
    "list_audit_logs",
    "list_notifications",
    "list_account_types",
    "list_accounts",
    "list_budgets",
    "list_budget_templates",
    "get_monthly_budget_plan",
    "list_months",
    "list_transactions",
    "list_transaction_groups",
    "list_receivables",
    "list_credit_cards",
    "list_credit_card_transactions",
    "list_card_alerts",
    "list_gmail_integrations",
    "list_investments",
    "get_cio_data",
    "list_cio_strategy_reports",
    "get_cio_strategy_report",
    "list_rewards_overview",
    "list_mile_history",
    "list_notes",
    "list_salary_and_usd_entries",
    "list_ask_nest_history",
    "list_background_jobs",
    "get_financial_snapshot",
    "get_cio_overview",
    "get_cio_advisor_brief",
  ];
  for (const name of expectedReadTools) {
    assert.ok(readTools.includes(name), `Missing read tool: ${name}`);
  }
  assert.ok(!readTools.includes("create_transaction"), "Write tool must not be exposed on READ token");
  assert.ok(!readTools.includes("reverse_transaction"), "Destructive write tool must not be exposed on READ token");

  const writeServer = createNestMcpServer(makeContext({ scope: "WRITE", canWrite: true, role: "EDITOR" }));
  const writeTools = listRegisteredToolNames(writeServer);
  for (const name of [
    "create_transaction",
    "correct_transaction",
    "reverse_transaction",
    "create_credit_card",
    "update_card_alert_status",
    "create_receivable",
    "upsert_frequent_flyer_account",
    "upsert_hotel_reward_account",
    "create_note",
    "update_cio_profile",
    "update_cio_policy",
    "create_cio_planning_position",
    "create_cio_recurring_flow",
  ]) {
    assert.ok(writeTools.includes(name), `Missing write tool on WRITE+EDITOR server: ${name}`);
  }
});

test("parseMcpDateInput and serializeMcpValue validate dates and serialize prisma values", () => {
  assert.equal(parseMcpDateInput("2026-07-15").toISOString(), "2026-07-15T00:00:00.000Z");
  assert.throws(() => parseMcpDateInput("2026-02-30"), McpAccessError);
  const serialized = serializeMcpValue({
    when: new Date("2026-07-15T12:00:00.000Z"),
    big: 42n,
    nested: [{ ok: true }],
  });
  assert.deepEqual(serialized, {
    when: "2026-07-15T12:00:00.000Z",
    big: "42",
    nested: [{ ok: true }],
  });
});

test("/api/mcp route returns 405 for GET/DELETE and 204 for OPTIONS", async () => {
  const getRes = await mcpGet(new Request("https://nest.example/api/mcp"));
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get("Cache-Control"), "no-store");

  const delRes = await mcpDelete(new Request("https://nest.example/api/mcp", { method: "DELETE" }));
  assert.equal(delRes.status, 405);

  const optRes = await mcpOptions(new Request("https://nest.example/api/mcp", { method: "OPTIONS" }));
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get("Allow"), "POST, OPTIONS");
});

test("proxy exempts /api/mcp from cookie CSRF origin check while keeping CSRF on other APIs", () => {
  const mcpReq = new NextRequest("https://nest.example/api/mcp", {
    method: "POST",
    headers: { origin: "https://inspector.example" },
  });
  assert.notEqual(proxy(mcpReq).status, 403);

  const otherReq = new NextRequest("https://nest.example/api/transactions", {
    method: "POST",
    headers: { origin: "https://evil.example" },
  });
  assert.equal(proxy(otherReq).status, 403);
});

test("MCP auth and Gmail/workspace read tools never select sensitive secrets", async () => {
  const cardsSource = await readFile(new URL("../lib/mcp/tools/cards-and-alerts.ts", import.meta.url), "utf8");
  assert.doesNotMatch(cardsSource, /\baccessToken:\s*true/);
  assert.doesNotMatch(cardsSource, /\brefreshToken:\s*true/);

  const coreSource = await readFile(new URL("../lib/mcp/tools/core-finance.ts", import.meta.url), "utf8");
  assert.doesNotMatch(coreSource, /\bpublicNetWorthToken:\s*true/);
  assert.doesNotMatch(coreSource, /\btokenHash:\s*true/);
});

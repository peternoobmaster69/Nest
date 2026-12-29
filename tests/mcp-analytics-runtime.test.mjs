import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach, mock } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const calls = [];
let toolError;
mock.module("../lib/prisma.ts", { namedExports: { prisma: {} } });
mock.module("../lib/ai/ask-nest-tools.ts", { namedExports: {
  executeAskNestTool: async (name, args, context) => {
    calls.push({ name, args, context });
    if (toolError) throw toolError;
    return { output: { source: name, totalCents: 1250 } };
  },
} });
const require = createRequire(import.meta.url);
const { registerAnalyticsTools } = require("../lib/mcp/tools/analytics.ts");

beforeEach(() => { calls.length = 0; toolError = null; });

async function connect(t) {
  const server = new McpServer({ name: "analytics-test", version: "1.0.0" });
  registerAnalyticsTools(server, {
    workspaceId: "analytics-home", userId: "reader", tokenId: "read-token", tokenName: "Analytics client",
    currency: "USD", role: "VIEWER", scope: "READ", canWrite: false,
  });
  const client = new Client({ name: "analytics-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

async function invoke(client, name, args, expected) {
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  assert.deepEqual(JSON.parse(result.content[0].text), { source: name, totalCents: 1250 });
  const call = calls.at(-1);
  assert.equal(call.name, name);
  assert.deepEqual(call.args, expected);
  assert.equal(call.context.workspaceId, "analytics-home");
  assert.equal(call.context.userId, "reader");
  assert.equal(call.context.currency, "USD");
  assert.match(call.context.callId, /^mcp-[0-9a-f-]{36}$/);
}

const asOfTools = {
  get_cio_overview: "CIO Overview",
  get_cio_policy_status: "CIO Policy Status",
  get_cio_strategy_recommendations: "CIO Strategy Recommendations",
  get_cio_advisor_brief: "CIO Advisor Brief",
};

test("the shared CIO registration preserves tool metadata and forwards omitted, null, and explicit dates", async (t) => {
  const client = await connect(t);
  const { tools } = await client.listTools();
  for (const [name, title] of Object.entries(asOfTools)) {
    const tool = tools.find((entry) => entry.name === name);
    assert.equal(tool.title, title);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ["as_of_date"]);
    for (const args of [{}, { as_of_date: null }, { as_of_date: "2026-12-30" }]) {
      await invoke(client, name, args, { as_of_date: args.as_of_date ?? null });
    }
  }
  assert.equal(new Set(calls.map(({ context }) => context.callId)).size, calls.length);
});

const dateRange = { start_date: "2026-12-01", end_date: "2026-12-30" };
const filters = { account_name: "Daily bank", budget_name: "Groceries" };
const comparison = {
  period_a_start: "2026-11-01", period_a_end: "2026-11-30",
  period_b_start: "2026-12-01", period_b_end: "2026-12-30",
};
const cases = [
  ["get_financial_snapshot", {}, { start_date: null, end_date: null }, dateRange],
  ["compare_spending", comparison, { ...comparison, account_name: null, budget_name: null }, { ...comparison, ...filters }],
  ["get_spending_breakdown", { ...dateRange, granularity: "MONTH" }, { ...dateRange, granularity: "MONTH", account_name: null, budget_name: null }, { ...dateRange, granularity: "YEAR", ...filters }],
  ["explain_reconciliation", {}, { account_name: null }, { account_name: "Daily bank" }],
  ["get_card_obligations", {}, { before_date: null }, { before_date: "2026-12-30" }],
  ["get_budget_vs_actual", { year: 2026, month: 12 }, { year: 2026, month: 12, budget_name: null }, { year: 2026, month: 12, budget_name: "Groceries" }],
  ["get_top_spending_drivers", { ...dateRange, dimension: "SUB_ACCOUNT" }, { ...dateRange, dimension: "SUB_ACCOUNT", account_name: null, budget_name: null, limit: 10 }, { ...dateRange, dimension: "MERCHANT", ...filters, limit: 3 }],
  ["find_recurring_spend", dateRange, { ...dateRange, account_name: null, budget_name: null, min_occurrences: 2, limit: 10 }, { ...dateRange, ...filters, min_occurrences: 4, limit: 3 }],
  ["get_investment_summary", {}, { account_name: null, as_of_date: null }, { account_name: "Broker", as_of_date: "2026-12-30" }],
  ["run_cio_retirement_projection", {}, { as_of_date: null, annual_external_contribution_cents: null, target_retirement_age: null, target_retirement_date: null }, { as_of_date: "2026-12-30", annual_external_contribution_cents: 0, target_retirement_age: 60, target_retirement_date: "2040-01-01" }],
  ["plan_cio_new_money", { amount_cents: 10000 }, { amount_cents: 10000, as_of_date: null }, { amount_cents: 25000, as_of_date: "2026-12-30" }],
];

for (const [name, required, defaults, explicit] of cases) {
  test(`${name} forwards bounded arguments with documented defaults and preserves explicit values`, async (t) => {
    const client = await connect(t);
    await invoke(client, name, required, defaults);
    await invoke(client, name, explicit, explicit);
  });
}

test("analytics input cannot override token workspace context or invoke a tool with invalid bounds", async (t) => {
  const client = await connect(t);
  await invoke(client, "get_cio_overview", { workspaceId: "foreign-workspace", userId: "foreign-user" }, { as_of_date: null });
  const beforeInvalid = calls.length;
  for (const [name, args] of [
    ["get_cio_overview", { as_of_date: "not-a-date" }],
    ["get_top_spending_drivers", { ...dateRange, dimension: "MERCHANT", limit: 21 }],
    ["find_recurring_spend", { ...dateRange, min_occurrences: 1 }],
    ["plan_cio_new_money", { amount_cents: 0 }],
  ]) {
    assert.equal((await client.callTool({ name, arguments: args })).isError, true);
  }
  assert.equal(calls.length, beforeInvalid);
});

test("analytics failures become MCP tool errors without reporting a fabricated result", async (t) => {
  const client = await connect(t);
  toolError = new Error("Recorded financial data is unavailable");
  const result = await client.callTool({ name: "get_cio_policy_status", arguments: {} });
  assert.equal(result.isError, true);
  assert.deepEqual(JSON.parse(result.content[0].text), { error: "Recorded financial data is unavailable" });
  assert.equal(calls.length, 1);
});

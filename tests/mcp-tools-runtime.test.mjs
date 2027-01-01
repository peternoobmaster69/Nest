import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach, mock } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const require = createRequire(import.meta.url);
const calls = [];
let sessionLookups = 0;
const workspaceId = "workspace-one";
const otherWorkspaceId = "workspace-two";
const records = {
  financialAccount: [
    { id: "bank-one", workspaceId, kind: "BANK", isActive: true },
    { id: "bank-two", workspaceId: otherWorkspaceId, kind: "BANK", isActive: true },
    { id: "inactive-bank", workspaceId, kind: "BANK", isActive: false },
    { id: "investment", workspaceId, kind: "INVESTMENT", isActive: true },
  ],
  accountType: [
    { id: "type-one", workspaceId },
    { id: "type-two", workspaceId: otherWorkspaceId },
  ],
  note: [{ id: "note-one", workspaceId }],
  noteList: [
    { id: "list-one", workspaceId },
    { id: "list-two", workspaceId: otherWorkspaceId },
  ],
  budgetEnvelope: [
    { id: "budget-one", workspaceId, accountId: "bank-one", isActive: true },
    { id: "budget-two", workspaceId: otherWorkspaceId, accountId: "bank-two", isActive: true },
    { id: "wrong-bank-budget", workspaceId, accountId: "another-bank", isActive: true },
    { id: "inactive-budget", workspaceId, accountId: "bank-one", isActive: false },
  ],
  cardAlertStaging: [{ id: "alert-one", workspaceId }],
  transactionGroup: [
    { id: "group-one", workspaceId },
    { id: "group-two", workspaceId: otherWorkspaceId },
  ],
};

function delegate(model, method, handler) {
  return async (query) => {
    calls.push({ operation: `${model}.${method}`, query });
    return handler(query);
  };
}
const prisma = Object.fromEntries(Object.keys(records).map((model) => [model, {
  findFirst: delegate(model, "findFirst", ({ where }) => records[model].find((record) =>
    Object.entries(where).every(([field, value]) => record[field] === value)) ?? null),
  create: delegate(model, "create", ({ data }) => ({ id: "created-one", ...data })),
  update: delegate(model, "update", ({ where, data }) => ({ id: where.id, ...data })),
}]));
prisma.receivable = {
  create: delegate("receivable", "create", ({ data }) => ({ id: "receivable-one", ...data })),
};
prisma.workspaceMember = {
  findMany: delegate("workspaceMember", "findMany", () => [{ id: "member-one", workspaceId }]),
};
prisma.workspaceInvite = {
  findMany: delegate("workspaceInvite", "findMany", () => [{ id: "invite-one", invitedEmail: "pending@example.test" }]),
};
prisma.workspaceAuditLog = {
  findMany: delegate("workspaceAuditLog", "findMany", () => [{ id: "audit-one", details: "Owner-only audit details" }]),
  count: delegate("workspaceAuditLog", "count", () => 1),
  create: delegate("workspaceAuditLog", "create", ({ data }) => ({ ...data })),
  update: delegate("workspaceAuditLog", "update", ({ where, data }) => ({ id: where.id, ...data })),
};
mock.module("../lib/prisma.ts", { namedExports: { prisma } });
mock.module("../lib/server-session.ts", { namedExports: {
  getDatabaseReadyServerSession: async () => { sessionLookups += 1; return null; },
} });

const { registerCoreFinanceTools } = require("../lib/mcp/tools/core-finance.ts");
const { registerRewardsNotesLegacyTools } = require("../lib/mcp/tools/rewards-notes-legacy.ts");
const { registerCardsAndAlertsTools } = require("../lib/mcp/tools/cards-and-alerts.ts");

beforeEach((t) => {
  calls.length = 0;
  sessionLookups = 0;
  const previousSecret = process.env.NEXTAUTH_SECRET;
  process.env.NEXTAUTH_SECRET = "mcp-business-test-confirmation-secret-32-characters";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.NEXTAUTH_SECRET;
    else process.env.NEXTAUTH_SECRET = previousSecret;
  });
});

async function connect(t, { role = "EDITOR", scope = "WRITE" } = {}) {
  const context = {
    workspaceId, userId: "user-one", tokenId: "token-one", tokenName: "Test client",
    currency: "SGD", role, scope, canWrite: scope === "WRITE" && role !== "VIEWER",
  };
  const server = new McpServer({ name: "mcp-tools-test", version: "1.0.0" });
  registerCoreFinanceTools(server, context);
  registerRewardsNotesLegacyTools(server, context);
  registerCardsAndAlertsTools(server, context);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

function data(result) {
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}
function domainWrites() {
  return calls.filter(({ operation }) => !operation.startsWith("workspaceAuditLog.") && /\.(create|update)$/.test(operation));
}
function queryFor(operation) {
  return calls.find((call) => call.operation === operation)?.query;
}

async function previewThenConfirm(client, request) {
  const previousCalls = calls.length;
  const preview = data(await client.callTool(request));
  assert.equal(preview.status, "PREVIEW");
  assert.equal(preview.tool, request.name);
  assert.equal(calls.length, previousCalls, "Preview must not query or mutate domain data or create an audit attempt");
  return client.callTool({
    ...request,
    arguments: { ...request.arguments, confirmation: { token: preview.confirmationToken, confirmed: true } },
  });
}

for (const role of ["VIEWER", "EDITOR"]) {
  test(`${role} MCP clients cannot discover audit tools or read pending invitations`, async (t) => {
    const client = await connect(t, { role, scope: "READ" });
    const tools = await client.listTools();
    assert.ok(!tools.tools.some(({ name }) => name === "list_audit_logs"));
    const collaborators = data(await client.callTool({ name: "list_collaborators", arguments: {} }));
    assert.equal(collaborators.members.length, 1);
    assert.deepEqual(collaborators.pendingInvites, []);
    const auditResult = await client.callTool({ name: "list_audit_logs", arguments: {} });
    assert.equal(auditResult.isError, true);
    assert.ok(calls.every(({ operation }) => !operation.startsWith("workspaceInvite.") && !operation.startsWith("workspaceAuditLog.")));
  });
}

test("OWNER MCP clients can read workspace-scoped invitations and audit entries", async (t) => {
  const client = await connect(t, { role: "OWNER", scope: "READ" });
  assert.ok((await client.listTools()).tools.some(({ name }) => name === "list_audit_logs"));
  const collaborators = data(await client.callTool({ name: "list_collaborators", arguments: {} }));
  assert.equal(collaborators.pendingInvites[0].invitedEmail, "pending@example.test");
  const audit = data(await client.callTool({ name: "list_audit_logs", arguments: { action: "MEMBER_REMOVED", limit: 10 } }));
  assert.equal(audit.items[0].details, "Owner-only audit details");
  assert.deepEqual(queryFor("workspaceInvite.findMany").where, { workspaceId, status: "PENDING" });
  assert.deepEqual(queryFor("workspaceAuditLog.findMany").where, { workspaceId, action: "MEMBER_REMOVED" });
});

for (const name of ["create_account", "update_account"]) {
  test(`${name} rejects foreign account types without changing financial accounts`, async (t) => {
    const client = await connect(t);
    const result = await previewThenConfirm(client, { name, arguments: { id: "bank-one", name: "Daily bank", accountTypeId: "type-two" } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Account type not found in workspace/);
    assert.deepEqual(domainWrites(), []);
    assert.deepEqual(queryFor("accountType.findFirst").where, { id: "type-two", workspaceId });
  });

  test(`${name} accepts local account types and permits clearing the relationship`, async (t) => {
    const client = await connect(t);
    for (const accountTypeId of ["type-one", null]) {
      const account = data(await previewThenConfirm(client, { name, arguments: { id: "bank-one", name: "Daily bank", accountTypeId } }));
      assert.equal(account.accountTypeId, accountTypeId);
    }
    assert.equal(domainWrites().length, 2);
  });
}

test("update_note rejects foreign lists before changing the note", async (t) => {
  const client = await connect(t);
  const result = await previewThenConfirm(client, { name: "update_note", arguments: { id: "note-one", noteListId: "list-two" } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Note list not found in workspace/);
  assert.deepEqual(queryFor("noteList.findFirst").where, { id: "list-two", workspaceId });
  assert.deepEqual(domainWrites(), []);
});

test("update_note accepts a local list, a cleared list, and a title-only change", async (t) => {
  const client = await connect(t);
  for (const patch of [{ noteListId: "list-one" }, { noteListId: null }, { title: "Updated title" }]) {
    const updated = data(await previewThenConfirm(client, { name: "update_note", arguments: { id: "note-one", ...patch } }));
    for (const [key, value] of Object.entries(patch)) assert.equal(updated[key], value);
  }
  assert.equal(domainWrites().length, 3);
  assert.equal(calls.filter(({ operation }) => operation === "noteList.findFirst").length, 1);
});

const receivableInput = { title: "Dinner reimbursement", amountCents: 1250, date: "2026-12-29" };

test("bearer-only receivable creation accepts a local active bank and its active budget without a browser session", async (t) => {
  const client = await connect(t);
  const created = data(await previewThenConfirm(client, { name: "create_receivable", arguments: { ...receivableInput, accountId: "bank-one", budgetId: "budget-one" } }));
  assert.equal(created.workspaceId, workspaceId);
  assert.equal(created.accountId, "bank-one");
  assert.equal(created.budgetId, "budget-one");
  assert.equal(created.sourceWorkspaceId, workspaceId);
  assert.equal(created.sourceAccountId, "bank-one");
  assert.equal(created.sourceBudgetId, "budget-one");
  assert.deepEqual(queryFor("financialAccount.findFirst").where, { id: "bank-one", workspaceId, kind: "BANK", isActive: true });
  assert.deepEqual(queryFor("budgetEnvelope.findFirst").where, { id: "budget-one", workspaceId, accountId: "bank-one", isActive: true });
  assert.equal(sessionLookups, 0);
});

test("receivables may omit a source account without attaching stray source identifiers", async (t) => {
  const client = await connect(t);
  const created = data(await previewThenConfirm(client, { name: "create_receivable", arguments: receivableInput }));
  for (const key of ["accountId", "budgetId", "sourceWorkspaceId", "sourceAccountId", "sourceBudgetId"]) assert.equal(created[key], null);
  assert.equal(sessionLookups, 0);
});

for (const [label, source] of [
  ["foreign bank", { accountId: "bank-two" }],
  ["inactive bank", { accountId: "inactive-bank" }],
  ["non-bank account", { accountId: "investment" }],
  ["foreign budget", { accountId: "bank-one", budgetId: "budget-two" }],
  ["budget belonging to another bank", { accountId: "bank-one", budgetId: "wrong-bank-budget" }],
  ["inactive budget", { accountId: "bank-one", budgetId: "inactive-budget" }],
  ["budget without a bank", { budgetId: "budget-one" }],
]) {
  test(`receivable creation rejects a ${label} before changing receivables`, async (t) => {
    const client = await connect(t);
    const result = await previewThenConfirm(client, { name: "create_receivable", arguments: { ...receivableInput, ...source } });
    assert.equal(result.isError, true);
    assert.deepEqual(domainWrites(), []);
    assert.equal(sessionLookups, 0);
  });
}

test("card alert updates accept only statuses supported by the database", async (t) => {
  const client = await connect(t);
  const ignored = await client.callTool({ name: "update_card_alert_status", arguments: { id: "alert-one", parseStatus: "IGNORED" } });
  assert.equal(ignored.isError, true);
  assert.deepEqual(calls, []);
  for (const parseStatus of ["PENDING", "PARSED", "PROCESSING", "PROCESSED", "DUPLICATE", "FAILED"]) {
    const updated = data(await previewThenConfirm(client, { name: "update_card_alert_status", arguments: { id: "alert-one", parseStatus } }));
    assert.equal(updated.parseStatus, parseStatus);
  }
});

for (const [name, parentField, localId, foreignId, model] of [
  ["create_budget", "accountId", "bank-one", "bank-two", "financialAccount"],
  ["create_transaction_group", "budgetId", "budget-one", "budget-two", "budgetEnvelope"],
]) {
  test(`${name} uses the shared workspace reference check before accepting its parent`, async (t) => {
    const client = await connect(t);
    const rejected = await previewThenConfirm(client, { name, arguments: { [parentField]: foreignId, name: "Travel" } });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /not found in workspace/);
    assert.deepEqual(domainWrites(), []);
    assert.deepEqual(queryFor(`${model}.findFirst`).where, { id: foreignId, workspaceId });
    const created = data(await previewThenConfirm(client, { name, arguments: { [parentField]: localId, name: " Travel " } }));
    assert.equal(created.workspaceId, workspaceId);
    assert.equal(created[parentField], localId);
    assert.equal(created.name, "Travel");
    assert.equal(created.icon, null);
    if (name === "create_budget") {
      assert.equal(created.targetCents, 0);
      assert.equal(created.availableCents, 0);
      assert.equal(created.isSavings, false);
      assert.equal(created.createdById, "user-one");
    }
  });
}

test("budget creation preserves explicit planning values after workspace validation", async (t) => {
  const client = await connect(t);
  const created = data(await previewThenConfirm(client, { name: "create_budget", arguments: {
    accountId: "bank-one", name: "Travel", icon: "plane", targetCents: 4000, availableCents: 1200, isSavings: true,
  } }));
  assert.equal(created.icon, "plane");
  assert.equal(created.targetCents, 4000);
  assert.equal(created.availableCents, 1200);
  assert.equal(created.isSavings, true);
});

for (const [name, localId, foreignId] of [
  ["update_budget", "budget-one", "budget-two"],
  ["update_transaction_group", "group-one", "group-two"],
]) {
  test(`${name} preserves partial name/icon updates and refuses foreign records`, async (t) => {
    const client = await connect(t);
    const foreign = await previewThenConfirm(client, { name, arguments: { id: foreignId, name: "Changed" } });
    assert.equal(foreign.isError, true);
    assert.deepEqual(domainWrites(), []);
    const renamed = data(await previewThenConfirm(client, { name, arguments: { id: localId, name: " New name " } }));
    assert.equal(renamed.name, "New name");
    assert.equal(Object.hasOwn(renamed, "icon"), false);
    const cleared = data(await previewThenConfirm(client, { name, arguments: { id: localId, icon: null } }));
    assert.equal(cleared.icon, null);
    assert.equal(Object.hasOwn(cleared, "name"), false);
  });
}

test("shared finance name/icon schemas reject invalid changes before querying the database", async (t) => {
  const client = await connect(t);
  for (const [name, args] of [
    ["create_budget", { accountId: "bank-one", name: " " }],
    ["create_transaction_group", { budgetId: "budget-one", name: "x".repeat(121) }],
    ["update_budget", { id: "budget-one", icon: "x".repeat(33) }],
    ["update_transaction_group", { id: "group-one", name: " " }],
  ]) {
    assert.equal((await client.callTool({ name, arguments: args })).isError, true);
  }
  assert.deepEqual(calls, []);
});

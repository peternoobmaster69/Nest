import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach, mock } from "node:test";
import { Prisma } from "@prisma/client";

const require = createRequire(import.meta.url);
const calls = [];
const rows = new Map();
const logs = [];
let startError;
let finishError;
let mutations;

mock.module("../lib/prisma.ts", { namedExports: { prisma: {
  workspaceAuditLog: {
    async create({ data, select }) {
      calls.push({ operation: "audit:start", data, select });
      if (startError) throw startError;
      assert.match(data.id, /^mcp-confirm-[a-f\d]{64}$/);
      if (rows.has(data.id)) {
        throw new Prisma.PrismaClientKnownRequestError("Unique audit ID", {
          code: "P2002", clientVersion: "test", meta: { target: ["id"] },
        });
      }
      rows.set(data.id, { ...data });
      return { id: data.id };
    },
    async update({ where, data }) {
      calls.push({ operation: "audit:finish", where, data });
      if (finishError) throw finishError;
      assert.ok(rows.has(where.id));
      rows.set(where.id, { ...rows.get(where.id), ...data });
      return rows.get(where.id);
    },
  },
} } });
mock.module("../lib/observability/logger.ts", { namedExports: {
  logEvent: (...args) => logs.push(args),
} });

const { registerWriteTool } = require("../lib/mcp/tools/register.ts");
const { McpAccessError } = require("../lib/mcp/contracts.ts");
const context = {
  tokenId: "token_1", tokenName: "Desktop", workspaceId: "workspace_1", userId: "user_1",
  role: "EDITOR", scope: "WRITE", canWrite: true, currency: "SGD",
};

function tool(handler, ctx = context) {
  const handlers = new Map();
  registerWriteTool({ registerTool: (name, _config, callback) => handlers.set(name, callback) }, ctx, {
    name: "create_example", title: "Create Example", description: "An audited mutation.", inputSchema: {},
    handler: async (args) => {
      calls.push({ operation: "mutation", args });
      return handler(args);
    },
  });
  return handlers.get("create_example");
}

function successfulMutation() {
  mutations++;
  return { data: { id: "record_1", amountCents: 1200 }, targetId: "record_1", summary: "Created example" };
}

function storedAudit() {
  assert.equal(rows.size, 1);
  return rows.values().next().value;
}

function storedOutcome() {
  return JSON.parse(storedAudit().details);
}

async function previewThenConfirm(callback, args = {}) {
  const previousCalls = calls.length;
  const response = await callback(args);
  assert.equal(response.isError, undefined);
  const preview = JSON.parse(response.content[0].text);
  assert.equal(preview.status, "PREVIEW");
  assert.equal(calls.length, previousCalls, "Preview must not attempt an audit or invoke the mutation");
  assert.equal(rows.size, 0);
  assert.equal(mutations, 0);
  return callback({ ...args, confirmation: { token: preview.confirmationToken, confirmed: true } });
}

beforeEach((t) => {
  calls.length = 0;
  rows.clear();
  logs.length = 0;
  mutations = 0;
  startError = null;
  finishError = null;
  const previousSecret = process.env.NEXTAUTH_SECRET;
  process.env.NEXTAUTH_SECRET = "mcp-audit-test-confirmation-secret-32-characters";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.NEXTAUTH_SECRET;
    else process.env.NEXTAUTH_SECRET = previousSecret;
  });
});

test("audit unavailability prevents the mutation and returns a controlled failure", async () => {
  startError = new Error("private database connection details");
  const response = await previewThenConfirm(tool(successfulMutation));
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /No changes were made/);
  assert.doesNotMatch(response.content[0].text, /private database/);
  assert.equal(mutations, 0);
  assert.equal(rows.size, 0);
  assert.deepEqual(calls.map(({ operation }) => operation), ["audit:start"]);
  assert.equal(logs[0][1], "mcp.audit.start_failed");
});

test("an audit attempt is durable before mutation and records its successful outcome", async () => {
  const response = await previewThenConfirm(tool(() => {
    assert.equal(storedOutcome().outcome, "STARTED");
    return successfulMutation();
  }));
  assert.equal(response.isError, undefined);
  assert.equal(response.content.length, 1);
  assert.deepEqual(JSON.parse(response.content[0].text), { id: "record_1", amountCents: 1200 });
  assert.equal(mutations, 1);
  assert.deepEqual(calls.map(({ operation }) => operation), ["audit:start", "mutation", "audit:finish"]);
  assert.deepEqual(calls[0].select, { id: true });
  assert.equal(storedAudit().workspaceId, context.workspaceId);
  assert.equal(storedAudit().actorUserId, context.userId);
  assert.equal(storedAudit().action, "MCP_TOOL_WRITE");
  const details = storedOutcome();
  assert.equal(details.outcome, "SUCCEEDED");
  assert.equal(details.targetId, "record_1");
  assert.equal(details.summary, "Created example");
  assert.equal(details.tokenId, "token_1");
  assert.ok(Number.isFinite(Date.parse(details.completedAt)));
  assert.deepEqual(logs, []);
});

test("a failed tool is audited as FAILED without claiming rollback or success", async () => {
  const response = await previewThenConfirm(tool(() => { throw new McpAccessError(400, "Invalid account", "INVALID_ACCOUNT"); }));
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /Invalid account/);
  assert.equal(storedOutcome().outcome, "FAILED");
  assert.equal(storedOutcome().errorCode, "INVALID_ACCOUNT");
  assert.equal(storedOutcome().targetId, undefined);
  assert.equal(mutations, 0);
  assert.deepEqual(logs, []);
});

test("completion audit failure retains STARTED and preserves successful mutation data without inviting retry", async () => {
  finishError = new Error("completion write unavailable");
  const response = await previewThenConfirm(tool(successfulMutation));
  assert.equal(response.isError, undefined);
  assert.equal(mutations, 1);
  assert.deepEqual(JSON.parse(response.content[0].text), { id: "record_1", amountCents: 1200 });
  const warning = JSON.parse(response.content[1].text);
  assert.match(warning.warning, /mutation completed/);
  assert.match(warning.warning, /Do not repeat/);
  assert.equal(warning.auditLogId, storedAudit().id);
  assert.equal(storedOutcome().outcome, "STARTED");
  assert.equal(storedOutcome().completedAt, undefined);
  assert.equal(logs[0][1], "mcp.audit.finish_failed");
  assert.equal(logs[0][2].outcome, "SUCCEEDED");
  assert.equal(logs[0][2].auditLogId, storedAudit().id);
});

test("handler and completion audit failures preserve the handler error and disclose unknown audit outcome", async () => {
  finishError = new Error("completion write unavailable");
  const response = await previewThenConfirm(tool(() => { throw new Error("Tool could not finish"); }));
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /Tool could not finish/);
  assert.match(response.content[1].text, /current data before retrying/);
  assert.equal(storedOutcome().outcome, "STARTED");
  assert.equal(logs[0][2].outcome, "FAILED");
});

test("authorization rejection occurs before audit creation or mutation", async () => {
  const response = await tool(successfulMutation, { ...context, role: "VIEWER" })({});
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /EDITOR workspace access/);
  assert.equal(mutations, 0);
  assert.deepEqual(calls, []);
});

test("escaped long audit text remains valid JSON within the database column limit", async () => {
  const response = await previewThenConfirm(tool(() => ({
    ...successfulMutation(),
    summary: '\n"\\'.repeat(900),
  }), { ...context, tokenName: '\n"\\'.repeat(40) }));
  assert.equal(response.isError, undefined);
  for (const { data } of calls.filter(({ operation }) => operation.startsWith("audit:"))) {
    assert.ok(data.details.length <= 1000);
    const details = JSON.parse(data.details);
    assert.equal(details.tool, "create_example");
    assert.equal(details.tokenId, context.tokenId);
  }
  assert.equal(storedOutcome().outcome, "SUCCEEDED");
});

test("result formatting failure after mutation returns completed status instead of a retryable error", async () => {
  const response = await previewThenConfirm(tool(() => {
    mutations++;
    const data = {};
    data.self = data;
    return { data, targetId: "record_1" };
  }));
  assert.equal(response.isError, undefined);
  assert.equal(mutations, 1);
  const result = JSON.parse(response.content[0].text);
  assert.equal(result.completed, true);
  assert.equal(result.targetId, "record_1");
  assert.match(result.warning, /Do not repeat/);
  assert.equal(storedOutcome().outcome, "SUCCEEDED");
  assert.equal(logs[0][1], "mcp.write.result_serialization_failed");
});

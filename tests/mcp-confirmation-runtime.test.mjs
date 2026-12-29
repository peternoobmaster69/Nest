import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import test, { beforeEach, mock } from "node:test";
import { Prisma } from "@prisma/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

const require = createRequire(import.meta.url);
const auditRows = new Map();
const operations = [];
const mutations = [];
let mutationHook, auditStartError, auditFinishError;
const signingSecret = "mcp-confirmation-tests-use-a-private-signing-key";
const now = Date.parse("2026-12-30T04:00:00.000Z");

mock.module("../lib/prisma.ts", { namedExports: { prisma: {
  workspaceAuditLog: {
    async create({ data }) {
      operations.push("audit:start");
      if (auditStartError) throw auditStartError;
      if (auditRows.has(data.id)) {
        throw new Prisma.PrismaClientKnownRequestError("Unique audit id", {
          code: "P2002", clientVersion: "test", meta: { target: ["id"] },
        });
      }
      assert.match(data.id, /^mcp-confirm-[a-f\d]{64}$/);
      auditRows.set(data.id, structuredClone(data));
      return { id: data.id };
    },
    async update({ where, data }) {
      operations.push("audit:finish");
      if (auditFinishError) throw auditFinishError;
      assert.ok(auditRows.has(where.id));
      Object.assign(auditRows.get(where.id), data);
      return auditRows.get(where.id);
    },
  },
} } });
mock.module("../lib/observability/logger.ts", { namedExports: { logEvent: () => {} } });
const { registerWriteTool } = require("../lib/mcp/tools/register.ts");
const { verifyMcpWriteConfirmation } = require("../lib/mcp/confirmation.ts");

const context = {
  workspaceId: "home", userId: "editor", tokenId: "desktop-token", tokenName: "Desktop",
  currency: "SGD", role: "EDITOR", scope: "WRITE", canWrite: true,
};
const input = {
  name: "Coffee", amountCents: 1250, taxable: false,
  metadata: { tags: ["personal", "reviewed"], options: { flag: false, value: 0 } },
};

beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const key of ["NEXTAUTH_SECRET", "AUTH_SECRET"]) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  process.env.NEXTAUTH_SECRET = signingSecret;
  delete process.env.AUTH_SECRET;
  auditRows.clear();
  operations.length = mutations.length = 0;
  auditStartError = auditFinishError = null;
  mutationHook = async (args) => ({ data: { id: "created", input: args }, targetId: "created" });
});

async function connect(t, overrides = {}) {
  const ctx = { ...context, ...overrides };
  const server = new McpServer({ name: "confirmation-tests", version: "1.0.0" });
  for (const name of ["create_example", "replace_example"]) {
    registerWriteTool(server, ctx, {
      name, title: "Change Example", description: "Change a financial example using integer cents.",
      destructive: name === "replace_example",
      inputSchema: {
        name: z.string().trim().min(1), amountCents: z.number().int().positive(),
        taxable: z.boolean().default(false),
        metadata: z.object({
          tags: z.array(z.string()), options: z.object({ flag: z.boolean(), value: z.number() }),
          memo: z.string().nullable().optional(),
        }).optional(),
      },
      handler: async (args) => {
        operations.push("mutation");
        mutations.push(structuredClone(args));
        assert.ok([...auditRows.values()].some((row) => JSON.parse(row.details).outcome === "STARTED"));
        return mutationHook(args);
      },
    });
  }
  const client = new Client({ name: "confirmation-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

function payload(result) {
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}
async function preview(client, args = input, tool = "create_example") {
  const value = payload(await client.callTool({ name: tool, arguments: args }));
  assert.equal(value.status, "PREVIEW");
  return value;
}
function confirm(client, receipt, args = receipt.arguments, tool = receipt.tool) {
  return client.callTool({ name: tool, arguments: {
    ...args, confirmation: { token: receipt.confirmationToken, confirmed: true },
  } });
}
function denied(result, pattern = /confirm|preview|receipt|expired|match|invalid/i) {
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, pattern);
}
function assertNoExecution() {
  assert.deepEqual(mutations, []);
  assert.deepEqual(operations, []);
  assert.equal(auditRows.size, 0);
}

test("a WRITE call returns a complete normalized preview without invoking the handler or audit storage", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client, { ...input, name: " Coffee ", taxable: undefined });
  assert.equal(receipt.tool, "create_example");
  assert.equal(receipt.title, "Change Example");
  assert.match(receipt.description, /integer cents/);
  assert.equal(receipt.workspaceId, context.workspaceId);
  assert.equal(receipt.currency, "SGD");
  assert.equal(receipt.destructive, false);
  assert.deepEqual(receipt.arguments, input);
  assert.ok(receipt.confirmationToken.length > 64);
  assert.equal(Date.parse(receipt.expiresAt), now + 10 * 60_000);
  assert.match(receipt.instructions, /confirm|approval/i);
  assertNoExecution();
  const replacement = await preview(client, input, "replace_example");
  assert.equal(replacement.destructive, true);
  assert.notEqual(replacement.confirmationToken, receipt.confirmationToken);
  assertNoExecution();
});

test("confirmation executes only the previewed normalized arguments after a durable audit claim", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  const result = payload(await confirm(client, receipt));
  assert.deepEqual(result, { id: "created", input });
  assert.deepEqual(mutations, [input]);
  assert.deepEqual(operations, ["audit:start", "mutation", "audit:finish"]);
  const audit = [...auditRows.values()][0];
  assert.equal(audit.workspaceId, context.workspaceId);
  assert.equal(audit.actorUserId, context.userId);
  assert.equal(audit.action, "MCP_TOOL_WRITE");
  assert.equal(JSON.parse(audit.details).outcome, "SUCCEEDED");
  assert.equal(mutations[0].confirmation, undefined);
});

test("canonical input matching tolerates object key order and normalization while preserving array order", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  const reordered = {
    metadata: { options: { value: 0, flag: false }, tags: ["personal", "reviewed"] },
    amountCents: 1250, name: " Coffee ",
  };
  payload(await confirm(client, receipt, reordered));
  assert.deepEqual(mutations, [input]);
});

for (const [label, change] of [
  ["amount", { ...input, amountCents: 1251 }],
  ["target name", { ...input, name: "Another record" }],
  ["nested field", { ...input, metadata: { ...input.metadata, options: { flag: true, value: 0 } } }],
  ["array order", { ...input, metadata: { ...input.metadata, tags: ["reviewed", "personal"] } }],
  ["explicit null", { ...input, metadata: { ...input.metadata, memo: null } }],
]) {
  test(`confirmation rejects a changed ${label} without consuming the valid receipt`, async (t) => {
    const client = await connect(t);
    const receipt = await preview(client);
    denied(await confirm(client, receipt, change));
    assertNoExecution();
    payload(await confirm(client, receipt));
    assert.equal(mutations.length, 1);
  });
}

for (const [field, value] of [
  ["tokenId", "another-token"], ["userId", "another-user"],
  ["workspaceId", "another-workspace"], ["currency", "USD"],
]) {
  test(`confirmation receipts cannot move to a different ${field}`, async (t) => {
    const original = await connect(t);
    const receipt = await preview(original);
    const different = await connect(t, { [field]: value });
    denied(await confirm(different, receipt));
    assertNoExecution();
    payload(await confirm(original, receipt));
  });
}

test("confirmation receipts cannot authorize a different write tool", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  denied(await confirm(client, receipt, input, "replace_example"));
  assertNoExecution();
});

test("a preview can be confirmed through a new server instance and can never be replayed", async (t) => {
  const first = await connect(t);
  const receipt = await preview(first);
  const second = await connect(t);
  payload(await confirm(second, receipt));
  denied(await confirm(first, receipt), /already|used|repeat/i);
  assert.equal(mutations.length, 1);
  assert.equal(auditRows.size, 1);
});

test("concurrent confirmations share the database claim and execute only once", async (t) => {
  const first = await connect(t);
  const second = await connect(t);
  const receipt = await preview(first);
  const results = await Promise.all([confirm(first, receipt), confirm(second, receipt)]);
  assert.equal(results.filter((result) => result.isError === true).length, 1);
  assert.equal(results.filter((result) => result.isError !== true).length, 1);
  assert.equal(mutations.length, 1);
  assert.equal(auditRows.size, 1);
});

test("a handler failure consumes its receipt and cannot be replayed as an accidental retry", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  mutationHook = async () => { throw new Error("Domain validation failed"); };
  denied(await confirm(client, receipt), /Domain validation failed/);
  denied(await confirm(client, receipt), /already|used|repeat/i);
  assert.equal(mutations.length, 1);
  assert.equal(JSON.parse([...auditRows.values()][0].details).outcome, "FAILED");
});

test("audit claim failure blocks the mutation without consuming an unused receipt", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  auditStartError = new Error("Private connection details");
  denied(await confirm(client, receipt), /No changes were made/);
  assert.equal(mutations.length, 0);
  assert.equal(auditRows.size, 0);
  auditStartError = null;
  payload(await confirm(client, receipt));
  assert.equal(mutations.length, 1);
});

test("an uncertain completion audit leaves the receipt consumed and the successful write visible", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  auditFinishError = new Error("Audit update unavailable");
  const result = await confirm(client, receipt);
  assert.deepEqual(payload(result), { id: "created", input });
  assert.match(result.content[1].text, /Do not repeat/);
  denied(await confirm(client, receipt), /already|used|repeat/i);
  assert.equal(mutations.length, 1);
  assert.equal(JSON.parse([...auditRows.values()][0].details).outcome, "STARTED");
});

test("confirmation expires exactly at its deadline without any audit or domain writes", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  t.mock.timers.setTime(Date.parse(receipt.expiresAt));
  denied(await confirm(client, receipt), /expired/i);
  assertNoExecution();
});

test("forged and altered receipts cannot authorize writes", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  const altered = `${receipt.confirmationToken[0] === "A" ? "B" : "A"}${receipt.confirmationToken.slice(1)}`;
  for (const token of ["invented-confirmation-receipt", altered, `${receipt.confirmationToken}.extra`, "x".repeat(5000)]) {
    denied(await confirm(client, { ...receipt, confirmationToken: token }));
    assertNoExecution();
  }
});

test("confirmation rejects noncanonical signature encodings even when they decode to the same bytes", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  const [body, signature] = receipt.confirmationToken.split(".");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = alphabet.indexOf(signature.at(-1));
  const noncanonical = `${signature.slice(0, -1)}${alphabet[last + 1]}`;
  assert.deepEqual(Buffer.from(noncanonical, "base64url"), Buffer.from(signature, "base64url"));
  denied(await confirm(client, { ...receipt, confirmationToken: `${body}.${noncanonical}` }));
  assertNoExecution();
});

function signedToken(json, domain = "nest:mcp-write-confirmation:v1\0") {
  const encoded = Buffer.from(json).toString("base64url");
  const signature = createHmac("sha256", signingSecret).update(domain).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

test("verification fails closed on malformed authenticated payloads or signatures for another purpose", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  const originalJson = Buffer.from(receipt.confirmationToken.split(".")[0], "base64url").toString();
  const original = JSON.parse(originalJson);
  for (const json of [
    "{", "null", "[]", "{}",
    JSON.stringify({ ...original, version: 2 }),
    JSON.stringify({ ...original, nonce: "" }),
    JSON.stringify({ ...original, expiresAt: 1.5 }),
    JSON.stringify({ ...original, binding: "invalid" }),
    JSON.stringify({ ...original, bypass: true }),
  ]) {
    denied(await confirm(client, { ...receipt, confirmationToken: signedToken(json) }));
    assertNoExecution();
  }
  denied(await confirm(client, { ...receipt, confirmationToken: signedToken(originalJson, "different-purpose\0") }));
  assertNoExecution();
  assert.throws(() => verifyMcpWriteConfirmation(context, receipt.tool, input, "x".repeat(1025)), /Invalid MCP confirmation/);
});

test("confirmation requires an explicit true flag and an intact receipt", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  for (const confirmation of [
    null, {}, { confirmed: false, token: receipt.confirmationToken },
    { confirmed: true }, { token: receipt.confirmationToken },
    { confirmed: "true", token: receipt.confirmationToken },
    { confirmed: true, token: receipt.confirmationToken, bypass: true },
  ]) {
    const result = await client.callTool({ name: receipt.tool, arguments: { ...input, confirmation } });
    assert.equal(result.isError, true);
    assertNoExecution();
  }
});

test("missing or short signing secrets fail closed and AUTH_SECRET is supported", async (t) => {
  const client = await connect(t);
  for (const secret of [undefined, "too-short"]) {
    if (secret === undefined) delete process.env.NEXTAUTH_SECRET;
    else process.env.NEXTAUTH_SECRET = secret;
    denied(await client.callTool({ name: "create_example", arguments: input }), /configuration|secret|unavailable/i);
    assertNoExecution();
  }
  delete process.env.NEXTAUTH_SECRET;
  process.env.AUTH_SECRET = signingSecret;
  payload(await confirm(client, await preview(client)));
});

test("signing secret rotation invalidates outstanding confirmations", async (t) => {
  const client = await connect(t);
  const receipt = await preview(client);
  process.env.NEXTAUTH_SECRET = `${signingSecret}-rotated`;
  denied(await confirm(client, receipt));
  assertNoExecution();
  const fresh = await preview(client);
  payload(await confirm(client, fresh));
});

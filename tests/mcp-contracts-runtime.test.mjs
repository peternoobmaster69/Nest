import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import {
  McpAccessError, mcpErrorResult, mcpJsonResult, parseMcpDateInput, serializeMcpValue,
} from "../lib/mcp/contracts.ts";

test("MCP errors preserve explicit error messages and give non-error failures a stable fallback", () => {
  for (const error of [new Error("Connection unavailable"), new McpAccessError(404, "Account not found")]) {
    assert.deepEqual(mcpErrorResult(error), {
      isError: true, content: [{ type: "text", text: JSON.stringify({ error: error.message }) }],
    });
  }
  for (const error of [null, "private unexpected value", { message: "untrusted object" }]) {
    assert.equal(JSON.parse(mcpErrorResult(error).content[0].text).error, "Unexpected error executing MCP tool.");
  }
});

test("MCP serialization preserves decimal precision and handles nullable nested Prisma data", () => {
  const input = {
    amount: new Prisma.Decimal("123456789.0123456789"),
    at: new Date("2026-12-30T04:05:06.000Z"),
    id: 12345678901234567890n,
    values: [null, false, 0, "", { omitted: undefined }],
  };
  const result = JSON.parse(mcpJsonResult(input).content[0].text);
  assert.deepEqual(result, {
    amount: "123456789.0123456789", at: "2026-12-30T04:05:06.000Z", id: "12345678901234567890",
    values: [null, false, 0, "", {}],
  });
  const ordinary = { toNumber: () => 5, e: 0, s: 1 };
  const serialized = serializeMcpValue(ordinary);
  assert.equal(typeof serialized, "object");
  assert.equal(serialized.toNumber, ordinary.toNumber);
});

test("MCP dates accept timestamps and leap days while rejecting invalid input with its field label", () => {
  assert.equal(parseMcpDateInput("2028-02-29").toISOString(), "2028-02-29T00:00:00.000Z");
  assert.equal(parseMcpDateInput("2026-12-30T04:05:06.000Z").toISOString(), "2026-12-30T04:05:06.000Z");
  assert.throws(() => parseMcpDateInput("invalid", "postedAt"), /Invalid postedAt: invalid/);
  assert.throws(() => parseMcpDateInput("2026-02-29", "postedAt"), /Invalid calendar postedAt/);
});

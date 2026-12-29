import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { McpAccessError, serializeMcpValue, type McpAuthContext } from "./contracts";

export const MCP_WRITE_CONFIRMATION_TTL_MS = 10 * 60 * 1000;

export const McpWriteConfirmationSchema = z.object({
  token: z.string().min(1).max(1024),
  confirmed: z.literal(true),
}).strict().describe("Only supply this after showing the preview to the user and receiving explicit approval for those exact changes.");

const ReceiptSchema = z.object({
  version: z.literal(1),
  nonce: z.string().regex(/^[0-9a-f]{64}$/),
  expiresAt: z.number().int().positive(),
  binding: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

type PreviewSpec = {
  name: string;
  title: string;
  description: string;
  destructive?: boolean;
};

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    // Receipt hashes use ordinal key order, independent of a server's locale.
    const keys = Object.keys(record).sort((left, right) => left < right ? -1 : Number(left > right));
    return Object.fromEntries(keys.map((key) => [key, canonicalValue(record[key])]));
  }
  return value;
}

function requestBinding(ctx: McpAuthContext, tool: string, args: Record<string, unknown>) {
  return createHash("sha256").update(JSON.stringify([
    ctx.tokenId, ctx.userId, ctx.workspaceId, ctx.currency, tool,
    canonicalValue(serializeMcpValue(args)),
  ])).digest("hex");
}

function signReceipt(payload: string) {
  const secret = process.env.NEXTAUTH_SECRET || process.env.AUTH_SECRET;
  if (!secret || secret.trim().length < 32) {
    throw new McpAccessError(503, "MCP write confirmation is unavailable. Configure a strong authentication secret before enabling writes.", "CONFIRMATION_UNAVAILABLE");
  }
  return createHmac("sha256", secret).update("nest:mcp-write-confirmation:v1\0").update(payload).digest();
}

function invalidConfirmation(): never {
  throw new McpAccessError(400, "Invalid MCP confirmation or changed request. Request a new preview and obtain approval for it.", "INVALID_CONFIRMATION");
}

export function createMcpWritePreview(ctx: McpAuthContext, spec: PreviewSpec, args: Record<string, unknown>) {
  const expiresAt = Date.now() + MCP_WRITE_CONFIRMATION_TTL_MS;
  const payload = Buffer.from(JSON.stringify({
    version: 1,
    nonce: randomBytes(32).toString("hex"),
    expiresAt,
    binding: requestBinding(ctx, spec.name, args),
  })).toString("base64url");
  const signature = signReceipt(payload).toString("base64url");
  return {
    status: "PREVIEW",
    tool: spec.name,
    title: spec.title,
    description: spec.description,
    workspaceId: ctx.workspaceId,
    currency: ctx.currency,
    arguments: args,
    destructive: spec.destructive ?? false,
    confirmationToken: `${payload}.${signature}`,
    expiresAt: new Date(expiresAt).toISOString(),
    instructions: "No changes have been applied. Show these requested changes to the user and obtain explicit approval. Then call the same tool with unchanged arguments and confirmation: { token: confirmationToken, confirmed: true }. The receipt expires in 10 minutes and can be used once. This previews requested inputs; current records and business rules are checked when confirmed.",
  };
}

export function verifyMcpWriteConfirmation(
  ctx: McpAuthContext,
  tool: string,
  args: Record<string, unknown>,
  token: string,
): string {
  if (token.length > 1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) invalidConfirmation();
  const [payload, signature] = token.split(".");
  const supplied = Buffer.from(signature, "base64url");
  const expected = signReceipt(payload);
  if (supplied.toString("base64url") !== signature || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) invalidConfirmation();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    invalidConfirmation();
  }
  const result = ReceiptSchema.safeParse(parsed);
  if (!result.success) invalidConfirmation();
  const receipt = result.data;
  if (receipt.binding !== requestBinding(ctx, tool, args)) invalidConfirmation();
  if (receipt.expiresAt <= Date.now()) {
    throw new McpAccessError(409, "This MCP preview has expired. Request a new preview and obtain approval again.", "CONFIRMATION_EXPIRED");
  }
  return `mcp-confirm-${receipt.nonce}`;
}

import { z } from "zod";
import type { WorkspaceRole } from "@/lib/workspace-roles";

export const MCP_TOKEN_PREFIX = "nest_mcp_";
export const MCP_SCOPES = ["READ", "WRITE"] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

export const CreateMcpTokenSchema = z.object({
  workspaceId: z.string().min(1).max(191),
  name: z.string().trim().min(1).max(120),
  scope: z.enum(MCP_SCOPES).default("READ"),
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
}).strict();

export type CreateMcpTokenInput = z.infer<typeof CreateMcpTokenSchema>;

export type McpTokenSummary = {
  id: string;
  workspaceId: string;
  userId: string;
  name: string;
  tokenPrefix: string;
  scope: McpScope;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  createdByName: string | null;
  createdByEmail: string | null;
};

export type McpAuthContext = {
  tokenId: string;
  tokenName: string;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  scope: McpScope;
  canWrite: boolean;
  currency: string;
};

export class McpAccessError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code = "MCP_ERROR") {
    super(message);
    this.name = "McpAccessError";
    this.status = status;
    this.code = code;
  }
}

export const McpIsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date");
export const McpDateTimeSchema = z.union([z.iso.datetime(), McpIsoDateSchema]);
export const McpLimitSchema = z.number().int().min(1).max(200);
export const McpOffsetSchema = z.number().int().min(0).max(50_000);
export const McpMoneyCentsSchema = z.number().int().min(-2_000_000_000).max(2_000_000_000);
export const McpPositiveCentsSchema = z.number().int().positive().max(2_000_000_000);
export const McpNonNegativeCentsSchema = z.number().int().min(0).max(2_000_000_000);

export function parseMcpDateInput(value: string, label = "date"): Date {
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    throw new McpAccessError(400, `Invalid ${label}: ${value}`, "INVALID_INPUT");
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value) && parsed.toISOString().slice(0, 10) !== value) {
    throw new McpAccessError(400, `Invalid calendar ${label}: ${value}`, "INVALID_INPUT");
  }
  return parsed;
}

export function serializeMcpValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(serializeMcpValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof (record as { toNumber?: () => number }).toNumber === "function" && "d" in record && "e" in record && "s" in record) {
      return (record as { toString: () => string }).toString();
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      out[key] = serializeMcpValue(entry);
    }
    return out;
  }
  return value;
}

export function mcpJsonResult(data: unknown) {
  const serialized = serializeMcpValue(data);
  return {
    content: [{ type: "text" as const, text: JSON.stringify(serialized, null, 2) }],
  };
}

export function mcpErrorResult(error: unknown) {
  const message =
    error instanceof McpAccessError
      ? error.message
      : error instanceof Error
        ? error.message
        : "Unexpected error executing MCP tool.";
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }],
  };
}

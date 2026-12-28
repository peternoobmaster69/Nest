import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { normalizeCurrency } from "@/lib/currency";
import { ensureDatabaseReady } from "@/lib/database-readiness";
import { prisma } from "@/lib/prisma";
import { enforceDistributedRateLimit } from "@/lib/security-rate-limit";
import { hasMinimumWorkspaceRole, normalizeWorkspaceRole, type WorkspaceRole } from "@/lib/workspace-roles";
import {
  MCP_TOKEN_PREFIX,
  McpAccessError,
  type McpAuthContext,
  type McpScope,
} from "./contracts";

const LAST_USED_TOUCH_INTERVAL_MS = 60_000;

export function hashMcpToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function generateMcpToken(): { rawToken: string; tokenPrefix: string; tokenHash: string } {
  const secret = randomBytes(32).toString("base64url");
  const rawToken = `${MCP_TOKEN_PREFIX}${secret}`;
  return {
    rawToken,
    tokenPrefix: rawToken.slice(0, 16),
    tokenHash: hashMcpToken(rawToken),
  };
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

export function assertMcpWriteAccess(ctx: McpAuthContext, minimumRole: WorkspaceRole = "EDITOR") {
  if (ctx.scope !== "WRITE") {
    throw new McpAccessError(403, "This MCP token is read-only. Create a WRITE token in Settings to modify data.", "TOKEN_READ_ONLY");
  }
  if (!hasMinimumWorkspaceRole(ctx.role, minimumRole)) {
    throw new McpAccessError(403, `This action requires ${minimumRole} workspace access.`, "INSUFFICIENT_ROLE");
  }
}

export function assertMcpRole(ctx: McpAuthContext, minimumRole: WorkspaceRole) {
  if (!hasMinimumWorkspaceRole(ctx.role, minimumRole)) {
    throw new McpAccessError(403, `This action requires ${minimumRole} workspace access.`, "INSUFFICIENT_ROLE");
  }
}

export async function authenticateMcpRequest(request: Request): Promise<McpAuthContext> {
  const rawToken = extractBearerToken(request);
  if (!rawToken || !rawToken.startsWith(MCP_TOKEN_PREFIX) || rawToken.length < 32) {
    await enforceDistributedRateLimit(request, {
      scope: "mcp-auth-fail",
      limit: 30,
      windowMs: 60_000,
      blockMs: 5 * 60_000,
    });
    throw new McpAccessError(401, "Missing or invalid MCP Bearer token.", "UNAUTHORIZED");
  }

  await ensureDatabaseReady();
  const candidateHash = hashMcpToken(rawToken);
  const record = await prisma.mcpAccessToken.findUnique({
    where: { tokenHash: candidateHash },
    select: {
      id: true,
      name: true,
      workspaceId: true,
      userId: true,
      tokenHash: true,
      scope: true,
      expiresAt: true,
      lastUsedAt: true,
      revokedAt: true,
      workspace: {
        select: { baseCurrency: true },
      },
    },
  });

  if (!record || !timingSafeEqual(Buffer.from(record.tokenHash, "utf8"), Buffer.from(candidateHash, "utf8"))) {
    await enforceDistributedRateLimit(request, {
      scope: "mcp-auth-fail",
      limit: 30,
      windowMs: 60_000,
      blockMs: 5 * 60_000,
    });
    throw new McpAccessError(401, "Invalid MCP access token.", "UNAUTHORIZED");
  }

  const now = new Date();
  if (record.revokedAt) {
    throw new McpAccessError(401, "MCP access token has been revoked.", "TOKEN_REVOKED");
  }
  if (record.expiresAt && record.expiresAt <= now) {
    throw new McpAccessError(401, "MCP access token has expired.", "TOKEN_EXPIRED");
  }

  await enforceDistributedRateLimit(request, {
    scope: "mcp",
    identifier: record.id,
    limit: 120,
    windowMs: 60_000,
  });

  const membership = await prisma.workspaceMember.findUnique({
    where: {
      workspaceId_userId: {
        workspaceId: record.workspaceId,
        userId: record.userId,
      },
    },
    select: { role: true },
  });

  if (!membership) {
    throw new McpAccessError(403, "Token owner is no longer a member of this workspace.", "MEMBERSHIP_REVOKED");
  }

  const role = normalizeWorkspaceRole(membership.role);
  const scope: McpScope = record.scope === "WRITE" ? "WRITE" : "READ";
  const canWrite = scope === "WRITE" && hasMinimumWorkspaceRole(role, "EDITOR");

  if (!record.lastUsedAt || now.getTime() - record.lastUsedAt.getTime() > LAST_USED_TOUCH_INTERVAL_MS) {
    await prisma.mcpAccessToken.update({
      where: { id: record.id },
      data: { lastUsedAt: now },
    }).catch(() => undefined);
  }

  return {
    tokenId: record.id,
    tokenName: record.name,
    workspaceId: record.workspaceId,
    userId: record.userId,
    role,
    scope,
    canWrite,
    currency: normalizeCurrency(record.workspace.baseCurrency),
  };
}

export async function recordMcpAuditLog(
  ctx: McpAuthContext,
  toolName: string,
  targetId?: string | null,
  summary?: string,
) {
  const details = JSON.stringify({
    via: "mcp",
    tool: toolName,
    tokenId: ctx.tokenId,
    tokenName: ctx.tokenName,
    ...(targetId ? { targetId } : {}),
    ...(summary ? { summary } : {}),
  }).slice(0, 1000);

  await prisma.workspaceAuditLog.create({
    data: {
      workspaceId: ctx.workspaceId,
      actorUserId: ctx.userId,
      action: "MCP_TOOL_WRITE",
      details,
    },
  }).catch(() => undefined);
}

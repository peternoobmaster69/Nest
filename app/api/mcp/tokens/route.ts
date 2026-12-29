import { NextResponse } from "next/server";
import { ApiRequestError, parseJsonBody, runSecureApiRoute } from "@/lib/api-security";
import { ensureDatabaseReady } from "@/lib/database-readiness";
import { generateMcpToken } from "@/lib/mcp/auth";
import { CreateMcpTokenSchema, type McpScope, type McpTokenSummary } from "@/lib/mcp/contracts";
import { prisma } from "@/lib/prisma";
import { requireWorkspaceAccess } from "@/lib/workspace-auth";
import { hasMinimumWorkspaceRole } from "@/lib/workspace-roles";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function serializeToken(record: {
  id: string;
  workspaceId: string;
  userId: string;
  name: string;
  tokenPrefix: string;
  scope: string;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  user: { name: string | null; email: string | null };
}): McpTokenSummary {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    userId: record.userId,
    name: record.name,
    tokenPrefix: record.tokenPrefix,
    scope: record.scope === "WRITE" ? "WRITE" : "READ",
    expiresAt: record.expiresAt ? record.expiresAt.toISOString() : null,
    lastUsedAt: record.lastUsedAt ? record.lastUsedAt.toISOString() : null,
    revokedAt: record.revokedAt ? record.revokedAt.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
    createdByName: record.user.name,
    createdByEmail: record.user.email,
  };
}

export async function GET(request: Request) {
  const workspaceId = new URL(request.url).searchParams.get("workspaceId")?.trim() || null;
  return runSecureApiRoute(
    request,
    {
      errorMessage: "Failed to load MCP access tokens.",
      auth: { workspaceId, minimumRole: "VIEWER" },
    },
    async ({ auth }) => {
      await ensureDatabaseReady();
      const targetWorkspaceId = auth!.workspaceId;
      const isOwner = auth!.role === "OWNER";
      const records = await prisma.mcpAccessToken.findMany({
        where: {
          workspaceId: targetWorkspaceId,
          ...(isOwner ? {} : { userId: auth!.userId }),
        },
        select: {
          id: true,
          workspaceId: true,
          userId: true,
          name: true,
          tokenPrefix: true,
          scope: true,
          expiresAt: true,
          lastUsedAt: true,
          revokedAt: true,
          createdAt: true,
          user: { select: { name: true, email: true } },
        },
        orderBy: [{ revokedAt: "asc" }, { createdAt: "desc" }],
        take: 100,
      });

      return NextResponse.json({
        tokens: records.map(serializeToken),
        canCreateWriteToken: hasMinimumWorkspaceRole(auth!.role, "EDITOR"),
      });
    },
  );
}

export async function POST(request: Request) {
  return runSecureApiRoute(
    request,
    {
      mutation: true,
      errorMessage: "Failed to create MCP access token.",
      auth: { minimumRole: "VIEWER" },
    },
    async () => {
      const input = await parseJsonBody(request, CreateMcpTokenSchema);
      const access = await requireWorkspaceAccess(input.workspaceId, "VIEWER");
      const scope: McpScope = input.scope;
      if (scope === "WRITE" && !hasMinimumWorkspaceRole(access.role, "EDITOR")) {
        throw new ApiRequestError(403, "WRITE tokens require EDITOR or OWNER workspace role.");
      }

      await ensureDatabaseReady();
      const { rawToken, tokenPrefix, tokenHash } = generateMcpToken();
      const expiresAt =
        input.expiresInDays != null
          ? new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000)
          : null;

      const created = await prisma.$transaction(async (tx) => {
        const token = await tx.mcpAccessToken.create({
          data: {
            workspaceId: access.workspaceId,
            userId: access.userId,
            name: input.name,
            tokenPrefix,
            tokenHash,
            scope,
            expiresAt,
          },
          select: {
            id: true,
            workspaceId: true,
            userId: true,
            name: true,
            tokenPrefix: true,
            scope: true,
            expiresAt: true,
            lastUsedAt: true,
            revokedAt: true,
            createdAt: true,
            user: { select: { name: true, email: true } },
          },
        });
        await tx.workspaceAuditLog.create({
          data: {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            action: "MCP_TOKEN_CREATED",
            details: JSON.stringify({ tokenId: token.id, name: token.name, scope: token.scope }),
          },
        });
        return token;
      });

      return NextResponse.json(
        {
          token: serializeToken(created),
          rawToken,
        },
        { status: 201 },
      );
    },
  );
}

import { NextResponse } from "next/server";
import { ApiRequestError, runSecureApiRoute } from "@/lib/api-security";
import { ensureDatabaseReady } from "@/lib/database-readiness";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const workspaceId = new URL(request.url).searchParams.get("workspaceId")?.trim() || null;
  return runSecureApiRoute(
    request,
    {
      mutation: true,
      errorMessage: "Failed to revoke MCP access token.",
      auth: { workspaceId, minimumRole: "VIEWER" },
    },
    async ({ auth }) => {
      const { id } = await context.params;
      if (!id || id.length > 191) {
        throw new ApiRequestError(400, "Invalid token ID.");
      }

      await ensureDatabaseReady();
      const existing = await prisma.mcpAccessToken.findFirst({
        where: { id, workspaceId: auth!.workspaceId },
        select: { id: true, userId: true, name: true, revokedAt: true },
      });
      if (!existing) {
        throw new ApiRequestError(404, "MCP access token not found.");
      }
      if (existing.userId !== auth!.userId && auth!.role !== "OWNER") {
        throw new ApiRequestError(403, "Only workspace owners can revoke another member's MCP token.");
      }
      if (existing.revokedAt) {
        return NextResponse.json({ id: existing.id, revokedAt: existing.revokedAt.toISOString(), alreadyRevoked: true });
      }

      const revokedAt = new Date();
      await prisma.$transaction(async (tx) => {
        await tx.mcpAccessToken.update({
          where: { id: existing.id },
          data: { revokedAt },
        });
        await tx.workspaceAuditLog.create({
          data: {
            workspaceId: auth!.workspaceId,
            actorUserId: auth!.userId,
            action: "MCP_TOKEN_REVOKED",
            details: JSON.stringify({ tokenId: existing.id, name: existing.name }),
          },
        });
      });

      return NextResponse.json({ id: existing.id, revokedAt: revokedAt.toISOString() });
    },
  );
}

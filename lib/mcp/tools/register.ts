import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import type { WorkspaceRole } from "@/lib/workspace-roles";
import { logEvent } from "@/lib/observability/logger";
import { assertMcpWriteAccess, beginMcpAuditLog, finishMcpAuditLog } from "../auth";
import { McpAccessError, mcpErrorResult, mcpJsonResult, type McpAuthContext } from "../contracts";
import { createMcpWritePreview, McpWriteConfirmationSchema, verifyMcpWriteConfirmation } from "../confirmation";

type ToolShape = Record<string, z.ZodType>;

type ReadToolSpec<S extends ToolShape> = {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>;
};

type WriteToolSpec<S extends ToolShape> = {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  destructive?: boolean;
  idempotent?: boolean;
  minimumRole?: WorkspaceRole;
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<{ data: unknown; targetId?: string | null; summary?: string }>;
};

function auditWarning(auditLogId: string, completed: boolean) {
  return {
    type: "text" as const,
    text: JSON.stringify({
      warning: completed
        ? "The mutation completed, but its audit outcome could not be recorded. Do not repeat the mutation. Review the STARTED audit record."
        : "The tool failed, and its audit outcome could not be recorded. Review the STARTED audit record and current data before retrying.",
      auditLogId,
    }),
  };
}

export function registerReadTool<S extends ToolShape>(server: McpServer, spec: ReadToolSpec<S>) {
  (server.registerTool as (...params: unknown[]) => unknown)(
    spec.name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args: Record<string, unknown>) => {
      try {
        const result = await spec.handler(args as z.infer<z.ZodObject<S>>);
        return mcpJsonResult(result);
      } catch (error) {
        return mcpErrorResult(error);
      }
    },
  );
}

export function registerWriteTool<S extends ToolShape>(
  server: McpServer,
  ctx: McpAuthContext,
  spec: WriteToolSpec<S>,
) {
  if (!ctx.canWrite) return;
  const minimumRole = spec.minimumRole ?? "EDITOR";
  if (minimumRole === "OWNER" && ctx.role !== "OWNER") return;
  if ("confirmation" in spec.inputSchema) throw new Error("MCP write tools reserve the confirmation input field.");

  (server.registerTool as (...params: unknown[]) => unknown)(
    spec.name,
    {
      title: spec.title,
      description: `${spec.description} First call returns a preview without applying changes. Show the preview to the user and obtain explicit approval, then repeat with unchanged arguments and confirmation: { token: confirmationToken, confirmed: true }.`,
      inputSchema: { ...spec.inputSchema, confirmation: McpWriteConfirmationSchema.optional() },
      annotations: {
        readOnlyHint: false,
        destructiveHint: spec.destructive ?? false,
        idempotentHint: spec.idempotent ?? false,
        openWorldHint: false,
      },
    },
    async (args: Record<string, unknown>) => {
      let auditLogId: string;
      const { confirmation, ...toolArgs } = args;
      try {
        assertMcpWriteAccess(ctx, minimumRole);
        if (confirmation === undefined) return mcpJsonResult(createMcpWritePreview(ctx, spec, toolArgs));
        const approved = McpWriteConfirmationSchema.parse(confirmation);
        const confirmationId = verifyMcpWriteConfirmation(ctx, spec.name, toolArgs, approved.token);
        auditLogId = await beginMcpAuditLog(ctx, spec.name, confirmationId);
      } catch (error) {
        return mcpErrorResult(error);
      }

      let mutation: Awaited<ReturnType<typeof spec.handler>>;
      try {
        mutation = await spec.handler(toolArgs as z.infer<z.ZodObject<S>>);
      } catch (error) {
        const recorded = await finishMcpAuditLog(ctx, spec.name, auditLogId, "FAILED", {
          errorCode: error instanceof McpAccessError ? error.code : "TOOL_ERROR",
        });
        const response = mcpErrorResult(error);
        if (!recorded) response.content.push(auditWarning(auditLogId, false));
        return response;
      }

      const recorded = await finishMcpAuditLog(ctx, spec.name, auditLogId, "SUCCEEDED", mutation);
      let response: ReturnType<typeof mcpJsonResult>;
      try {
        response = mcpJsonResult(mutation.data);
      } catch (error) {
        logEvent("error", "mcp.write.result_serialization_failed", {
          workspaceId: ctx.workspaceId, tool: spec.name, auditLogId, error,
        });
        response = mcpJsonResult({
          completed: true,
          warning: "The mutation completed, but its result could not be displayed. Do not repeat the mutation; read the current record instead.",
          auditLogId,
          targetId: mutation.targetId ?? null,
        });
      }
      if (!recorded) response.content.push(auditWarning(auditLogId, true));
      return response;
    },
  );
}

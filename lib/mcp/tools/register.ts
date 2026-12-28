import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import type { WorkspaceRole } from "@/lib/workspace-roles";
import { assertMcpWriteAccess, recordMcpAuditLog } from "../auth";
import { mcpErrorResult, mcpJsonResult, type McpAuthContext } from "../contracts";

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

  (server.registerTool as (...params: unknown[]) => unknown)(
    spec.name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: spec.destructive ?? false,
        idempotentHint: spec.idempotent ?? false,
        openWorldHint: false,
      },
    },
    async (args: Record<string, unknown>) => {
      try {
        assertMcpWriteAccess(ctx, minimumRole);
        const { data, targetId, summary } = await spec.handler(args as z.infer<z.ZodObject<S>>);
        await recordMcpAuditLog(ctx, spec.name, targetId, summary);
        return mcpJsonResult(data);
      } catch (error) {
        return mcpErrorResult(error);
      }
    },
  );
}

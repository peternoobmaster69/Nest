import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  CioExposuresInputSchema,
  CioInvestmentProfileInputSchema,
  CioPlanningPositionCreateSchema,
  CioPlanningPositionUpdateSchema,
  CioPolicyInputSchema,
  CioProfileInputSchema,
  CioRecurringFlowCreateSchema,
  CioRecurringFlowUpdateSchema,
  createCioPlanningPosition,
  createCioRecurringFlow,
  deleteCioPlanningPosition,
  deleteCioRecurringFlow,
  getCioPolicy,
  getCioProfile,
  getCioStrategyReport,
  listCioPlanningPositions,
  listCioRecurringFlows,
  listCioStrategyReports,
  replaceCioInvestmentExposures,
  updateCioPlanningPosition,
  updateCioRecurringFlow,
  upsertCioInvestmentProfile,
  upsertCioPolicy,
  upsertCioProfile,
} from "@/lib/domains/cio";
import { prisma } from "@/lib/prisma";
import {
  McpAccessError,
  McpDateTimeSchema,
  McpNonNegativeCentsSchema,
  parseMcpDateInput,
  type McpAuthContext,
} from "../contracts";
import { registerReadTool, registerWriteTool } from "./register";

export function registerInvestmentsAndCioTools(server: McpServer, ctx: McpAuthContext) {
  registerReadTool(server, {
    name: "list_investments",
    title: "List Investment Accounts & Entries",
    description: "List all investment accounts with valuation entries, CIO profiles, and CIO asset-class/geography exposures.",
    inputSchema: {
      includeEntries: z.boolean().optional(),
      entriesLimit: z.number().int().min(1).max(200).optional(),
    },
    handler: async (args) => {
      const includeEntries = args.includeEntries ?? true;
      const accounts = await prisma.investmentAccount.findMany({
        where: { workspaceId: ctx.workspaceId },
        include: {
          cioProfile: true,
          cioExposures: { orderBy: [{ dimension: "asc" }, { exposureKey: "asc" }] },
          ...(includeEntries
            ? {
                entries: {
                  orderBy: { date: "desc" },
                  take: args.entriesLimit ?? 50,
                },
              }
            : {}),
        },
        orderBy: { createdAt: "asc" },
      });
      return { count: accounts.length, accounts };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_investment_account",
    title: "Create Investment Account",
    description: "Create a new investment account in the workspace.",
    inputSchema: {
      displayName: z.string().trim().max(120).nullable().optional(),
      institutionName: z.string().trim().min(1).max(120),
      productName: z.string().trim().min(1).max(120),
      inceptionDate: McpDateTimeSchema,
      divestedDate: McpDateTimeSchema.nullable().optional(),
      isLiquid: z.boolean().optional(),
    },
    handler: async (args) => {
      const created = await prisma.investmentAccount.create({
        data: {
          workspaceId: ctx.workspaceId,
          displayName: args.displayName ?? null,
          institutionName: args.institutionName,
          productName: args.productName,
          inceptionDate: parseMcpDateInput(args.inceptionDate, "inceptionDate"),
          divestedDate: args.divestedDate ? parseMcpDateInput(args.divestedDate, "divestedDate") : null,
          isLiquid: args.isLiquid ?? false,
        },
      });
      return { data: created, targetId: created.id, summary: `Created investment account ${created.productName}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_investment_account",
    title: "Update Investment Account",
    description: "Update an existing investment account's metadata or liquidity flag.",
    inputSchema: {
      id: z.string().min(1),
      displayName: z.string().trim().max(120).nullable().optional(),
      institutionName: z.string().trim().min(1).max(120).optional(),
      productName: z.string().trim().min(1).max(120).optional(),
      divestedDate: McpDateTimeSchema.nullable().optional(),
      isLiquid: z.boolean().optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const existing = await prisma.investmentAccount.findFirst({
        where: { id: args.id, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Investment account not found.", "NOT_FOUND");
      const updated = await prisma.investmentAccount.update({
        where: { id: existing.id },
        data: {
          ...(args.displayName !== undefined ? { displayName: args.displayName } : {}),
          ...(args.institutionName !== undefined ? { institutionName: args.institutionName } : {}),
          ...(args.productName !== undefined ? { productName: args.productName } : {}),
          ...(args.divestedDate !== undefined
            ? { divestedDate: args.divestedDate ? parseMcpDateInput(args.divestedDate, "divestedDate") : null }
            : {}),
          ...(args.isLiquid !== undefined ? { isLiquid: args.isLiquid } : {}),
        },
      });
      return { data: updated, targetId: updated.id, summary: `Updated investment account ${updated.productName}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "add_investment_entry",
    title: "Add Investment Valuation Entry",
    description: "Add a dated invested/current value snapshot for an investment account.",
    inputSchema: {
      accountId: z.string().min(1),
      date: McpDateTimeSchema,
      investedCents: McpNonNegativeCentsSchema,
      currentValueCents: McpNonNegativeCentsSchema,
    },
    handler: async (args) => {
      const account = await prisma.investmentAccount.findFirst({
        where: { id: args.accountId, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!account) throw new McpAccessError(404, "Investment account not found in workspace.", "NOT_FOUND");
      const entry = await prisma.investmentEntry.create({
        data: {
          accountId: account.id,
          date: parseMcpDateInput(args.date, "date"),
          investedCents: args.investedCents,
          currentValueCents: args.currentValueCents,
        },
      });
      return { data: entry, targetId: entry.id, summary: `Added investment entry for account ${account.id}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_investment_entry",
    title: "Update Investment Valuation Entry",
    description: "Update an existing investment valuation entry.",
    inputSchema: {
      id: z.string().min(1),
      date: McpDateTimeSchema.optional(),
      investedCents: McpNonNegativeCentsSchema.optional(),
      currentValueCents: McpNonNegativeCentsSchema.optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const existing = await prisma.investmentEntry.findFirst({
        where: { id: args.id, account: { workspaceId: ctx.workspaceId } },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Investment entry not found.", "NOT_FOUND");
      const updated = await prisma.investmentEntry.update({
        where: { id: existing.id },
        data: {
          ...(args.date !== undefined ? { date: parseMcpDateInput(args.date, "date") } : {}),
          ...(args.investedCents !== undefined ? { investedCents: args.investedCents } : {}),
          ...(args.currentValueCents !== undefined ? { currentValueCents: args.currentValueCents } : {}),
        },
      });
      return { data: updated, targetId: updated.id, summary: "Updated investment entry" };
    },
  });

  registerWriteTool(server, ctx, {
    name: "delete_investment_entry",
    title: "Delete Investment Valuation Entry",
    description: "Delete an investment valuation entry from the workspace.",
    inputSchema: { id: z.string().min(1) },
    destructive: true,
    handler: async (args) => {
      const existing = await prisma.investmentEntry.findFirst({
        where: { id: args.id, account: { workspaceId: ctx.workspaceId } },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Investment entry not found.", "NOT_FOUND");
      await prisma.investmentEntry.delete({ where: { id: existing.id } });
      return { data: { deleted: true, id: existing.id }, targetId: existing.id, summary: "Deleted investment entry" };
    },
  });

  registerReadTool(server, {
    name: "get_cio_data",
    title: "Get Raw CIO Configuration & Records",
    description: "Get all raw CIO records for the workspace: household profile, investment policy (bands & geography limits), investment profiles/exposures, planning positions, and recurring flows.",
    inputSchema: {},
    handler: async () => {
      const [profile, policy, planningPositions, recurringFlows, investmentProfiles, investmentExposures] = await Promise.all([
        getCioProfile(ctx.workspaceId),
        getCioPolicy(ctx.workspaceId),
        listCioPlanningPositions(ctx.workspaceId),
        listCioRecurringFlows(ctx.workspaceId),
        prisma.cioInvestmentProfile.findMany({ where: { workspaceId: ctx.workspaceId } }),
        prisma.cioInvestmentExposure.findMany({
          where: { workspaceId: ctx.workspaceId },
          orderBy: [{ investmentAccountId: "asc" }, { dimension: "asc" }, { exposureKey: "asc" }],
        }),
      ]);
      return { profile, policy, planningPositions, recurringFlows, investmentProfiles, investmentExposures };
    },
  });

  registerReadTool(server, {
    name: "list_cio_strategy_reports",
    title: "List CIO Strategy Reports",
    description: "List saved CIO strategy report summaries for the workspace.",
    inputSchema: {
      limit: z.number().int().min(1).max(50).optional(),
    },
    handler: async (args) => {
      const reports = await listCioStrategyReports(ctx.workspaceId, args.limit ?? 20);
      return { count: reports.length, reports };
    },
  });

  registerReadTool(server, {
    name: "get_cio_strategy_report",
    title: "Get CIO Strategy Report",
    description: "Get the full JSON content of a saved CIO strategy report by ID.",
    inputSchema: { id: z.string().min(1) },
    handler: async (args) => {
      const report = await getCioStrategyReport(ctx.workspaceId, args.id);
      if (!report) throw new McpAccessError(404, "CIO strategy report not found.", "NOT_FOUND");
      return report;
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_cio_profile",
    title: "Update CIO Household Profile",
    description: "Update the workspace's CIO household planning assumptions.",
    inputSchema: { data: CioProfileInputSchema },
    idempotent: true,
    handler: async (args) => {
      const profile = await upsertCioProfile({ workspaceId: ctx.workspaceId, actorUserId: ctx.userId, data: args.data });
      return { data: profile, targetId: profile.id, summary: "Updated CIO household profile" };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_cio_policy",
    title: "Update CIO Investment Policy",
    description: "Update the workspace's CIO investment policy, asset-class bands, and geography limits.",
    inputSchema: { data: CioPolicyInputSchema },
    idempotent: true,
    handler: async (args) => {
      const policy = await upsertCioPolicy({ workspaceId: ctx.workspaceId, actorUserId: ctx.userId, data: args.data });
      return { data: policy, targetId: policy.id, summary: "Updated CIO investment policy" };
    },
  });

  registerWriteTool(server, ctx, {
    name: "upsert_cio_investment_profile",
    title: "Upsert CIO Investment Profile",
    description: "Create or update the CIO classification profile for an investment account.",
    inputSchema: {
      investmentAccountId: z.string().min(1),
      data: CioInvestmentProfileInputSchema,
    },
    idempotent: true,
    handler: async (args) => {
      const profile = await upsertCioInvestmentProfile({
        workspaceId: ctx.workspaceId,
        investmentAccountId: args.investmentAccountId,
        actorUserId: ctx.userId,
        data: args.data,
      });
      return { data: profile, targetId: profile.id, summary: "Updated CIO investment profile" };
    },
  });

  registerWriteTool(server, ctx, {
    name: "replace_cio_investment_exposures",
    title: "Replace CIO Investment Exposures",
    description: "Replace all CIO asset-class/geography/etc. exposures for an investment account.",
    inputSchema: {
      investmentAccountId: z.string().min(1),
      data: CioExposuresInputSchema,
    },
    idempotent: true,
    handler: async (args) => {
      const exposures = await replaceCioInvestmentExposures({
        workspaceId: ctx.workspaceId,
        investmentAccountId: args.investmentAccountId,
        actorUserId: ctx.userId,
        data: args.data,
      });
      return { data: exposures, targetId: args.investmentAccountId, summary: "Replaced CIO investment exposures" };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_cio_planning_position",
    title: "Create CIO Planning Position",
    description: "Create a manual CIO planning position (asset or liability).",
    inputSchema: { data: CioPlanningPositionCreateSchema },
    handler: async (args) => {
      const position = await createCioPlanningPosition({ workspaceId: ctx.workspaceId, actorUserId: ctx.userId, data: args.data });
      return { data: position, targetId: position.id, summary: `Created CIO position ${position.label}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_cio_planning_position",
    title: "Update CIO Planning Position",
    description: "Update an existing CIO planning position.",
    inputSchema: { id: z.string().min(1), data: CioPlanningPositionUpdateSchema },
    idempotent: true,
    handler: async (args) => {
      const position = await updateCioPlanningPosition({
        workspaceId: ctx.workspaceId,
        id: args.id,
        actorUserId: ctx.userId,
        data: args.data,
      });
      return { data: position, targetId: position.id, summary: `Updated CIO position ${position.label}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "delete_cio_planning_position",
    title: "Delete CIO Planning Position",
    description: "Delete a CIO planning position.",
    inputSchema: { id: z.string().min(1) },
    destructive: true,
    handler: async (args) => {
      const result = await deleteCioPlanningPosition({ workspaceId: ctx.workspaceId, id: args.id, actorUserId: ctx.userId });
      return { data: result, targetId: args.id, summary: "Deleted CIO planning position" };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_cio_recurring_flow",
    title: "Create CIO Recurring Flow",
    description: "Create a CIO recurring cash/contribution flow.",
    inputSchema: { data: CioRecurringFlowCreateSchema },
    handler: async (args) => {
      const flow = await createCioRecurringFlow({ workspaceId: ctx.workspaceId, actorUserId: ctx.userId, data: args.data });
      return { data: flow, targetId: flow.id, summary: `Created CIO recurring flow ${flow.label}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_cio_recurring_flow",
    title: "Update CIO Recurring Flow",
    description: "Update a CIO recurring cash/contribution flow.",
    inputSchema: { id: z.string().min(1), data: CioRecurringFlowUpdateSchema },
    idempotent: true,
    handler: async (args) => {
      const flow = await updateCioRecurringFlow({
        workspaceId: ctx.workspaceId,
        id: args.id,
        actorUserId: ctx.userId,
        data: args.data,
      });
      return { data: flow, targetId: flow.id, summary: `Updated CIO recurring flow ${flow.label}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "delete_cio_recurring_flow",
    title: "Delete CIO Recurring Flow",
    description: "Delete a CIO recurring cash/contribution flow.",
    inputSchema: { id: z.string().min(1) },
    destructive: true,
    handler: async (args) => {
      const result = await deleteCioRecurringFlow({ workspaceId: ctx.workspaceId, id: args.id, actorUserId: ctx.userId });
      return { data: result, targetId: args.id, summary: "Deleted CIO recurring flow" };
    },
  });
}

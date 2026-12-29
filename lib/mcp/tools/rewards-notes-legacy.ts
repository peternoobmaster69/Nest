import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import {
  McpAccessError,
  McpDateTimeSchema,
  McpLimitSchema,
  McpMoneyCentsSchema,
  McpNonNegativeCentsSchema,
  McpOffsetSchema,
  parseMcpDateInput,
  type McpAuthContext,
} from "../contracts";
import { registerReadTool, registerWriteTool } from "./register";

export function registerRewardsNotesLegacyTools(server: McpServer, ctx: McpAuthContext) {
  // === Rewards & Loyalty ===
  registerReadTool(server, {
    name: "list_rewards_overview",
    title: "List All Rewards & Loyalty Data",
    description: "Get all frequent flyer accounts, hotel reward accounts, credit card rewards, and point conversions in the workspace.",
    inputSchema: { includeInactive: z.boolean().optional() },
    handler: async (args) => {
      const active = args.includeInactive ? {} : { isActive: true };
      const [frequentFlyerAccounts, hotelRewardAccounts, creditCardRewards, pointConversions] = await Promise.all([
        prisma.frequentFlyerAccount.findMany({ where: { workspaceId: ctx.workspaceId, ...active }, orderBy: { programName: "asc" } }),
        prisma.hotelRewardAccount.findMany({ where: { workspaceId: ctx.workspaceId, ...active }, orderBy: { programName: "asc" } }),
        prisma.creditCardReward.findMany({
          where: { workspaceId: ctx.workspaceId },
          include: { creditCard: { select: { id: true, cardName: true, bankName: true, last4Digit: true } } },
          orderBy: { lastUpdated: "desc" },
        }),
        prisma.pointConversion.findMany({
          where: { workspaceId: ctx.workspaceId },
          include: {
            frequentFlyer: { select: { id: true, programName: true } },
            creditCardReward: { select: { id: true, creditCardId: true } },
          },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
      ]);
      return { frequentFlyerAccounts, hotelRewardAccounts, creditCardRewards, pointConversions };
    },
  });

  registerReadTool(server, {
    name: "list_mile_history",
    title: "List Mile Earn & Redemption History",
    description: "List MileProgram (earn batches with expiry dates) and MileRedemption records for the workspace.",
    inputSchema: {
      frequentFlyerId: z.string().min(1).optional(),
      limit: McpLimitSchema.optional(),
    },
    handler: async (args) => {
      const take = args.limit ?? 100;
      const filter = {
        workspaceId: ctx.workspaceId,
        ...(args.frequentFlyerId ? { frequentFlyerId: args.frequentFlyerId } : {}),
      };
      const [programs, redemptions] = await Promise.all([
        prisma.mileProgram.findMany({ where: filter, orderBy: { date: "desc" }, take }),
        prisma.mileRedemption.findMany({ where: filter, include: { details: true }, orderBy: { dateTime: "desc" }, take }),
      ]);
      return { programs, redemptions };
    },
  });

  registerWriteTool(server, ctx, {
    name: "upsert_frequent_flyer_account",
    title: "Upsert Frequent Flyer Account",
    description: "Create or update a frequent flyer loyalty account.",
    inputSchema: {
      id: z.string().min(1).optional(),
      programName: z.string().trim().min(1).max(120),
      airlineName: z.string().trim().min(1).max(120),
      accountNumber: z.string().trim().max(80).nullable().optional(),
      currentMiles: z.number().int().min(0),
      targetMiles: z.number().int().min(0).nullable().optional(),
      expiryWarning: z.number().int().min(0).max(60).nullable().optional(),
      mileNeverExpire: z.boolean().optional(),
      validityPeriodYears: z.number().int().min(1).max(20).optional(),
      notes: z.string().max(1000).nullable().optional(),
      isActive: z.boolean().optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const { id, ...fields } = args;
      if (id) {
        const existing = await prisma.frequentFlyerAccount.findFirst({ where: { id, workspaceId: ctx.workspaceId }, select: { id: true } });
        if (!existing) throw new McpAccessError(404, "Frequent flyer account not found.", "NOT_FOUND");
        const updated = await prisma.frequentFlyerAccount.update({ where: { id }, data: fields });
        return { data: updated, targetId: updated.id, summary: `Updated FF account ${updated.programName}` };
      }
      const created = await prisma.frequentFlyerAccount.upsert({
        where: { workspaceId_programName: { workspaceId: ctx.workspaceId, programName: fields.programName } },
        create: { workspaceId: ctx.workspaceId, ...fields },
        update: fields,
      });
      return { data: created, targetId: created.id, summary: `Upserted FF account ${created.programName}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "upsert_hotel_reward_account",
    title: "Upsert Hotel Reward Account",
    description: "Create or update a hotel reward loyalty account.",
    inputSchema: {
      id: z.string().min(1).optional(),
      programName: z.string().trim().min(1).max(120),
      hotelBrand: z.string().trim().min(1).max(120),
      accountNumber: z.string().trim().max(80).nullable().optional(),
      currentPoints: z.number().int().min(0),
      targetPoints: z.number().int().min(0).nullable().optional(),
      centsPerPoint: z.number().min(0).max(100).optional(),
      notes: z.string().max(1000).nullable().optional(),
      isActive: z.boolean().optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const { id, ...fields } = args;
      if (id) {
        const existing = await prisma.hotelRewardAccount.findFirst({ where: { id, workspaceId: ctx.workspaceId }, select: { id: true } });
        if (!existing) throw new McpAccessError(404, "Hotel reward account not found.", "NOT_FOUND");
        const updated = await prisma.hotelRewardAccount.update({ where: { id }, data: fields });
        return { data: updated, targetId: updated.id, summary: `Updated hotel reward ${updated.programName}` };
      }
      const created = await prisma.hotelRewardAccount.upsert({
        where: { workspaceId_programName: { workspaceId: ctx.workspaceId, programName: fields.programName } },
        create: { workspaceId: ctx.workspaceId, ...fields },
        update: fields,
      });
      return { data: created, targetId: created.id, summary: `Upserted hotel reward ${created.programName}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "upsert_credit_card_reward",
    title: "Upsert Credit Card Reward Balance",
    description: "Create or update reward points balance for a workspace credit card.",
    inputSchema: {
      creditCardId: z.string().min(1),
      currentPoints: z.number().int().min(0),
      pointsValueCents: McpNonNegativeCentsSchema.nullable().optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const card = await prisma.creditCardAccount.findFirst({ where: { id: args.creditCardId, workspaceId: ctx.workspaceId }, select: { id: true } });
      if (!card) throw new McpAccessError(404, "Credit card not found in workspace.", "NOT_FOUND");
      const saved = await prisma.creditCardReward.upsert({
        where: { creditCardId: card.id },
        create: {
          workspaceId: ctx.workspaceId,
          creditCardId: card.id,
          currentPoints: args.currentPoints,
          pointsValueCents: args.pointsValueCents ?? null,
          lastUpdated: new Date(),
        },
        update: {
          currentPoints: args.currentPoints,
          ...(args.pointsValueCents !== undefined ? { pointsValueCents: args.pointsValueCents } : {}),
          lastUpdated: new Date(),
        },
      });
      return { data: saved, targetId: saved.id, summary: "Updated credit card reward points" };
    },
  });

  registerWriteTool(server, ctx, {
    name: "record_point_conversion",
    title: "Record Point Conversion",
    description: "Record a conversion from credit card points to frequent flyer miles.",
    inputSchema: {
      creditCardRewardId: z.string().min(1).nullable().optional(),
      frequentFlyerId: z.string().min(1).nullable().optional(),
      fromPoints: z.number().int().positive(),
      toMiles: z.number().int().positive(),
      description: z.string().max(500).nullable().optional(),
    },
    handler: async (args) => {
      const rate = args.toMiles / args.fromPoints;
      const created = await prisma.pointConversion.create({
        data: {
          workspaceId: ctx.workspaceId,
          creditCardRewardId: args.creditCardRewardId ?? null,
          frequentFlyerId: args.frequentFlyerId ?? null,
          fromPoints: args.fromPoints,
          toMiles: args.toMiles,
          conversionRate: rate,
          description: args.description ?? null,
        },
      });
      return { data: created, targetId: created.id, summary: `Recorded conversion ${args.fromPoints} -> ${args.toMiles}` };
    },
  });

  // === Notes & Note Lists ===
  registerReadTool(server, {
    name: "list_notes",
    title: "List Notes & Note Lists",
    description: "List workspace notes and note lists with optional search.",
    inputSchema: {
      noteListId: z.string().min(1).optional(),
      search: z.string().trim().max(120).optional(),
      includeDeleted: z.boolean().optional(),
      limit: McpLimitSchema.optional(),
      offset: McpOffsetSchema.optional(),
    },
    handler: async (args) => {
      const limit = args.limit ?? 50;
      const offset = args.offset ?? 0;
      const where: Prisma.NoteWhereInput = {
        workspaceId: ctx.workspaceId,
        ...(args.includeDeleted ? {} : { isDeleted: false }),
        ...(args.noteListId ? { noteListId: args.noteListId } : {}),
        ...(args.search
          ? { OR: [{ title: { contains: args.search } }, { content: { contains: args.search } }] }
          : {}),
      };
      const [notes, total, noteLists] = await Promise.all([
        prisma.note.findMany({ where, orderBy: { modifiedAt: "desc" }, take: limit, skip: offset }),
        prisma.note.count({ where }),
        prisma.noteList.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { createdAt: "desc" } }),
      ]);
      return { total, limit, offset, hasMore: offset + notes.length < total, notes, noteLists };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_note",
    title: "Create Note",
    description: "Create a new note in the workspace.",
    inputSchema: {
      title: z.string().trim().min(1).max(200),
      content: z.string().max(20_000),
      noteListId: z.string().min(1).nullable().optional(),
      isList: z.boolean().optional(),
    },
    handler: async (args) => {
      if (args.noteListId) {
        const list = await prisma.noteList.findFirst({ where: { id: args.noteListId, workspaceId: ctx.workspaceId }, select: { id: true } });
        if (!list) throw new McpAccessError(404, "Note list not found in workspace.", "NOT_FOUND");
      }
      const created = await prisma.note.create({
        data: {
          workspaceId: ctx.workspaceId,
          createdById: ctx.userId,
          title: args.title,
          content: args.content,
          noteListId: args.noteListId ?? null,
          isList: args.isList ?? false,
        },
      });
      return { data: created, targetId: created.id, summary: `Created note ${created.title}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_note",
    title: "Update Note",
    description: "Update a workspace note's title, content, list, or soft-delete flag.",
    inputSchema: {
      id: z.string().min(1),
      title: z.string().trim().min(1).max(200).optional(),
      content: z.string().max(20_000).optional(),
      noteListId: z.string().min(1).nullable().optional(),
      isDeleted: z.boolean().optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const existing = await prisma.note.findFirst({ where: { id: args.id, workspaceId: ctx.workspaceId }, select: { id: true } });
      if (!existing) throw new McpAccessError(404, "Note not found.", "NOT_FOUND");
      if (args.noteListId) {
        const list = await prisma.noteList.findFirst({ where: { id: args.noteListId, workspaceId: ctx.workspaceId }, select: { id: true } });
        if (!list) throw new McpAccessError(404, "Note list not found in workspace.", "NOT_FOUND");
      }
      const { id, ...patch } = args;
      const updated = await prisma.note.update({ where: { id }, data: patch });
      return { data: updated, targetId: updated.id, summary: `Updated note ${updated.title}` };
    },
  });

  // === Legacy Salary & USD Entries ===
  registerReadTool(server, {
    name: "list_salary_and_usd_entries",
    title: "List Salary & USD Entries",
    description: "List SalaryEntry, UsdAccountEntry, and UsdInvestmentEntry records in the workspace.",
    inputSchema: { limit: McpLimitSchema.optional() },
    handler: async (args) => {
      const take = args.limit ?? 100;
      const [salaryEntries, usdAccounts, usdInvestments] = await Promise.all([
        prisma.salaryEntry.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { date: "desc" }, take }),
        prisma.usdAccountEntry.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { date: "desc" }, take }),
        prisma.usdInvestmentEntry.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { date: "desc" }, take }),
      ]);
      return { salaryEntries, usdAccounts, usdInvestments };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_salary_entry",
    title: "Create Salary Entry",
    description: "Record a salary entry in integer cents.",
    inputSchema: { date: McpDateTimeSchema, amountCents: McpMoneyCentsSchema },
    handler: async (args) => {
      const created = await prisma.salaryEntry.create({
        data: { workspaceId: ctx.workspaceId, date: parseMcpDateInput(args.date, "date"), amountCents: args.amountCents },
      });
      return { data: created, targetId: created.id, summary: "Created salary entry" };
    },
  });

  // === Ask Nest History & Memories + Jobs ===
  registerReadTool(server, {
    name: "list_ask_nest_history",
    title: "List Ask Nest History & Memories",
    description: "List Ask Nest conversation turns and saved memories for the token owner in this workspace.",
    inputSchema: { limit: McpLimitSchema.optional() },
    handler: async (args) => {
      const take = Math.min(args.limit ?? 30, 100);
      const [turns, memories] = await Promise.all([
        prisma.askNestTurn.findMany({
          where: { workspaceId: ctx.workspaceId, userId: ctx.userId },
          select: {
            id: true,
            question: true,
            answerJson: true,
            pagePath: true,
            totalTokens: true,
            toolCallCount: true,
            durationMs: true,
            feedbackRating: true,
            createdAt: true,
          },
          orderBy: { createdAt: "desc" },
          take,
        }),
        prisma.askNestMemory.findMany({
          where: { workspaceId: ctx.workspaceId, userId: ctx.userId },
          select: {
            id: true,
            kind: true,
            key: true,
            content: true,
            confidence: true,
            status: true,
            lastConfirmedAt: true,
            updatedAt: true,
          },
          orderBy: { updatedAt: "desc" },
          take: 100,
        }),
      ]);
      return { turns, memories };
    },
  });

  registerReadTool(server, {
    name: "list_background_jobs",
    title: "List Workspace Background Jobs",
    description: "List background job status/progress metadata for the workspace (lease tokens excluded).",
    inputSchema: {
      status: z.string().trim().max(40).optional(),
      limit: McpLimitSchema.optional(),
    },
    handler: async (args) => {
      const jobs = await prisma.backgroundJob.findMany({
        where: {
          workspaceId: ctx.workspaceId,
          ...(args.status ? { status: args.status } : {}),
        },
        select: {
          id: true,
          type: true,
          status: true,
          progress: true,
          total: true,
          current: true,
          message: true,
          errorCode: true,
          error: true,
          attempts: true,
          startedAt: true,
          finishedAt: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { createdAt: "desc" },
        take: args.limit ?? 30,
      });
      return { count: jobs.length, jobs };
    },
  });
}

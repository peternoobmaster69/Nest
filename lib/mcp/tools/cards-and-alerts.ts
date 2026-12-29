import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import {
  McpAccessError,
  McpDateTimeSchema,
  McpLimitSchema,
  McpNonNegativeCentsSchema,
  McpOffsetSchema,
  McpPositiveCentsSchema,
  parseMcpDateInput,
  type McpAuthContext,
} from "../contracts";
import { registerReadTool, registerWriteTool } from "./register";

export function registerCardsAndAlertsTools(server: McpServer, ctx: McpAuthContext) {
  registerReadTool(server, {
    name: "list_credit_cards",
    title: "List Credit Cards",
    description: "List credit card accounts in the workspace including cycle dates, bonus limits, notes, and reward summary.",
    inputSchema: {
      includeInactive: z.boolean().optional(),
    },
    handler: async (args) => {
      const cards = await prisma.creditCardAccount.findMany({
        where: {
          workspaceId: ctx.workspaceId,
          ...(args.includeInactive ? {} : { isActive: true }),
        },
        include: {
          reward: {
            select: {
              id: true,
              currentPoints: true,
              pointsValueCents: true,
              lastUpdated: true,
            },
          },
        },
        orderBy: [{ isActive: "desc" }, { cardName: "asc" }],
      });
      return { count: cards.length, cards };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_credit_card",
    title: "Create Credit Card",
    description: "Create a new credit card account in the workspace.",
    inputSchema: {
      cardName: z.string().trim().min(1).max(120),
      bankName: z.string().trim().max(120).nullable().optional(),
      themeKey: z.string().trim().max(64).nullable().optional(),
      last4Digit: z.string().trim().regex(/^\d{4}$/),
      expiryMonth: z.number().int().min(1).max(12).nullable().optional(),
      expiryYear: z.number().int().min(2000).max(2100).nullable().optional(),
      statementDay: z.number().int().min(1).max(31),
      paymentDueDay: z.number().int().min(1).max(31),
      bonusLimitCents: McpNonNegativeCentsSchema.nullable().optional(),
      bonusStatementCents: McpNonNegativeCentsSchema.nullable().optional(),
      notes: z.string().max(1000).nullable().optional(),
    },
    handler: async (args) => {
      const created = await prisma.creditCardAccount.create({
        data: {
          workspaceId: ctx.workspaceId,
          cardName: args.cardName,
          bankName: args.bankName ?? null,
          themeKey: args.themeKey ?? null,
          last4Digit: args.last4Digit,
          expiryMonth: args.expiryMonth ?? null,
          expiryYear: args.expiryYear ?? null,
          statementDay: args.statementDay,
          paymentDueDay: args.paymentDueDay,
          bonusLimitCents: args.bonusLimitCents ?? null,
          bonusStatementCents: args.bonusStatementCents ?? null,
          notes: args.notes ?? null,
        },
      });
      return { data: created, targetId: created.id, summary: `Created credit card ${created.cardName}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_credit_card",
    title: "Update Credit Card",
    description: "Update an existing credit card account in the workspace.",
    inputSchema: {
      id: z.string().min(1),
      cardName: z.string().trim().min(1).max(120).optional(),
      bankName: z.string().trim().max(120).nullable().optional(),
      last4Digit: z.string().trim().regex(/^\d{4}$/).optional(),
      statementDay: z.number().int().min(1).max(31).optional(),
      paymentDueDay: z.number().int().min(1).max(31).optional(),
      bonusLimitCents: McpNonNegativeCentsSchema.nullable().optional(),
      bonusStatementCents: McpNonNegativeCentsSchema.nullable().optional(),
      notes: z.string().max(1000).nullable().optional(),
      isActive: z.boolean().optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const existing = await prisma.creditCardAccount.findFirst({
        where: { id: args.id, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Credit card not found.", "NOT_FOUND");
      const { id, ...patch } = args;
      const updated = await prisma.creditCardAccount.update({
        where: { id },
        data: patch,
      });
      return { data: updated, targetId: updated.id, summary: `Updated credit card ${updated.cardName}` };
    },
  });

  registerReadTool(server, {
    name: "list_credit_card_transactions",
    title: "List Credit Card Transactions",
    description: "List credit card transactions with filters by card, statement period, allocation status, date range, and merchant search.",
    inputSchema: {
      creditCardId: z.string().min(1).optional(),
      statementYear: z.number().int().min(2000).max(2100).optional(),
      statementMonth: z.number().int().min(1).max(12).optional(),
      isAllocated: z.boolean().optional(),
      from: McpDateTimeSchema.optional(),
      to: McpDateTimeSchema.optional(),
      search: z.string().trim().max(120).optional(),
      limit: McpLimitSchema.optional(),
      offset: McpOffsetSchema.optional(),
    },
    handler: async (args) => {
      const limit = args.limit ?? 50;
      const offset = args.offset ?? 0;
      const where: Prisma.CreditCardTransactionWhereInput = {
        workspaceId: ctx.workspaceId,
        ...(args.creditCardId ? { creditCardId: args.creditCardId } : {}),
        ...(args.statementYear !== undefined ? { statementYear: args.statementYear } : {}),
        ...(args.statementMonth !== undefined ? { statementMonth: args.statementMonth } : {}),
        ...(args.isAllocated !== undefined ? { isAllocated: args.isAllocated } : {}),
        ...(args.search ? { subject: { contains: args.search } } : {}),
        ...(args.from || args.to
          ? {
              transactionDate: {
                ...(args.from ? { gte: parseMcpDateInput(args.from, "from") } : {}),
                ...(args.to ? { lte: parseMcpDateInput(args.to, "to") } : {}),
              },
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        prisma.creditCardTransaction.findMany({
          where,
          include: {
            creditCard: { select: { id: true, cardName: true, bankName: true, last4Digit: true } },
            ledgerLinks: { select: { id: true, transactionId: true, isProcessed: true, txDate: true } },
          },
          orderBy: [{ transactionDate: "desc" }, { createdAt: "desc" }],
          take: limit,
          skip: offset,
        }),
        prisma.creditCardTransaction.count({ where }),
      ]);
      return { total, limit, offset, hasMore: offset + items.length < total, items };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_credit_card_transaction",
    title: "Create Credit Card Transaction",
    description: "Create a credit card transaction entry in the workspace.",
    inputSchema: {
      creditCardId: z.string().min(1),
      transactionDate: McpDateTimeSchema,
      paymentDueDate: McpDateTimeSchema.nullable().optional(),
      statementMonth: z.number().int().min(1).max(12),
      statementYear: z.number().int().min(2000).max(2100),
      amountCents: McpPositiveCentsSchema,
      subject: z.string().trim().min(1).max(200),
      isInstallment: z.boolean().optional(),
      installmentNo: z.number().int().positive().nullable().optional(),
      totalInstallments: z.number().int().positive().nullable().optional(),
      budgetId: z.string().min(1).nullable().optional(),
      isAllocated: z.boolean().optional(),
    },
    handler: async (args) => {
      const card = await prisma.creditCardAccount.findFirst({
        where: { id: args.creditCardId, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!card) throw new McpAccessError(404, "Credit card not found in workspace.", "NOT_FOUND");
      const created = await prisma.creditCardTransaction.create({
        data: {
          workspaceId: ctx.workspaceId,
          creditCardId: args.creditCardId,
          transactionDate: parseMcpDateInput(args.transactionDate, "transactionDate"),
          paymentDueDate: args.paymentDueDate ? parseMcpDateInput(args.paymentDueDate, "paymentDueDate") : null,
          statementMonth: args.statementMonth,
          statementYear: args.statementYear,
          amountCents: args.amountCents,
          subject: args.subject,
          isInstallment: args.isInstallment ?? false,
          installmentNo: args.installmentNo ?? null,
          totalInstallments: args.totalInstallments ?? null,
          budgetId: args.budgetId ?? null,
          isAllocated: args.isAllocated ?? false,
        },
      });
      return { data: created, targetId: created.id, summary: `Created card transaction ${created.subject}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_credit_card_transaction",
    title: "Update Credit Card Transaction",
    description: "Update an existing credit card transaction.",
    inputSchema: {
      id: z.string().min(1),
      subject: z.string().trim().min(1).max(200).optional(),
      amountCents: McpPositiveCentsSchema.optional(),
      statementMonth: z.number().int().min(1).max(12).optional(),
      statementYear: z.number().int().min(2000).max(2100).optional(),
      transactionDate: McpDateTimeSchema.optional(),
      paymentDueDate: McpDateTimeSchema.nullable().optional(),
      isAllocated: z.boolean().optional(),
      budgetId: z.string().min(1).nullable().optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const existing = await prisma.creditCardTransaction.findFirst({
        where: { id: args.id, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Credit card transaction not found.", "NOT_FOUND");
      const updated = await prisma.creditCardTransaction.update({
        where: { id: args.id },
        data: {
          ...(args.subject !== undefined ? { subject: args.subject } : {}),
          ...(args.amountCents !== undefined ? { amountCents: args.amountCents } : {}),
          ...(args.statementMonth !== undefined ? { statementMonth: args.statementMonth } : {}),
          ...(args.statementYear !== undefined ? { statementYear: args.statementYear } : {}),
          ...(args.transactionDate !== undefined ? { transactionDate: parseMcpDateInput(args.transactionDate, "transactionDate") } : {}),
          ...(args.paymentDueDate !== undefined
            ? { paymentDueDate: args.paymentDueDate ? parseMcpDateInput(args.paymentDueDate, "paymentDueDate") : null }
            : {}),
          ...(args.isAllocated !== undefined ? { isAllocated: args.isAllocated } : {}),
          ...(args.budgetId !== undefined ? { budgetId: args.budgetId } : {}),
        },
      });
      return { data: updated, targetId: updated.id, summary: "Updated credit card transaction" };
    },
  });

  registerWriteTool(server, ctx, {
    name: "delete_credit_card_transaction",
    title: "Delete Credit Card Transaction",
    description: "Delete a credit card transaction that has not been posted to the ledger.",
    inputSchema: { id: z.string().min(1) },
    destructive: true,
    handler: async (args) => {
      const existing = await prisma.creditCardTransaction.findFirst({
        where: { id: args.id, workspaceId: ctx.workspaceId },
        select: { id: true, ledgerTransactions: { select: { id: true }, take: 1 } },
      });
      if (!existing) throw new McpAccessError(404, "Credit card transaction not found.", "NOT_FOUND");
      if (existing.ledgerTransactions.length > 0) {
        throw new McpAccessError(409, "Cannot delete a card transaction already linked to ledger transactions.", "CONFLICT");
      }
      await prisma.creditCardTransaction.delete({ where: { id: existing.id } });
      return { data: { deleted: true, id: existing.id }, targetId: existing.id, summary: "Deleted credit card transaction" };
    },
  });

  registerReadTool(server, {
    name: "list_card_alerts",
    title: "List Card Alert Stagings",
    description: "List staged credit card alert emails/messages including rawSubject, rawBody, parseStatus, extracted fields, and failureReason.",
    inputSchema: {
      parseStatus: z.string().trim().max(40).optional(),
      bankName: z.string().trim().max(120).optional(),
      creditCardId: z.string().min(1).optional(),
      search: z.string().trim().max(120).optional(),
      limit: McpLimitSchema.optional(),
      offset: McpOffsetSchema.optional(),
    },
    handler: async (args) => {
      const limit = args.limit ?? 50;
      const offset = args.offset ?? 0;
      const where: Prisma.CardAlertStagingWhereInput = {
        workspaceId: ctx.workspaceId,
        ...(args.parseStatus ? { parseStatus: args.parseStatus } : {}),
        ...(args.bankName ? { bankName: { contains: args.bankName } } : {}),
        ...(args.creditCardId ? { creditCardId: args.creditCardId } : {}),
        ...(args.search
          ? {
              OR: [
                { rawSubject: { contains: args.search } },
                { rawBody: { contains: args.search } },
                { merchant: { contains: args.search } },
              ],
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        prisma.cardAlertStaging.findMany({
          where,
          orderBy: [{ createdAt: "desc" }],
          take: limit,
          skip: offset,
        }),
        prisma.cardAlertStaging.count({ where }),
      ]);
      return { total, limit, offset, hasMore: offset + items.length < total, items };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_card_alert_status",
    title: "Update Card Alert Status",
    description: "Update the parseStatus or failureReason on a staged card alert.",
    inputSchema: {
      id: z.string().min(1),
      parseStatus: z.enum(["PENDING", "PARSED", "PROCESSING", "PROCESSED", "DUPLICATE", "FAILED"]),
      failureReason: z.string().max(500).nullable().optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const existing = await prisma.cardAlertStaging.findFirst({
        where: { id: args.id, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Card alert not found.", "NOT_FOUND");
      const updated = await prisma.cardAlertStaging.update({
        where: { id: existing.id },
        data: {
          parseStatus: args.parseStatus,
          ...(args.failureReason !== undefined ? { failureReason: args.failureReason } : {}),
        },
      });
      return { data: updated, targetId: updated.id, summary: `Set card alert status to ${args.parseStatus}` };
    },
  });

  registerReadTool(server, {
    name: "list_gmail_integrations",
    title: "List Gmail Integrations (Metadata)",
    description: "List Gmail integration sync metadata for the workspace. OAuth access/refresh tokens are strictly excluded.",
    inputSchema: {},
    handler: async () => {
      const integrations = await prisma.gmailIntegration.findMany({
        where: { workspaceId: ctx.workspaceId },
        select: {
          id: true,
          email: true,
          scope: true,
          isActive: true,
          lastSyncedAt: true,
          lastHistoryId: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { createdAt: "desc" },
      });
      return { count: integrations.length, integrations };
    },
  });
}

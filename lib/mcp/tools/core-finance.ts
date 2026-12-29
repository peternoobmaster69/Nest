import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { applyTransactionBudgetDelta } from "@/lib/budget-ledger";
import { getBankConsistency } from "@/lib/bank-consistency";
import {
  correctLedgerTransaction,
  createLedgerTransaction,
  executePosting,
  reverseLedgerTransaction,
} from "@/lib/domains/ledger";
import { prisma } from "@/lib/prisma";
import {
  McpAccessError,
  McpDateTimeSchema,
  McpLimitSchema,
  McpMoneyCentsSchema,
  McpNonNegativeCentsSchema,
  McpOffsetSchema,
  McpPositiveCentsSchema,
  parseMcpDateInput,
  type McpAuthContext,
} from "../contracts";
import { registerReadTool, registerWriteTool } from "./register";

const NamedFinanceRecordFields = {
  name: z.string().trim().min(1).max(120),
  icon: z.string().trim().max(32).nullable().optional(),
};
const FinanceRecordUpdateFields = {
  id: z.string().min(1),
  name: NamedFinanceRecordFields.name.optional(),
  icon: NamedFinanceRecordFields.icon,
};

async function assertFinanceReferenceInWorkspace(workspaceId: string, id: string, reference: "account" | "budget") {
  const query = { where: { id, workspaceId }, select: { id: true } } as const;
  const record = await (reference === "account"
    ? prisma.financialAccount.findFirst(query)
    : prisma.budgetEnvelope.findFirst(query));
  if (!record) {
    const label = reference === "account" ? "Financial account" : "Budget";
    throw new McpAccessError(404, `${label} not found in workspace.`, "NOT_FOUND");
  }
}

async function assertAccountTypeInWorkspace(workspaceId: string, accountTypeId?: string | null) {
  if (accountTypeId == null) return;
  const accountType = await prisma.accountType.findFirst({
    where: { id: accountTypeId, workspaceId },
    select: { id: true },
  });
  if (!accountType) throw new McpAccessError(404, "Account type not found in workspace.", "NOT_FOUND");
}

export function registerCoreFinanceTools(server: McpServer, ctx: McpAuthContext) {
  registerReadTool(server, {
    name: "get_workspace_info",
    title: "Get Workspace Info",
    description: "Get workspace settings, currency, default receivable account/budget, role, and MCP token permissions (excludes public share tokens and secrets).",
    inputSchema: {},
    handler: async () => {
      const workspace = await prisma.workspace.findUnique({
        where: { id: ctx.workspaceId },
        select: {
          id: true,
          name: true,
          baseCurrency: true,
          isShared: true,
          receivableDefaultAccountId: true,
          receivableDefaultBudgetId: true,
          publicNetWorthEnabled: true,
          sidebarMoneyPages: true,
          creditCardAutoRules: true,
          createdAt: true,
          updatedAt: true,
        },
      });
      if (!workspace) throw new McpAccessError(404, "Workspace not found.", "NOT_FOUND");
      return {
        workspace,
        access: {
          userId: ctx.userId,
          role: ctx.role,
          tokenScope: ctx.scope,
          canWrite: ctx.canWrite,
        },
      };
    },
  });

  registerReadTool(server, {
    name: "list_collaborators",
    title: "List Collaborators & Pending Invites",
    description: "List workspace members. Pending invitation metadata is available only to workspace owners (token hashes are excluded).",
    inputSchema: {},
    handler: async () => {
      const [members, invites] = await Promise.all([
        prisma.workspaceMember.findMany({
          where: { workspaceId: ctx.workspaceId },
          include: {
            user: { select: { id: true, name: true, email: true, image: true, lastSignedInAt: true } },
          },
          orderBy: { createdAt: "asc" },
        }),
        ctx.role === "OWNER" ? prisma.workspaceInvite.findMany({
          where: { workspaceId: ctx.workspaceId, status: "PENDING" },
          select: {
            id: true,
            invitedEmail: true,
            role: true,
            status: true,
            createdAt: true,
            expiresAt: true,
            invitedById: true,
          },
          orderBy: { createdAt: "desc" },
        }) : Promise.resolve([]),
      ]);
      return { members, pendingInvites: invites };
    },
  });

  if (ctx.role === "OWNER") registerReadTool(server, {
    name: "list_audit_logs",
    title: "List Workspace Audit Logs",
    description: "List workspace audit log entries for security, configuration, and MCP activity inspection.",
    inputSchema: {
      action: z.string().trim().max(100).optional(),
      limit: McpLimitSchema.optional(),
      offset: McpOffsetSchema.optional(),
    },
    handler: async (args) => {
      const limit = args.limit ?? 50;
      const offset = args.offset ?? 0;
      const where: Prisma.WorkspaceAuditLogWhereInput = {
        workspaceId: ctx.workspaceId,
        ...(args.action ? { action: args.action } : {}),
      };
      const [items, total] = await Promise.all([
        prisma.workspaceAuditLog.findMany({
          where,
          include: {
            actorUser: { select: { id: true, name: true, email: true } },
          },
          orderBy: { createdAt: "desc" },
          take: limit,
          skip: offset,
        }),
        prisma.workspaceAuditLog.count({ where }),
      ]);
      return { total, limit, offset, hasMore: offset + items.length < total, items };
    },
  });

  registerReadTool(server, {
    name: "list_notifications",
    title: "List In-App Notifications",
    description: "List in-app notifications for the token owner within this workspace.",
    inputSchema: {
      unreadOnly: z.boolean().optional(),
      limit: McpLimitSchema.optional(),
    },
    handler: async (args) => {
      const items = await prisma.inAppNotification.findMany({
        where: {
          userId: ctx.userId,
          OR: [{ workspaceId: ctx.workspaceId }, { workspaceId: null }],
          ...(args.unreadOnly ? { readAt: null } : {}),
        },
        orderBy: { updatedAt: "desc" },
        take: args.limit ?? 50,
      });
      return { count: items.length, items };
    },
  });

  registerWriteTool(server, ctx, {
    name: "mark_notification_read",
    title: "Mark Notification Read",
    description: "Mark an in-app notification as read for the token owner.",
    inputSchema: { id: z.string().min(1) },
    idempotent: true,
    handler: async (args) => {
      const existing = await prisma.inAppNotification.findFirst({
        where: {
          id: args.id,
          userId: ctx.userId,
          OR: [{ workspaceId: ctx.workspaceId }, { workspaceId: null }],
        },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Notification not found.", "NOT_FOUND");
      const updated = await prisma.inAppNotification.update({
        where: { id: existing.id },
        data: { readAt: new Date() },
      });
      return { data: updated, targetId: updated.id, summary: "Marked notification read" };
    },
  });

  registerReadTool(server, {
    name: "list_account_types",
    title: "List Account Types",
    description: "List configured account types for the workspace.",
    inputSchema: {},
    handler: async () => {
      const items = await prisma.accountType.findMany({
        where: { workspaceId: ctx.workspaceId },
        orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
      });
      return { count: items.length, items };
    },
  });

  registerReadTool(server, {
    name: "list_accounts",
    title: "List Financial Accounts",
    description: "List bank and financial accounts with balances, account type, and bank reconciliation status.",
    inputSchema: {
      includeInactive: z.boolean().optional(),
    },
    handler: async (args) => {
      const [accounts, consistency] = await Promise.all([
        prisma.financialAccount.findMany({
          where: {
            workspaceId: ctx.workspaceId,
            ...(args.includeInactive ? {} : { isActive: true }),
          },
          include: {
            accountType: { select: { id: true, label: true, color: true } },
          },
          orderBy: [{ isActive: "desc" }, { name: "asc" }],
        }),
        getBankConsistency(prisma, ctx.workspaceId).catch(() => null),
      ]);
      return { count: accounts.length, accounts, reconciliation: consistency };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_account",
    title: "Create Financial Account",
    description: "Create a new bank/financial account in the workspace.",
    inputSchema: {
      name: z.string().trim().min(1).max(120),
      bankName: z.string().trim().max(120).nullable().optional(),
      kind: z.string().trim().min(1).max(40).optional(),
      description: z.string().max(500).nullable().optional(),
      startingCents: McpMoneyCentsSchema.optional(),
      accountTypeId: z.string().min(1).nullable().optional(),
      isFromFamily: z.boolean().optional(),
    },
    handler: async (args) => {
      await assertAccountTypeInWorkspace(ctx.workspaceId, args.accountTypeId);
      const created = await prisma.financialAccount.create({
        data: {
          workspaceId: ctx.workspaceId,
          name: args.name,
          bankName: args.bankName ?? null,
          kind: args.kind ?? "BANK",
          description: args.description ?? null,
          startingCents: args.startingCents ?? 0,
          accountTypeId: args.accountTypeId ?? null,
          isFromFamily: args.isFromFamily ?? false,
        },
      });
      return { data: created, targetId: created.id, summary: `Created account ${created.name}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_account",
    title: "Update Financial Account",
    description: "Update a financial account's name, bank, balance, description, or active status.",
    inputSchema: {
      id: z.string().min(1),
      name: z.string().trim().min(1).max(120).optional(),
      bankName: z.string().trim().max(120).nullable().optional(),
      description: z.string().max(500).nullable().optional(),
      startingCents: McpMoneyCentsSchema.optional(),
      isActive: z.boolean().optional(),
      accountTypeId: z.string().min(1).nullable().optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const existing = await prisma.financialAccount.findFirst({
        where: { id: args.id, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Financial account not found.", "NOT_FOUND");
      await assertAccountTypeInWorkspace(ctx.workspaceId, args.accountTypeId);
      const { id, ...patch } = args;
      const updated = await prisma.financialAccount.update({ where: { id }, data: patch });
      return { data: updated, targetId: updated.id, summary: `Updated account ${updated.name}` };
    },
  });

  registerReadTool(server, {
    name: "list_budgets",
    title: "List Budgets / Sub-Accounts",
    description: "List budget envelopes (sub-accounts) including availableCents, targetCents, savings flag, and expense types.",
    inputSchema: {
      accountId: z.string().min(1).optional(),
      includeInactive: z.boolean().optional(),
    },
    handler: async (args) => {
      const budgets = await prisma.budgetEnvelope.findMany({
        where: {
          workspaceId: ctx.workspaceId,
          ...(args.accountId ? { accountId: args.accountId } : {}),
          ...(args.includeInactive ? {} : { isActive: true }),
        },
        include: {
          account: { select: { id: true, name: true, bankName: true } },
          expenseTypes: { orderBy: [{ sortOrder: "asc" }, { label: "asc" }] },
        },
        orderBy: [{ isActive: "desc" }, { name: "asc" }],
      });
      return { count: budgets.length, budgets };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_budget",
    title: "Create Budget / Sub-Account",
    description: "Create a new budget envelope (sub-account) linked to a bank account.",
    inputSchema: {
      accountId: z.string().min(1),
      ...NamedFinanceRecordFields,
      targetCents: McpNonNegativeCentsSchema.optional(),
      availableCents: McpMoneyCentsSchema.optional(),
      isSavings: z.boolean().optional(),
    },
    handler: async (args) => {
      await assertFinanceReferenceInWorkspace(ctx.workspaceId, args.accountId, "account");
      const created = await prisma.budgetEnvelope.create({
        data: {
          workspaceId: ctx.workspaceId,
          accountId: args.accountId,
          name: args.name,
          icon: args.icon ?? null,
          targetCents: args.targetCents ?? 0,
          availableCents: args.availableCents ?? 0,
          isSavings: args.isSavings ?? false,
          createdById: ctx.userId,
        },
      });
      return { data: created, targetId: created.id, summary: `Created budget ${created.name}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_budget",
    title: "Update Budget / Sub-Account",
    description: "Update a budget envelope's name, target, icon, savings flag, or active status (use transactions for balance changes).",
    inputSchema: {
      ...FinanceRecordUpdateFields,
      targetCents: McpNonNegativeCentsSchema.optional(),
      isSavings: z.boolean().optional(),
      isActive: z.boolean().optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const existing = await prisma.budgetEnvelope.findFirst({
        where: { id: args.id, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Budget not found.", "NOT_FOUND");
      const { id, ...patch } = args;
      const updated = await prisma.budgetEnvelope.update({ where: { id }, data: patch });
      return { data: updated, targetId: updated.id, summary: `Updated budget ${updated.name}` };
    },
  });

  registerReadTool(server, {
    name: "list_budget_templates",
    title: "List Budget Templates & Sources",
    description: "List recurring BudgetItems and BudgetSources configured for monthly budget planning.",
    inputSchema: {
      includeInactive: z.boolean().optional(),
    },
    handler: async (args) => {
      const activeFilter = args.includeInactive ? {} : { isActive: true };
      const [items, sources] = await Promise.all([
        prisma.budgetItem.findMany({
          where: { workspaceId: ctx.workspaceId, ...activeFilter },
          include: { destinationSubAccount: { select: { id: true, name: true } } },
          orderBy: [{ sortOrder: "asc" }, { title: "asc" }],
        }),
        prisma.budgetSource.findMany({
          where: { workspaceId: ctx.workspaceId, ...activeFilter },
          include: { owner: { select: { id: true, name: true, email: true } } },
          orderBy: [{ title: "asc" }],
        }),
      ]);
      return { items, sources };
    },
  });

  registerReadTool(server, {
    name: "get_monthly_budget_plan",
    title: "Get Monthly Budget Plan",
    description: "Get the monthly budget plan (sources, items, status) and legacy MonthlyBudget/MonthlyBudgetSource records for a given year/month.",
    inputSchema: {
      year: z.number().int().min(2000).max(2100),
      month: z.number().int().min(1).max(12),
    },
    handler: async (args) => {
      const [plan, monthlyBudgets, monthlySources] = await Promise.all([
        prisma.monthlyBudgetPlan.findUnique({
          where: { workspaceId_year_month: { workspaceId: ctx.workspaceId, year: args.year, month: args.month } },
          include: {
            sources: { orderBy: { sortOrder: "asc" } },
            items: {
              include: { destinationSubAccount: { select: { id: true, name: true } } },
              orderBy: { sortOrder: "asc" },
            },
          },
        }),
        prisma.monthlyBudget.findMany({
          where: { workspaceId: ctx.workspaceId, year: args.year, month: args.month },
          orderBy: { createdAt: "asc" },
        }),
        prisma.monthlyBudgetSource.findMany({
          where: { workspaceId: ctx.workspaceId, year: args.year, month: args.month },
          orderBy: { createdAt: "asc" },
        }),
      ]);
      return { plan, monthlyBudgets, monthlySources };
    },
  });

  registerReadTool(server, {
    name: "list_months",
    title: "List Months",
    description: "List workspace statement/calendar Month records.",
    inputSchema: {},
    handler: async () => {
      const months = await prisma.month.findMany({
        where: { workspaceId: ctx.workspaceId },
        orderBy: [{ sortOrder: "desc" }, { year: "desc" }, { month: "desc" }],
      });
      return { count: months.length, months };
    },
  });

  registerReadTool(server, {
    name: "list_transactions",
    title: "List Ledger Transactions",
    description: "List visible, non-reversed ledger transactions with full filtering, pagination, and credit/debit summary.",
    inputSchema: {
      accountId: z.string().min(1).optional(),
      budgetId: z.string().min(1).optional(),
      groupId: z.string().min(1).optional(),
      direction: z.enum(["DEBIT", "CREDIT"]).optional(),
      kind: z.string().trim().max(40).optional(),
      from: McpDateTimeSchema.optional(),
      to: McpDateTimeSchema.optional(),
      search: z.string().trim().max(120).optional(),
      includeReversed: z.boolean().optional(),
      limit: McpLimitSchema.optional(),
      offset: McpOffsetSchema.optional(),
    },
    handler: async (args) => {
      const limit = args.limit ?? 50;
      const offset = args.offset ?? 0;
      const where: Prisma.TransactionWhereInput = {
        workspaceId: ctx.workspaceId,
        ...(args.includeReversed ? {} : { voidedAt: null, kind: { not: "REVERSAL" } }),
        ...(args.accountId ? { accountId: args.accountId } : {}),
        ...(args.budgetId ? { budgetId: args.budgetId } : {}),
        ...(args.groupId ? { groupId: args.groupId } : {}),
        ...(args.direction ? { direction: args.direction } : {}),
        ...(args.kind ? { kind: args.kind } : {}),
        ...(args.from || args.to
          ? {
              date: {
                ...(args.from ? { gte: parseMcpDateInput(args.from, "from") } : {}),
                ...(args.to ? { lte: parseMcpDateInput(args.to, "to") } : {}),
              },
            }
          : {}),
        ...(args.search
          ? {
              OR: [
                { subject: { contains: args.search } },
                { details: { contains: args.search } },
                { notes: { contains: args.search } },
              ],
            }
          : {}),
      };
      const [items, total, summary] = await Promise.all([
        prisma.transaction.findMany({
          where,
          include: {
            account: { select: { id: true, name: true, bankName: true } },
            budget: { select: { id: true, name: true } },
            group: { select: { id: true, name: true, icon: true } },
          },
          orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
          take: limit,
          skip: offset,
        }),
        prisma.transaction.count({ where }),
        prisma.transaction.groupBy({
          by: ["direction"],
          where,
          _sum: { amountCents: true },
        }),
      ]);
      const creditCents = summary.find((row) => row.direction === "CREDIT")?._sum.amountCents ?? 0;
      const debitCents = summary.find((row) => row.direction === "DEBIT")?._sum.amountCents ?? 0;
      return { total, limit, offset, hasMore: offset + items.length < total, summary: { creditCents, debitCents, netCents: creditCents - debitCents }, items };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_transaction",
    title: "Create Ledger Transaction",
    description: "Create a ledger transaction using Nest's idempotent posting service and update the linked sub-account balance atomically.",
    inputSchema: {
      accountId: z.string().min(1),
      budgetId: z.string().min(1),
      groupId: z.string().min(1).nullable().optional(),
      subject: z.string().trim().min(1).max(120),
      amountCents: McpPositiveCentsSchema,
      budgetOperation: z.enum(["DEDUCT", "ADD"]),
      date: McpDateTimeSchema,
      details: z.string().max(500).nullable().optional(),
      notes: z.string().max(4000).nullable().optional(),
      idempotencyKey: z.string().trim().min(8).max(191).optional(),
    },
    handler: async (args) => {
      const account = await prisma.financialAccount.findFirst({
        where: { id: args.accountId, workspaceId: ctx.workspaceId, isActive: true },
        select: { id: true },
      });
      if (!account) throw new McpAccessError(404, "Active financial account not found in workspace.", "NOT_FOUND");
      const direction = args.budgetOperation === "ADD" ? "CREDIT" : "DEBIT";
      const kind = args.budgetOperation === "ADD" ? "ADJUSTMENT" : "EXPENSE";
      const posting = await executePosting(
        {
          workspaceId: ctx.workspaceId,
          operation: "TRANSACTION_CREATE",
          idempotencyKey: args.idempotencyKey ?? `mcp-${randomUUID()}`,
          actorUserId: ctx.userId,
          sourceType: "MCP_TOOL",
          request: args,
        },
        async (db, postingGroupId) => {
          const budget = await db.budgetEnvelope.findFirst({
            where: { id: args.budgetId, workspaceId: ctx.workspaceId, isActive: true },
            select: { id: true, accountId: true },
          });
          if (!budget) throw new McpAccessError(404, "Active budget not found in workspace.", "NOT_FOUND");
          if (budget.accountId !== args.accountId) {
            throw new McpAccessError(400, "Selected budget belongs to a different bank account.", "INVALID_INPUT");
          }
          if (args.groupId) {
            const group = await db.transactionGroup.findFirst({
              where: { id: args.groupId, workspaceId: ctx.workspaceId, budgetId: args.budgetId },
              select: { id: true },
            });
            if (!group) throw new McpAccessError(400, "Selected group does not belong to this sub-account.", "INVALID_INPUT");
          }
          const tx = await createLedgerTransaction(db, postingGroupId, {
            workspaceId: ctx.workspaceId,
            accountId: args.accountId,
            budgetId: args.budgetId,
            subject: args.subject,
            amountCents: args.amountCents,
            direction,
            kind,
            date: parseMcpDateInput(args.date, "date"),
            details: args.details ?? undefined,
            notes: args.notes ?? undefined,
            isSynced: false,
            isFromFamily: false,
          });
          const linkedTx = args.groupId
            ? await db.transaction.update({ where: { id: tx.id }, data: { groupId: args.groupId } })
            : tx;
          const [updatedBudget] = await applyTransactionBudgetDelta(db, {
            nextBudgetId: budget.id,
            nextDirection: linkedTx.direction,
            nextAmountCents: linkedTx.amountCents,
          });
          return { tx: linkedTx, updatedBudget };
        },
      );
      return {
        data: { ...posting.result, postingGroupId: posting.postingGroupId, replayed: posting.replayed },
        targetId: posting.result.tx.id,
        summary: `Created ${direction} transaction ${args.subject}`,
      };
    },
  });

  registerWriteTool(server, ctx, {
    name: "correct_transaction",
    title: "Correct Ledger Transaction",
    description: "Correct a posted transaction via reversal + replacement using Nest's posting ledger.",
    inputSchema: {
      transactionId: z.string().min(1),
      reason: z.string().trim().min(1).max(500).optional(),
      subject: z.string().trim().min(1).max(120).optional(),
      amountCents: McpPositiveCentsSchema.optional(),
      direction: z.enum(["DEBIT", "CREDIT"]).optional(),
      kind: z.enum(["EXPENSE", "INCOME", "ADJUSTMENT"]).optional(),
      details: z.string().max(500).nullable().optional(),
      notes: z.string().max(4000).nullable().optional(),
      date: McpDateTimeSchema.optional(),
      budgetId: z.string().min(1).nullable().optional(),
      groupId: z.string().min(1).nullable().optional(),
      idempotencyKey: z.string().trim().min(8).max(191).optional(),
    },
    handler: async (args) => {
      const existing = await prisma.transaction.findFirst({
        where: { id: args.transactionId, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Transaction not found in workspace.", "NOT_FOUND");
      const posting = await correctLedgerTransaction({
        transactionId: existing.id,
        actorUserId: ctx.userId,
        reason: args.reason ?? "MCP correction",
        idempotencyKey: args.idempotencyKey ?? `mcp-corr-${randomUUID()}`,
        replacement: {
          ...(args.subject !== undefined ? { subject: args.subject } : {}),
          ...(args.amountCents !== undefined ? { amountCents: args.amountCents } : {}),
          ...(args.direction !== undefined ? { direction: args.direction } : {}),
          ...(args.kind !== undefined ? { kind: args.kind } : {}),
          ...(args.details !== undefined ? { details: args.details } : {}),
          ...(args.notes !== undefined ? { notes: args.notes } : {}),
          ...(args.date !== undefined ? { date: parseMcpDateInput(args.date, "date") } : {}),
          ...(args.budgetId !== undefined ? { budgetId: args.budgetId } : {}),
          ...(args.groupId !== undefined ? { groupId: args.groupId } : {}),
        },
      });
      return {
        data: { ...posting.result, postingGroupId: posting.postingGroupId, replayed: posting.replayed },
        targetId: existing.id,
        summary: `Corrected transaction ${existing.id}`,
      };
    },
  });

  registerWriteTool(server, ctx, {
    name: "reverse_transaction",
    title: "Reverse Ledger Transaction",
    description: "Reverse (void) a posted transaction with an offsetting reversal entry via Nest's posting ledger.",
    inputSchema: {
      transactionId: z.string().min(1),
      reason: z.string().trim().min(1).max(500),
      idempotencyKey: z.string().trim().min(8).max(191).optional(),
    },
    destructive: true,
    handler: async (args) => {
      const existing = await prisma.transaction.findFirst({
        where: { id: args.transactionId, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Transaction not found in workspace.", "NOT_FOUND");
      const posting = await reverseLedgerTransaction({
        transactionId: existing.id,
        actorUserId: ctx.userId,
        reason: args.reason,
        idempotencyKey: args.idempotencyKey ?? `mcp-rev-${randomUUID()}`,
      });
      return {
        data: { ...posting.result, postingGroupId: posting.postingGroupId, replayed: posting.replayed },
        targetId: existing.id,
        summary: `Reversed transaction ${existing.id}`,
      };
    },
  });

  registerReadTool(server, {
    name: "list_transaction_groups",
    title: "List Transaction Groups",
    description: "List transaction groups (e.g., trips, projects, events) and transaction counts.",
    inputSchema: {
      budgetId: z.string().min(1).optional(),
    },
    handler: async (args) => {
      const groups = await prisma.transactionGroup.findMany({
        where: {
          workspaceId: ctx.workspaceId,
          ...(args.budgetId ? { budgetId: args.budgetId } : {}),
        },
        include: {
          budget: { select: { id: true, name: true } },
          _count: { select: { transactions: true } },
        },
        orderBy: [{ updatedAt: "desc" }],
      });
      return { count: groups.length, groups };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_transaction_group",
    title: "Create Transaction Group",
    description: "Create a transaction group under a budget sub-account.",
    inputSchema: {
      budgetId: z.string().min(1),
      ...NamedFinanceRecordFields,
    },
    handler: async (args) => {
      await assertFinanceReferenceInWorkspace(ctx.workspaceId, args.budgetId, "budget");
      const created = await prisma.transactionGroup.create({
        data: {
          workspaceId: ctx.workspaceId,
          budgetId: args.budgetId,
          name: args.name,
          icon: args.icon ?? null,
        },
      });
      return { data: created, targetId: created.id, summary: `Created transaction group ${created.name}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_transaction_group",
    title: "Update Transaction Group",
    description: "Rename or change the icon of a transaction group.",
    inputSchema: FinanceRecordUpdateFields,
    idempotent: true,
    handler: async (args) => {
      const existing = await prisma.transactionGroup.findFirst({
        where: { id: args.id, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Transaction group not found.", "NOT_FOUND");
      const { id, ...patch } = args;
      const updated = await prisma.transactionGroup.update({ where: { id }, data: patch });
      return { data: updated, targetId: updated.id, summary: `Updated transaction group ${updated.name}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "delete_transaction_group",
    title: "Delete Transaction Group",
    description: "Delete a transaction group (linked transactions are kept and ungrouped).",
    inputSchema: { id: z.string().min(1) },
    destructive: true,
    handler: async (args) => {
      const deleted = await prisma.transactionGroup.deleteMany({
        where: { id: args.id, workspaceId: ctx.workspaceId },
      });
      if (deleted.count !== 1) throw new McpAccessError(404, "Transaction group not found.", "NOT_FOUND");
      return { data: { deleted: true, id: args.id }, targetId: args.id, summary: "Deleted transaction group" };
    },
  });

  registerReadTool(server, {
    name: "list_receivables",
    title: "List Receivables",
    description: "List workspace receivables with status filter and linked account/budget metadata.",
    inputSchema: {
      status: z.enum(["OPEN", "PARTIAL", "PAID", "VOID"]).optional(),
      search: z.string().trim().max(120).optional(),
      limit: McpLimitSchema.optional(),
      offset: McpOffsetSchema.optional(),
    },
    handler: async (args) => {
      const limit = args.limit ?? 50;
      const offset = args.offset ?? 0;
      const where: Prisma.ReceivableWhereInput = {
        workspaceId: ctx.workspaceId,
        ...(args.status ? { status: args.status } : {}),
        ...(args.search
          ? {
              OR: [
                { title: { contains: args.search } },
                { remarkTogether: { contains: args.search } },
                { notes: { contains: args.search } },
              ],
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        prisma.receivable.findMany({
          where,
          include: {
            account: { select: { id: true, name: true } },
            budget: { select: { id: true, name: true, availableCents: true } },
          },
          orderBy: [{ date: "desc" }, { createdAt: "desc" }],
          take: limit,
          skip: offset,
        }),
        prisma.receivable.count({ where }),
      ]);
      return { total, limit, offset, hasMore: offset + items.length < total, items };
    },
  });

  registerWriteTool(server, ctx, {
    name: "create_receivable",
    title: "Create Receivable",
    description: "Create a receivable record in the workspace.",
    inputSchema: {
      title: z.string().trim().min(1).max(120),
      amountCents: McpPositiveCentsSchema,
      date: McpDateTimeSchema,
      transactionDate: McpDateTimeSchema.nullable().optional(),
      remarks: z.string().max(500).nullable().optional(),
      notes: z.string().max(4000).nullable().optional(),
      accountId: z.string().min(1).nullable().optional(),
      budgetId: z.string().min(1).nullable().optional(),
      status: z.enum(["OPEN", "PARTIAL", "PAID", "VOID"]).optional(),
    },
    handler: async (args) => {
      const accountId = args.accountId ?? null;
      const budgetId = args.budgetId ?? null;
      if (budgetId && !accountId) {
        throw new McpAccessError(400, "Select a deduction account before selecting a sub-account.", "INVALID_INPUT");
      }
      if (accountId) {
        const account = await prisma.financialAccount.findFirst({
          where: { id: accountId, workspaceId: ctx.workspaceId, kind: "BANK", isActive: true },
          select: { id: true },
        });
        if (!account) throw new McpAccessError(404, "Active deduction bank account not found in workspace.", "NOT_FOUND");
      }
      if (budgetId && accountId) {
        const budget = await prisma.budgetEnvelope.findFirst({
          where: { id: budgetId, workspaceId: ctx.workspaceId, accountId, isActive: true },
          select: { id: true },
        });
        if (!budget) throw new McpAccessError(404, "Active deduction sub-account not found for this bank account.", "NOT_FOUND");
      }
      const created = await prisma.receivable.create({
        data: {
          workspaceId: ctx.workspaceId,
          title: args.title,
          amountCents: args.amountCents,
          date: parseMcpDateInput(args.date, "date"),
          transactionDate: args.transactionDate ? parseMcpDateInput(args.transactionDate, "transactionDate") : null,
          remarkTogether: args.remarks ?? null,
          notes: args.notes ?? null,
          accountId,
          budgetId,
          sourceWorkspaceId: accountId ? ctx.workspaceId : null,
          sourceAccountId: accountId,
          sourceBudgetId: budgetId,
          status: args.status ?? "OPEN",
        },
      });
      return { data: created, targetId: created.id, summary: `Created receivable ${created.title}` };
    },
  });

  registerWriteTool(server, ctx, {
    name: "update_receivable",
    title: "Update Receivable",
    description: "Update a receivable's title, amount, remarks, notes, or status.",
    inputSchema: {
      id: z.string().min(1),
      title: z.string().trim().min(1).max(120).optional(),
      amountCents: McpPositiveCentsSchema.optional(),
      remarks: z.string().max(500).nullable().optional(),
      notes: z.string().max(4000).nullable().optional(),
      status: z.enum(["OPEN", "PARTIAL", "PAID", "VOID"]).optional(),
    },
    idempotent: true,
    handler: async (args) => {
      const existing = await prisma.receivable.findFirst({
        where: { id: args.id, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (!existing) throw new McpAccessError(404, "Receivable not found.", "NOT_FOUND");
      const updated = await prisma.receivable.update({
        where: { id: existing.id },
        data: {
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.amountCents !== undefined ? { amountCents: args.amountCents } : {}),
          ...(args.remarks !== undefined ? { remarkTogether: args.remarks } : {}),
          ...(args.notes !== undefined ? { notes: args.notes } : {}),
          ...(args.status !== undefined ? { status: args.status } : {}),
        },
      });
      return { data: updated, targetId: updated.id, summary: `Updated receivable ${updated.title}` };
    },
  });
}

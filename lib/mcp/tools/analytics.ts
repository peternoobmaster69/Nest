import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { executeAskNestTool } from "@/lib/ai/ask-nest-tools";
import type { McpAuthContext } from "../contracts";
import { McpIsoDateSchema } from "../contracts";
import { registerReadTool } from "./register";

const NullableDate = McpIsoDateSchema.nullable().optional();
const NullableString = z.string().trim().min(1).max(120).nullable().optional();

async function runAskNest(ctx: McpAuthContext, name: string, args: Record<string, unknown>) {
  const result = await executeAskNestTool(name, args, {
    workspaceId: ctx.workspaceId,
    userId: ctx.userId,
    currency: ctx.currency,
    callId: `mcp-${randomUUID()}`,
  });
  return result.output;
}

export function registerAnalyticsTools(server: McpServer, ctx: McpAuthContext) {
  registerReadTool(server, {
    name: "get_financial_snapshot",
    title: "Financial Snapshot",
    description: "Get a high-level snapshot of cash flow, bank reconciliation, budgets, open receivables, and outstanding credit-card statements for a date range.",
    inputSchema: {
      start_date: NullableDate.describe("Inclusive YYYY-MM-DD start date, or null for the first day of the current month."),
      end_date: NullableDate.describe("Inclusive YYYY-MM-DD end date, or null for today."),
    },
    handler: (args) => runAskNest(ctx, "get_financial_snapshot", {
      start_date: args.start_date ?? null,
      end_date: args.end_date ?? null,
    }),
  });

  registerReadTool(server, {
    name: "compare_spending",
    title: "Compare Spending",
    description: "Compare debit spending between two explicit date ranges with optional account or budget name filters.",
    inputSchema: {
      period_a_start: McpIsoDateSchema,
      period_a_end: McpIsoDateSchema,
      period_b_start: McpIsoDateSchema,
      period_b_end: McpIsoDateSchema,
      account_name: NullableString,
      budget_name: NullableString,
    },
    handler: (args) => runAskNest(ctx, "compare_spending", {
      period_a_start: args.period_a_start,
      period_a_end: args.period_a_end,
      period_b_start: args.period_b_start,
      period_b_end: args.period_b_end,
      account_name: args.account_name ?? null,
      budget_name: args.budget_name ?? null,
    }),
  });

  registerReadTool(server, {
    name: "get_spending_breakdown",
    title: "Spending Breakdown",
    description: "Group debit spending by sub-account and month or year over a bounded date range.",
    inputSchema: {
      start_date: McpIsoDateSchema,
      end_date: McpIsoDateSchema,
      granularity: z.enum(["MONTH", "YEAR"]),
      account_name: NullableString,
      budget_name: NullableString,
    },
    handler: (args) => runAskNest(ctx, "get_spending_breakdown", {
      start_date: args.start_date,
      end_date: args.end_date,
      granularity: args.granularity,
      account_name: args.account_name ?? null,
      budget_name: args.budget_name ?? null,
    }),
  });

  registerReadTool(server, {
    name: "explain_reconciliation",
    title: "Explain Bank Reconciliation",
    description: "Get bank account balances, linked sub-account totals, and exact reconciliation discrepancies.",
    inputSchema: {
      account_name: NullableString,
    },
    handler: (args) => runAskNest(ctx, "explain_reconciliation", {
      account_name: args.account_name ?? null,
    }),
  });

  registerReadTool(server, {
    name: "get_card_obligations",
    title: "Credit Card Obligations",
    description: "Get outstanding credit-card statement balances and payment due dates.",
    inputSchema: {
      before_date: NullableDate,
    },
    handler: (args) => runAskNest(ctx, "get_card_obligations", {
      before_date: args.before_date ?? null,
    }),
  });

  registerReadTool(server, {
    name: "get_budget_vs_actual",
    title: "Budget vs Actual",
    description: "Compare a monthly budget plan with actual recorded debit spending by sub-account.",
    inputSchema: {
      year: z.number().int().min(2000).max(2100),
      month: z.number().int().min(1).max(12),
      budget_name: NullableString,
    },
    handler: (args) => runAskNest(ctx, "get_budget_vs_actual", {
      year: args.year,
      month: args.month,
      budget_name: args.budget_name ?? null,
    }),
  });

  registerReadTool(server, {
    name: "get_top_spending_drivers",
    title: "Top Spending Drivers",
    description: "Rank the largest debit-spending drivers by sub-account or normalized merchant.",
    inputSchema: {
      start_date: McpIsoDateSchema,
      end_date: McpIsoDateSchema,
      dimension: z.enum(["SUB_ACCOUNT", "MERCHANT"]),
      account_name: NullableString,
      budget_name: NullableString,
      limit: z.number().int().min(1).max(20).optional(),
    },
    handler: (args) => runAskNest(ctx, "get_top_spending_drivers", {
      start_date: args.start_date,
      end_date: args.end_date,
      dimension: args.dimension,
      account_name: args.account_name ?? null,
      budget_name: args.budget_name ?? null,
      limit: args.limit ?? 10,
    }),
  });

  registerReadTool(server, {
    name: "find_recurring_spend",
    title: "Find Recurring Spend",
    description: "Detect repeated recorded debit merchants inside a bounded date range.",
    inputSchema: {
      start_date: McpIsoDateSchema,
      end_date: McpIsoDateSchema,
      account_name: NullableString,
      budget_name: NullableString,
      min_occurrences: z.number().int().min(2).max(24).optional(),
      limit: z.number().int().min(1).max(20).optional(),
    },
    handler: (args) => runAskNest(ctx, "find_recurring_spend", {
      start_date: args.start_date,
      end_date: args.end_date,
      account_name: args.account_name ?? null,
      budget_name: args.budget_name ?? null,
      min_occurrences: args.min_occurrences ?? 2,
      limit: args.limit ?? 10,
    }),
  });

  registerReadTool(server, {
    name: "get_investment_summary",
    title: "Investment Summary",
    description: "Get recorded investment account values, portfolio totals, and confirmed CIO exposures as of a date.",
    inputSchema: {
      account_name: NullableString,
      as_of_date: NullableDate,
    },
    handler: (args) => runAskNest(ctx, "get_investment_summary", {
      account_name: args.account_name ?? null,
      as_of_date: args.as_of_date ?? null,
    }),
  });

  registerReadTool(server, {
    name: "get_cio_overview",
    title: "CIO Overview",
    description: "Get the deterministic Nest CIO overview including assets, allocation, liquidity, recurring flows, retirement readiness, and policy exceptions.",
    inputSchema: { as_of_date: NullableDate },
    handler: (args) => runAskNest(ctx, "get_cio_overview", { as_of_date: args.as_of_date ?? null }),
  });

  registerReadTool(server, {
    name: "get_cio_policy_status",
    title: "CIO Policy Status",
    description: "Get configured investment policy limits and deterministic policy exceptions.",
    inputSchema: { as_of_date: NullableDate },
    handler: (args) => runAskNest(ctx, "get_cio_policy_status", { as_of_date: args.as_of_date ?? null }),
  });

  registerReadTool(server, {
    name: "get_cio_strategy_recommendations",
    title: "CIO Strategy Recommendations",
    description: "Get deterministic household strategy recommendations (never executes trades or picks individual securities).",
    inputSchema: { as_of_date: NullableDate },
    handler: (args) => runAskNest(ctx, "get_cio_strategy_recommendations", { as_of_date: args.as_of_date ?? null }),
  });

  registerReadTool(server, {
    name: "get_cio_advisor_brief",
    title: "CIO Advisor Brief",
    description: "Get the comprehensive deterministic CIO advisory brief covering drift, liquidity, contribution pace, and retirement levers.",
    inputSchema: { as_of_date: NullableDate },
    handler: (args) => runAskNest(ctx, "get_cio_advisor_brief", { as_of_date: args.as_of_date ?? null }),
  });

  registerReadTool(server, {
    name: "run_cio_retirement_projection",
    title: "CIO Retirement Projection",
    description: "Run deterministic bear/base/bull retirement projection with optional temporary overrides.",
    inputSchema: {
      as_of_date: NullableDate,
      annual_external_contribution_cents: z.number().int().nullable().optional(),
      target_retirement_age: z.number().int().min(18).max(120).nullable().optional(),
      target_retirement_date: NullableDate,
    },
    handler: (args) => runAskNest(ctx, "run_cio_retirement_projection", {
      as_of_date: args.as_of_date ?? null,
      annual_external_contribution_cents: args.annual_external_contribution_cents ?? null,
      target_retirement_age: args.target_retirement_age ?? null,
      target_retirement_date: args.target_retirement_date ?? null,
    }),
  });

  registerReadTool(server, {
    name: "plan_cio_new_money",
    title: "Plan CIO New Money",
    description: "Calculate how to split a hypothetical amount of new investable money across confirmed asset-class bands.",
    inputSchema: {
      as_of_date: NullableDate,
      amount_cents: z.number().int().positive(),
    },
    handler: (args) => runAskNest(ctx, "plan_cio_new_money", {
      as_of_date: args.as_of_date ?? null,
      amount_cents: args.amount_cents,
    }),
  });
}

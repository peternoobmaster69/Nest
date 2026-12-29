import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { prisma } from "@/lib/prisma";
import type { McpAuthContext } from "./contracts";
import { registerAnalyticsTools } from "./tools/analytics";
import { registerCardsAndAlertsTools } from "./tools/cards-and-alerts";
import { registerCoreFinanceTools } from "./tools/core-finance";
import { registerInvestmentsAndCioTools } from "./tools/investments-and-cio";
import { registerRewardsNotesLegacyTools } from "./tools/rewards-notes-legacy";

export const NEST_MCP_SERVER_INFO = {
  name: "nest-finance",
  version: "2.0.0",
};

const WRITE_INSTRUCTIONS = [
  "Every write tool first returns a preview of the requested changes without applying them.",
  "Show the preview to the user and obtain explicit approval before repeating the same tool and arguments with confirmation: { token: confirmationToken, confirmed: true }.",
  "Confirmation tokens expire after ten minutes and can be used only once. Changed arguments require a new preview and approval.",
  "Previews describe the exact request; they do not simulate the mutation or calculate before/after balances. Use read tools for current data.",
  "After a lost response or a used-confirmation error, check current records and audit outcomes before requesting another preview; never repeat an uncertain or completed mutation automatically.",
  "Use create_transaction/correct_transaction/reverse_transaction for ledger mutations so sub-account balances and posting history stay consistent.",
].join(" ");

export function createNestMcpServer(ctx: McpAuthContext): McpServer {
  const server = new McpServer(NEST_MCP_SERVER_INFO, {
    instructions: [
      `Connected to Nest workspace ${ctx.workspaceId} (base currency: ${ctx.currency}, role: ${ctx.role}, token scope: ${ctx.scope}).`,
      "All monetary values stored in Nest are integer cents (e.g. 1250 = 12.50).",
      "Always preserve workspace scoping. Never assume or fabricate balances; call the read tools for authoritative totals.",
      ctx.canWrite
        ? WRITE_INSTRUCTIONS
        : "This connection is read-only. Create a WRITE token in Nest Settings to enable mutations.",
    ].join(" "),
  });

  registerCoreFinanceTools(server, ctx);
  registerCardsAndAlertsTools(server, ctx);
  registerInvestmentsAndCioTools(server, ctx);
  registerRewardsNotesLegacyTools(server, ctx);
  registerAnalyticsTools(server, ctx);

  server.registerResource(
    "workspace-data-map",
    "nest://workspace/data-map",
    {
      title: "Nest MCP Data Map",
      description: "Overview of all Nest workspace data domains exposed via MCP and which sensitive tables are excluded.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            {
              workspaceId: ctx.workspaceId,
              currency: ctx.currency,
              role: ctx.role,
              tokenScope: ctx.scope,
              canWrite: ctx.canWrite,
              domains: [
                "workspace",
                "collaborators",
                "audit_logs",
                "notifications",
                "accounts",
                "account_types",
                "budgets",
                "budget_templates",
                "monthly_budget_plans",
                "months",
                "transactions",
                "transaction_groups",
                "receivables",
                "credit_cards",
                "credit_card_transactions",
                "card_alert_stagings",
                "gmail_integration_metadata",
                "investments",
                "cio_profile_policy_positions_flows_exposures",
                "cio_strategy_reports",
                "frequent_flyer_accounts",
                "mile_programs_and_redemptions",
                "hotel_reward_accounts",
                "credit_card_rewards",
                "point_conversions",
                "notes_and_note_lists",
                "salary_and_usd_entries",
                "ask_nest_history_and_memories",
                "background_jobs_metadata",
                "analytics_snapshots_and_cio_projections",
              ],
              excludedForSecurity: [
                "OAuth tokens (Account, GmailIntegration tokens)",
                "Session/LoginSession/VerificationToken",
                "PasskeyCredential/WebAuthnChallenge/PushSubscription",
                "publicNetWorthToken, WorkspaceInvite.tokenHash, McpAccessToken.tokenHash",
                "IntegrationOAuthState.pkceVerifier, BackgroundJob.leaseToken",
              ],
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  server.registerResource(
    "workspace-summary",
    "nest://workspace/summary",
    {
      title: "Nest Workspace Summary",
      description: "Live record counts and settings summary for the authenticated workspace.",
      mimeType: "application/json",
    },
    async (uri) => {
      const [
        workspace,
        accountCount,
        budgetCount,
        transactionCount,
        creditCardCount,
        cardTransactionCount,
        cardAlertCount,
        receivableCount,
        investmentCount,
        noteCount,
      ] = await Promise.all([
        prisma.workspace.findUnique({
          where: { id: ctx.workspaceId },
          select: { id: true, name: true, baseCurrency: true, isShared: true, updatedAt: true },
        }),
        prisma.financialAccount.count({ where: { workspaceId: ctx.workspaceId, isActive: true } }),
        prisma.budgetEnvelope.count({ where: { workspaceId: ctx.workspaceId, isActive: true } }),
        prisma.transaction.count({ where: { workspaceId: ctx.workspaceId, voidedAt: null, kind: { not: "REVERSAL" } } }),
        prisma.creditCardAccount.count({ where: { workspaceId: ctx.workspaceId, isActive: true } }),
        prisma.creditCardTransaction.count({ where: { workspaceId: ctx.workspaceId } }),
        prisma.cardAlertStaging.count({ where: { workspaceId: ctx.workspaceId } }),
        prisma.receivable.count({ where: { workspaceId: ctx.workspaceId } }),
        prisma.investmentAccount.count({ where: { workspaceId: ctx.workspaceId } }),
        prisma.note.count({ where: { workspaceId: ctx.workspaceId, isDeleted: false } }),
      ]);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                workspace,
                counts: {
                  activeAccounts: accountCount,
                  activeBudgets: budgetCount,
                  transactions: transactionCount,
                  activeCreditCards: creditCardCount,
                  creditCardTransactions: cardTransactionCount,
                  cardAlertStagings: cardAlertCount,
                  receivables: receivableCount,
                  investmentAccounts: investmentCount,
                  notes: noteCount,
                },
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  return server;
}

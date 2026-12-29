---
title: MCP Server API
description: Streamable HTTP Model Context Protocol endpoint for workspace-scoped access to Nest data and mutations.
audience: [engineers, operators, users]
status: living
source_of_truth: true
last_updated: 2026-12-30
---

# MCP Server (`/api/mcp`)

Nest exposes a stateless **Streamable HTTP** MCP server at `POST /api/mcp`.

## Authentication

- Tokens are managed in **Settings -> Data -> MCP Server & Access Tokens** (`GET /api/mcp/tokens`, `POST /api/mcp/tokens`, `DELETE /api/mcp/tokens/{id}`).
- Each token is prefixed with `nest_mcp_`, stored only as a SHA-256 hash in `McpAccessToken`, and scoped to a single workspace.
- Pass the token via `Authorization: Bearer nest_mcp_...`. Cookies are never accepted on `/api/mcp`.
- Token scopes:
  - `READ`: Exposes read-only tools and resources only.
  - `WRITE`: Exposes read tools and the preview/confirm workflow for write tools, still bounded by the token owner's **live** workspace role (`EDITOR` or `OWNER`).
- Pending invitations and audit logs remain restricted to workspace owners. Related account types, note lists, and receivable source accounts/budgets must belong to the token's workspace.

## Preview and Confirm Writes

Every write tool uses the same two-step workflow. Calling a write tool without `confirmation` returns a preview of the exact requested tool and validated arguments. It does not invoke the mutation handler or create a mutation audit record.

The preview contains `status: "PREVIEW"`, `tool`, `title`, `description`, `workspaceId`, `currency`, `arguments`, `destructive`, `confirmationToken`, `expiresAt`, and `instructions`. Show the requested changes, workspace, currency, and any destructive effect to the user and obtain their explicit approval before confirming. The preview describes the request; it does not calculate before/after balances or simulate the mutation. Current record references and domain constraints are checked when the mutation runs. Use read tools to inspect current records when the user needs that context.

For example, first call `create_transaction` with:

```json
{
  "accountId": "account_id",
  "budgetId": "budget_id",
  "subject": "Groceries",
  "amountCents": 1250,
  "budgetOperation": "DEDUCT",
  "date": "2026-12-30"
}
```

After the user approves the returned preview, repeat the same tool call with the unchanged arguments and the returned confirmation token:

```json
{
  "accountId": "account_id",
  "budgetId": "budget_id",
  "subject": "Groceries",
  "amountCents": 1250,
  "budgetOperation": "DEDUCT",
  "date": "2026-12-30",
  "confirmation": {
    "token": "<confirmationToken from the preview>",
    "confirmed": true
  }
}
```

Confirmation tokens expire after ten minutes. A signed token binds the tool, validated arguments, MCP access token, user, workspace, and currency. Changing the request, switching tokens or workspaces, or letting the preview expire requires a new preview and approval. Nest checks the access token and workspace membership again on the confirmation request, so an old preview cannot restore revoked access or a lost role. The server enforces this protocol; the MCP client is responsible for presenting the preview and obtaining the person's consent. A confirmation request alone is not proof of a human interaction.

Before executing a confirmed write, Nest inserts a `MCP_TOOL_WRITE` audit record with a `STARTED` outcome and a unique ID derived from that confirmation. The database uniqueness constraint allows only one attempt to claim the confirmation, including concurrent requests on different server instances. A used confirmation cannot run again. If audit insertion fails, that request does not invoke the mutation handler.

The audit record is then updated to `SUCCEEDED` or `FAILED`; `STARTED` means the final outcome is unknown. Once the attempt reaches `STARTED`, its confirmation remains consumed even if the handler fails or the process stops. If a mutation succeeds but its audit outcome cannot be updated, Nest retains the initial audit record and returns the successful result with a warning. Following a lost response, a used-confirmation error, or an uncertain failure, read the current records and inspect the audit outcome before requesting a new preview. Do not repeat a completed mutation to repair its audit record.

Confirmation signing uses `NEXTAUTH_SECRET`, falling back to `AUTH_SECRET`, with a minimum length of 32 characters. All server instances must use the same configured secret. An unavailable or invalid secret prevents issuing or confirming writes; rotating it invalidates outstanding previews. This workflow requires no additional database migration.

## Client Configuration

```json
{
  "mcpServers": {
    "nest": {
      "type": "http",
      "url": "https://<your-nest-host>/api/mcp",
      "headers": {
        "Authorization": "Bearer nest_mcp_<YOUR_TOKEN>"
      }
    }
  }
}
```

Desktop and server clients using Bearer headers do not need CORS configuration. For a browser client on another origin, set `MCP_ALLOWED_ORIGINS` to a comma-separated list of exact trusted origins, for example `http://localhost:6274,https://inspector.example.com`. Use only the scheme, host, and optional port; wildcard origins and URL paths are not supported. Same-origin requests are allowed using `NEXTAUTH_URL` (or the request origin if unset). Unlisted browser origins receive `403` before authentication or data access. Browser preflights allow the Authorization, Content-Type, and MCP protocol headers; cookies are not granted cross-origin access.

HTTP clients must send `Accept: application/json, text/event-stream` and `Content-Type: application/json`. The endpoint uses stateless JSON responses; `GET` and `DELETE` return `405`, and successful notifications return `202`.

## Security Exclusions

The MCP server never exposes:

- NextAuth OAuth tokens (`Account`), `Session`, `LoginSession`, or `VerificationToken`
- `PasskeyCredential`, `WebAuthnChallenge`, or `PushSubscription`
- `GmailIntegration.accessToken` / `refreshToken` (only sync metadata is exposed)
- `Workspace.publicNetWorthToken`, `WorkspaceInvite.tokenHash`, `McpAccessToken.tokenHash`
- `IntegrationOAuthState.pkceVerifier` or `BackgroundJob.leaseToken`

## Database Migration

Apply `prisma/migrations/20261228000000_mcp_access_tokens/migration.sql` with `npm run prisma:migrate:deploy` before using MCP tokens in production.

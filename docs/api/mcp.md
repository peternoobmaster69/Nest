---
title: MCP Server API
description: Streamable HTTP Model Context Protocol endpoint for workspace-scoped access to Nest data and mutations.
audience: [engineers, operators, users]
status: living
source_of_truth: true
last_updated: 2026-12-29
---

# MCP Server (`/api/mcp`)

Nest exposes a stateless **Streamable HTTP** MCP server at `POST /api/mcp`.

## Authentication

- Tokens are managed in **Settings -> Data -> MCP Server & Access Tokens** (`GET /api/mcp/tokens`, `POST /api/mcp/tokens`, `DELETE /api/mcp/tokens/{id}`).
- Each token is prefixed with `nest_mcp_`, stored only as a SHA-256 hash in `McpAccessToken`, and scoped to a single workspace.
- Pass the token via `Authorization: Bearer nest_mcp_...`. Cookies are never accepted on `/api/mcp`.
- Token scopes:
  - `READ`: Exposes read-only tools and resources only.
  - `WRITE`: Exposes read and write tools, still bounded by the token owner's **live** workspace role (`EDITOR` or `OWNER`).
- Pending invitations and audit logs remain restricted to workspace owners. Related account types, note lists, and receivable source accounts/budgets must belong to the token's workspace.
- Before a write tool runs, Nest persists a `MCP_TOOL_WRITE` audit record with a `STARTED` outcome. If that insert fails, the mutation does not run. The record is then updated to `SUCCEEDED` or `FAILED`; `STARTED` means the final outcome is unknown, not that the mutation succeeded.
- If a mutation succeeds but its audit outcome cannot be updated, Nest retains the initial audit record, logs a diagnostic, and returns the successful result with a warning. Do not repeat a completed mutation to repair its audit record.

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

---
title: MCP Server API
description: Streamable HTTP Model Context Protocol endpoint for workspace-scoped access to Nest data and mutations.
audience: [engineers, operators, users]
status: living
source_of_truth: true
last_updated: 2026-12-28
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
- All MCP write tool calls write a `MCP_TOOL_WRITE` record to `WorkspaceAuditLog`.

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

## Security Exclusions

The MCP server never exposes:

- NextAuth OAuth tokens (`Account`), `Session`, `LoginSession`, or `VerificationToken`
- `PasskeyCredential`, `WebAuthnChallenge`, or `PushSubscription`
- `GmailIntegration.accessToken` / `refreshToken` (only sync metadata is exposed)
- `Workspace.publicNetWorthToken`, `WorkspaceInvite.tokenHash`, `McpAccessToken.tokenHash`
- `IntegrationOAuthState.pkceVerifier` or `BackgroundJob.leaseToken`

## Database Migration

Apply `prisma/migrations/20261228000000_mcp_access_tokens/migration.sql` with `npm run prisma:migrate:deploy` before using MCP tokens in production.

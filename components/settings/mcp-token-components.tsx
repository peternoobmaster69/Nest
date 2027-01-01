import { Check, Copy, Plus, ShieldAlert, Trash2 } from "lucide-react";
import type { SubmitEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/controls";
import type { McpScope, McpTokenSummary } from "@/lib/mcp/contracts";

export type CopyField = "url" | "token" | "config" | "cli";
type TokenStatus = "active" | "expiring" | "expired" | "revoked";

const EXPIRING_SOON_MS = 7 * 24 * 60 * 60 * 1000;

const STATUS_BADGES: Record<TokenStatus, { label: string; className: string }> = {
  active: { label: "Active", className: "badge badge-ok" },
  expiring: { label: "Expires soon", className: "badge badge-warn" },
  expired: { label: "Expired", className: "badge badge-err" },
  revoked: { label: "Revoked", className: "badge badge-err" },
};

function formatDate(iso: string | null) {
  if (!iso) return "Never";
  return new Date(iso).toLocaleString();
}

function tokenStatus(token: McpTokenSummary, now = Date.now()): TokenStatus {
  if (token.revokedAt) return "revoked";
  if (!token.expiresAt) return "active";
  const remaining = new Date(token.expiresAt).getTime() - now;
  if (remaining <= 0) return "expired";
  return remaining <= EXPIRING_SOON_MS ? "expiring" : "active";
}

export function isUsable(token: McpTokenSummary) {
  const status = tokenStatus(token);
  return status === "active" || status === "expiring";
}

export function CopyButton({ label, copied, onCopy, className = "btn btn-ghost btn-xs" }: Readonly<{
  label: string;
  copied: boolean;
  onCopy: () => void;
  className?: string;
}>) {
  const Icon = copied ? Check : Copy;
  return (
    <Button type="button" className={className} onClick={onCopy}>
      <Icon size={14} aria-hidden="true" />
      {copied ? "Copied" : label}
    </Button>
  );
}

function McpTokenRow({ token, revoking, onRevoke }: Readonly<{
  token: McpTokenSummary;
  revoking: boolean;
  onRevoke: (token: McpTokenSummary) => void;
}>) {
  const status = STATUS_BADGES[tokenStatus(token)];
  const creator = token.createdByName ?? token.createdByEmail ?? "Unknown user";
  return (
    <li className="settings-row mcp-token-row">
      <div className="mcp-token-copy">
        <div className="mcp-token-title">
          <strong>{token.name}</strong>
          <span className={token.scope === "WRITE" ? "badge badge-amber" : "badge badge-brand"}>
            {token.scope === "WRITE" ? "Read & write" : "Read only"}
          </span>
          <span className={status.className}>{status.label}</span>
        </div>
        <div className="settings-muted-message">
          <code>{token.tokenPrefix}…</code> · Created by: {creator}
          {token.createdByName && token.createdByEmail ? ` (${token.createdByEmail})` : ""}
        </div>
        <div className="settings-muted-message">
          Last used: {formatDate(token.lastUsedAt)} · Expires: {formatDate(token.expiresAt)}
        </div>
      </div>
      {token.revokedAt ? null : (
        <Button
          type="button"
          className="btn btn-ghost btn-xs mcp-token-revoke"
          onClick={() => onRevoke(token)}
          disabled={revoking}
          aria-label={`Revoke ${token.name}`}
        >
          <Trash2 size={14} aria-hidden="true" />
          {revoking ? "Revoking..." : "Revoke"}
        </Button>
      )}
    </li>
  );
}

export function McpTokenList({ loading, failed, tokens, revokingId, onRevoke }: Readonly<{
  loading: boolean;
  failed: boolean;
  tokens: McpTokenSummary[];
  revokingId: string | null;
  onRevoke: (token: McpTokenSummary) => void;
}>) {
  if (loading) return <div className="settings-muted-message">Loading MCP tokens...</div>;
  if (failed) return <div className="st-error" role="alert">Failed to load MCP tokens.</div>;
  if (tokens.length === 0) {
    return (
      <div className="mcp-empty-state">
        <div className="settings-message">No MCP tokens created for this workspace yet.</div>
        <div className="settings-muted-message">Create a token above, then paste the generated config into your AI client.</div>
      </div>
    );
  }

  const active = tokens.filter(isUsable);
  const inactive = tokens.filter((token) => !isUsable(token));
  const renderRows = (list: McpTokenSummary[]) => (
    <ul className="mcp-token-list">
      {list.map((token) => (
        <McpTokenRow key={token.id} token={token} revoking={revokingId === token.id} onRevoke={onRevoke} />
      ))}
    </ul>
  );

  return (
    <div className="mcp-token-groups">
      {active.length > 0 ? renderRows(active) : (
        <div className="settings-muted-message">No active tokens. Revoked and expired tokens are listed below.</div>
      )}
      {inactive.length > 0 ? (
        <details className="mcp-token-inactive">
          <summary>Revoked &amp; expired ({inactive.length})</summary>
          {renderRows(inactive)}
        </details>
      ) : null}
    </div>
  );
}

export function NewTokenPanel({ rawToken, mcpUrl, copiedField, onCopy, onDismiss }: Readonly<{
  rawToken: string;
  mcpUrl: string;
  copiedField: CopyField | null;
  onCopy: (field: CopyField, value: string) => void;
  onDismiss: () => void;
}>) {
  const jsonSnippet = JSON.stringify(
    { mcpServers: { nest: { type: "http", url: mcpUrl, headers: { Authorization: `Bearer ${rawToken}` } } } },
    null,
    2,
  );
  const cliSnippet = `claude mcp add --transport http nest ${mcpUrl} --header "Authorization: Bearer ${rawToken}"`;

  return (
    <section className="settings-integration-details mcp-new-token" aria-label="New MCP token">
      <div className="mcp-new-token-header">
        <ShieldAlert size={18} aria-hidden="true" />
        <div>
          <div className="settings-message"><strong>Save your new token now</strong> (shown once)</div>
          <div className="settings-muted-message">Store it in your AI client or a password manager. Nest only keeps a hash.</div>
        </div>
      </div>

      <div className="mcp-secret-row">
        <code className="mcp-secret">{rawToken}</code>
        <CopyButton label="Copy token" copied={copiedField === "token"} className="btn btn-primary btn-xs" onCopy={() => onCopy("token", rawToken)} />
      </div>

      <div className="mcp-snippet">
        <div className="mcp-snippet-header">
          <span className="settings-muted-message">Claude Code</span>
          <CopyButton label="Copy command" copied={copiedField === "cli"} onCopy={() => onCopy("cli", cliSnippet)} />
        </div>
        <pre className="mcp-snippet-code">{cliSnippet}</pre>
      </div>

      <div className="mcp-snippet">
        <div className="mcp-snippet-header">
          <span className="settings-muted-message">MCP client JSON snippet (Claude Desktop, Cursor, VS Code)</span>
          <CopyButton label="Copy JSON" copied={copiedField === "config"} onCopy={() => onCopy("config", jsonSnippet)} />
        </div>
        <pre className="mcp-snippet-code">{jsonSnippet}</pre>
      </div>

      <div className="mcp-new-token-actions">
        <Button type="button" className="btn btn-ghost btn-xs" onClick={onDismiss}>
          I&apos;ve saved it
        </Button>
      </div>
    </section>
  );
}

export function McpTokenCreateForm({
  name, scope, expiresInDays, formDisabled, pending, canCreateWrite,
  onSubmit, onNameChange, onScopeChange, onExpiryChange,
}: Readonly<{
  name: string;
  scope: McpScope;
  expiresInDays: string;
  formDisabled: boolean;
  pending: boolean;
  canCreateWrite: boolean;
  onSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
  onNameChange: (value: string) => void;
  onScopeChange: (value: McpScope) => void;
  onExpiryChange: (value: string) => void;
}>) {
  return (
    <form onSubmit={onSubmit} className="st-form-grid mcp-token-form">
      <div className="form-group">
        <label htmlFor="mcp-token-name" className="label">Token name</label>
        <Input
          id="mcp-token-name"
          className="input"
          placeholder="e.g., Claude Desktop"
          value={name}
          onChange={(event) => onNameChange(event.target.value)}
          maxLength={120}
          disabled={formDisabled}
        />
      </div>
      <div className="form-group">
        <label htmlFor="mcp-token-scope" className="label">Scope</label>
        <Select
          id="mcp-token-scope"
          className="input"
          value={scope}
          onChange={(event) => onScopeChange(event.target.value as McpScope)}
          disabled={formDisabled}
          aria-describedby="mcp-token-scope-hint"
        >
          <option value="READ">Read only</option>
          {canCreateWrite ? <option value="WRITE">Read &amp; Write</option> : null}
        </Select>
        <span id="mcp-token-scope-hint" className="mcp-field-hint">
          {canCreateWrite
            ? "Write tools show a preview and need your explicit confirmation before changing data."
            : "Write tokens require the Editor role or higher in this workspace."}
        </span>
      </div>
      <div className="form-group">
        <label htmlFor="mcp-token-expiry" className="label">Expiration</label>
        <Select
          id="mcp-token-expiry"
          className="input"
          value={expiresInDays}
          onChange={(event) => onExpiryChange(event.target.value)}
          disabled={formDisabled}
        >
          <option value="30">30 days</option>
          <option value="90">90 days</option>
          <option value="365">1 year</option>
          <option value="never">Never</option>
        </Select>
      </div>
      <div className="form-group mcp-token-submit">
        <Button type="submit" className="btn btn-primary" disabled={formDisabled || !name.trim()}>
          <Plus size={16} aria-hidden="true" />
          {pending ? "Creating..." : "Create token"}
        </Button>
      </div>
    </form>
  );
}

"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { type SubmitEvent, useEffect, useState } from "react";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/controls";
import { apiFetch as fetchJson } from "@/lib/api/client";
import type { McpScope, McpTokenSummary } from "@/lib/mcp/contracts";
import { queryKeys } from "@/lib/query-keys";
import { SettingsOperationNotice, type SettingsOperationNoticeData } from "./operation-notice";

type McpTokensResponse = {
  tokens: McpTokenSummary[];
  canCreateWriteToken: boolean;
};

type CreateMcpTokenResponse = {
  token: McpTokenSummary;
  rawToken: string;
};

type CopyField = "url" | "token" | "config" | "cli";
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

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

function tokenStatus(token: McpTokenSummary, now = Date.now()): TokenStatus {
  if (token.revokedAt) return "revoked";
  if (!token.expiresAt) return "active";
  const remaining = new Date(token.expiresAt).getTime() - now;
  if (remaining <= 0) return "expired";
  return remaining <= EXPIRING_SOON_MS ? "expiring" : "active";
}

function isUsable(token: McpTokenSummary) {
  const status = tokenStatus(token);
  return status === "active" || status === "expiring";
}

function CopyButton({ label, copied, onCopy, className = "btn btn-ghost btn-xs" }: Readonly<{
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

function McpTokenList({ loading, failed, tokens, revokingId, onRevoke }: Readonly<{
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

function NewTokenPanel({ rawToken, mcpUrl, copiedField, onCopy, onDismiss }: Readonly<{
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

export function McpSettingsCard({ workspaceId }: Readonly<{ workspaceId: string | null }>) {
  const queryClient = useQueryClient();
  const { confirm } = useConfirmDialog();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<McpScope>("READ");
  const [expiresInDays, setExpiresInDays] = useState("90");
  const [newRawToken, setNewRawToken] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<CopyField | null>(null);
  const [notice, setNotice] = useState<SettingsOperationNoticeData | null>(null);
  const [origin, setOrigin] = useState("");

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  // A secret minted for one workspace must never stay on screen after switching to another.
  useEffect(() => {
    setNewRawToken(null);
    setNotice(null);
    setScope("READ");
  }, [workspaceId]);

  const mcpUrl = origin ? `${origin}/api/mcp` : "/api/mcp";
  const tokensKey = queryKeys.key(["mcp-tokens", workspaceId]);
  const tokensQuery = useQuery({
    queryKey: tokensKey,
    queryFn: () => fetchJson<McpTokensResponse>(`/api/mcp/tokens?workspaceId=${encodeURIComponent(workspaceId!)}`),
    enabled: Boolean(workspaceId),
  });

  const createToken = useMutation({
    mutationFn: () => {
      const days = expiresInDays === "never" ? null : Number(expiresInDays);
      return fetchJson<CreateMcpTokenResponse>("/api/mcp/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId, name: name.trim(), scope, expiresInDays: days }),
      });
    },
    onSuccess: (data) => {
      setName("");
      setNewRawToken(data.rawToken);
      setNotice({ tone: "success", title: "Token created. Copy it now — Nest will not display it again.", detail: null });
      queryClient.invalidateQueries({ queryKey: tokensKey });
    },
    onError: (error) => {
      setNotice({ tone: "error", title: errorMessage(error, "Failed to create MCP token."), detail: null });
    },
  });

  const revokeToken = useMutation({
    mutationFn: (id: string) =>
      fetchJson(`/api/mcp/tokens/${encodeURIComponent(id)}?workspaceId=${encodeURIComponent(workspaceId!)}`, {
        method: "DELETE",
      }),
    onSuccess: () => {
      setNotice({ tone: "success", title: "MCP token revoked.", detail: null });
      queryClient.invalidateQueries({ queryKey: tokensKey });
    },
    onError: (error) => {
      setNotice({ tone: "error", title: errorMessage(error, "Failed to revoke MCP token."), detail: null });
    },
  });

  async function copyText(field: CopyField, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField((current) => (current === field ? null : current)), 2000);
    } catch {
      setNotice({ tone: "error", title: "Unable to copy to clipboard.", detail: null });
    }
  }

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!workspaceId || !name.trim() || createToken.isPending) return;
    createToken.mutate();
  }

  async function handleRevoke(token: McpTokenSummary) {
    const approved = await confirm({
      title: "Revoke MCP token",
      message: `Revoke "${token.name}" (${token.tokenPrefix}…)? Clients using it will immediately lose access.`,
      confirmLabel: "Revoke",
      destructive: true,
    });
    if (approved) revokeToken.mutate(token.id);
  }

  function dismissNewToken() {
    setNewRawToken(null);
    setNotice(null);
  }

  const tokens = tokensQuery.data?.tokens ?? [];
  const canCreateWrite = tokensQuery.data?.canCreateWriteToken ?? false;
  const activeCount = tokens.filter(isUsable).length;
  const formDisabled = !workspaceId || createToken.isPending;
  const revokingId = revokeToken.isPending ? revokeToken.variables ?? null : null;

  return (
    <div className="card settings-card-block mcp-settings-card">
      <div className="gmail-alerts-header">
        <div className="gmail-alerts-copy">
          <div className="gmail-alerts-title-row">
            <KeyRound size={16} aria-hidden="true" />
            <div className="settings-section-title">MCP Server &amp; Access Tokens</div>
          </div>
          <div className="settings-section-copy">
            Connect AI clients (Claude, Cursor, VS Code) to this workspace via Streamable HTTP MCP.
            Tokens are workspace-scoped, hashed at rest, and never expose OAuth secrets, sessions, or passkeys.
          </div>
        </div>
      </div>

      <div className="settings-row mcp-endpoint-row">
        <div className="mcp-endpoint">
          <span className="settings-muted-message">Server endpoint</span>
          <code>{mcpUrl}</code>
        </div>
        <CopyButton label="Copy URL" copied={copiedField === "url"} onCopy={() => void copyText("url", mcpUrl)} />
      </div>

      <div className="mcp-section">
        <div className="mcp-section-title">Create access token</div>
        <form onSubmit={handleSubmit} className="st-form-grid mcp-token-form">
          <div className="form-group">
            <label htmlFor="mcp-token-name" className="label">Token name</label>
            <Input
              id="mcp-token-name"
              className="input"
              placeholder="e.g., Claude Desktop"
              value={name}
              onChange={(event) => setName(event.target.value)}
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
              onChange={(event) => setScope(event.target.value as McpScope)}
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
              onChange={(event) => setExpiresInDays(event.target.value)}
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
              {createToken.isPending ? "Creating..." : "Create token"}
            </Button>
          </div>
        </form>
      </div>

      <SettingsOperationNotice notice={notice} className="mcp-notice" />

      {newRawToken ? (
        <NewTokenPanel
          rawToken={newRawToken}
          mcpUrl={mcpUrl}
          copiedField={copiedField}
          onCopy={(field, value) => void copyText(field, value)}
          onDismiss={dismissNewToken}
        />
      ) : null}

      <div className="mcp-section">
        <div className="mcp-section-title">
          Access tokens
          {tokensQuery.isSuccess && tokens.length > 0 ? (
            <span className="settings-muted-message mcp-section-count">{activeCount} active</span>
          ) : null}
        </div>
        <McpTokenList
          loading={tokensQuery.isLoading}
          failed={tokensQuery.isError}
          tokens={tokens}
          revokingId={revokingId}
          onRevoke={(token) => void handleRevoke(token)}
        />
      </div>
    </div>
  );
}

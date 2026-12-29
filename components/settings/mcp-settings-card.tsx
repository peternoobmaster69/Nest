"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Plus, Trash2 } from "lucide-react";
import { type SubmitEvent, useEffect, useState } from "react";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/controls";
import { apiFetch as fetchJson } from "@/lib/api/client";
import type { McpScope, McpTokenSummary } from "@/lib/mcp/contracts";
import { queryKeys } from "@/lib/query-keys";

type McpTokensResponse = {
  tokens: McpTokenSummary[];
  canCreateWriteToken: boolean;
};

type CreateMcpTokenResponse = {
  token: McpTokenSummary;
  rawToken: string;
};

function formatDate(iso: string | null) {
  if (!iso) return "Never";
  return new Date(iso).toLocaleString();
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

function tokenStatus(token: McpTokenSummary) {
  if (token.revokedAt) return " · Revoked";
  if (token.expiresAt && new Date(token.expiresAt) <= new Date()) return " · Expired";
  return "";
}

function McpTokenRow({ token, revoking, onRevoke }: Readonly<{
  token: McpTokenSummary;
  revoking: boolean;
  onRevoke: (token: McpTokenSummary) => void;
}>) {
  return (
    <div className="settings-row" style={{ padding: "var(--space-2) 0" }}>
      <div>
        <div className="settings-message">
          <strong>{token.name}</strong>{" "}
          <code>{token.tokenPrefix}…</code>{" "}
          <span className="settings-muted-message">· {token.scope}{tokenStatus(token)}</span>
        </div>
        <div className="settings-muted-message">
          Created by: {token.createdByName ?? token.createdByEmail ?? "Unknown user"}
          {token.createdByName && token.createdByEmail ? ` (${token.createdByEmail})` : ""}
        </div>
        <div className="settings-muted-message">
          Last used: {formatDate(token.lastUsedAt)} · Expires: {formatDate(token.expiresAt)}
        </div>
      </div>
      {!token.revokedAt ? (
        <Button type="button" className="btn btn-ghost btn-xs" onClick={() => onRevoke(token)} disabled={revoking}>
          <Trash2 size={14} aria-hidden="true" />
          Revoke
        </Button>
      ) : null}
    </div>
  );
}

function McpTokenList({ loading, failed, tokens, revoking, onRevoke }: Readonly<{
  loading: boolean;
  failed: boolean;
  tokens: McpTokenSummary[];
  revoking: boolean;
  onRevoke: (token: McpTokenSummary) => void;
}>) {
  if (loading) return <div className="settings-muted-message">Loading MCP tokens...</div>;
  if (failed) return <div className="st-error">Failed to load MCP tokens.</div>;
  if (tokens.length === 0) return <div className="settings-muted-message">No MCP tokens created for this workspace yet.</div>;
  return (
    <div style={{ display: "grid", gap: "var(--space-2)" }}>
      {tokens.map((token) => <McpTokenRow key={token.id} token={token} revoking={revoking} onRevoke={onRevoke} />)}
    </div>
  );
}

export function McpSettingsCard({ workspaceId }: Readonly<{ workspaceId: string | null }>) {
  const queryClient = useQueryClient();
  const { confirm } = useConfirmDialog();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<McpScope>("READ");
  const [expiresInDays, setExpiresInDays] = useState("90");
  const [newRawToken, setNewRawToken] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<"url" | "token" | "config" | null>(null);
  const [notice, setNotice] = useState("");
  const [origin, setOrigin] = useState("");

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  const mcpUrl = origin ? `${origin}/api/mcp` : "/api/mcp";
  const tokensQuery = useQuery({
    queryKey: queryKeys.key(["mcp-tokens", workspaceId]),
    queryFn: () => fetchJson<McpTokensResponse>(`/api/mcp/tokens?workspaceId=${encodeURIComponent(workspaceId!)}`),
    enabled: Boolean(workspaceId),
  });

  const createToken = useMutation({
    mutationFn: () => {
      const days = expiresInDays === "never" ? null : Number(expiresInDays);
      return fetchJson<CreateMcpTokenResponse>("/api/mcp/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          name: name.trim(),
          scope,
          expiresInDays: days,
        }),
      });
    },
    onSuccess: (data) => {
      setName("");
      setNewRawToken(data.rawToken);
      setNotice("Token created. Copy it now — Nest will not display it again.");
      queryClient.invalidateQueries({ queryKey: queryKeys.key(["mcp-tokens", workspaceId]) });
    },
    onError: (error) => {
      setNotice(error instanceof Error ? error.message : "Failed to create MCP token.");
    },
  });

  const revokeToken = useMutation({
    mutationFn: (id: string) =>
      fetchJson(`/api/mcp/tokens/${encodeURIComponent(id)}?workspaceId=${encodeURIComponent(workspaceId!)}`, {
        method: "DELETE",
      }),
    onSuccess: () => {
      setNotice("MCP token revoked.");
      queryClient.invalidateQueries({ queryKey: queryKeys.key(["mcp-tokens", workspaceId]) });
    },
    onError: (error) => {
      setNotice(error instanceof Error ? error.message : "Failed to revoke MCP token.");
    },
  });

  async function copyText(field: "url" | "token" | "config", value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField((current) => (current === field ? null : current)), 2000);
    } catch {
      setNotice("Unable to copy to clipboard.");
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

  const clientConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        nest: {
          type: "http",
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${newRawToken ?? "<YOUR_NEST_MCP_TOKEN>"}`,
          },
        },
      },
    },
    null,
    2,
  );

  const tokens = tokensQuery.data?.tokens ?? [];
  const canCreateWrite = tokensQuery.data?.canCreateWriteToken ?? false;

  return (
    <div className="card settings-card-block">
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

      <div className="settings-row" style={{ marginTop: "var(--space-3)" }}>
        <div className="settings-muted-message">Endpoint: <code>{mcpUrl}</code></div>
        <CopyButton label="Copy URL" copied={copiedField === "url"} onCopy={() => void copyText("url", mcpUrl)} />
      </div>

      <form onSubmit={handleSubmit} className="st-form-grid" style={{ marginTop: "var(--space-4)" }}>
        <div className="form-group">
          <label htmlFor="mcp-token-name" className="label">Token name</label>
          <Input
            id="mcp-token-name"
            className="input"
            placeholder="e.g., Claude Desktop"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={120}
            disabled={!workspaceId || createToken.isPending}
          />
        </div>
        <div className="form-group">
          <label htmlFor="mcp-token-scope" className="label">Scope</label>
          <Select
            id="mcp-token-scope"
            className="input"
            value={scope}
            onChange={(event) => setScope(event.target.value as McpScope)}
            disabled={!workspaceId || createToken.isPending}
          >
            <option value="READ">Read only</option>
            {canCreateWrite ? <option value="WRITE">Read &amp; Write</option> : null}
          </Select>
        </div>
        <div className="form-group">
          <label htmlFor="mcp-token-expiry" className="label">Expiration</label>
          <Select
            id="mcp-token-expiry"
            className="input"
            value={expiresInDays}
            onChange={(event) => setExpiresInDays(event.target.value)}
            disabled={!workspaceId || createToken.isPending}
          >
            <option value="30">30 days</option>
            <option value="90">90 days</option>
            <option value="365">1 year</option>
            <option value="never">Never</option>
          </Select>
        </div>
        <div className="form-group" style={{ alignSelf: "end" }}>
          <Button type="submit" className="btn btn-primary" disabled={!workspaceId || !name.trim() || createToken.isPending}>
            <Plus size={16} aria-hidden="true" />
            {createToken.isPending ? "Creating..." : "Create token"}
          </Button>
        </div>
      </form>

      {newRawToken ? (
        <div className="settings-integration-details" style={{ marginTop: "var(--space-4)" }}>
          <div className="settings-message"><strong>Save your new token now</strong> (shown once):</div>
          <div className="settings-row" style={{ marginTop: "var(--space-2)" }}>
            <code style={{ wordBreak: "break-all" }}>{newRawToken}</code>
            <CopyButton label="Copy token" copied={copiedField === "token"} className="btn btn-primary btn-xs" onCopy={() => void copyText("token", newRawToken)} />
          </div>
          <div className="settings-row" style={{ marginTop: "var(--space-3)" }}>
            <div className="settings-muted-message">MCP client JSON snippet</div>
            <CopyButton label="Copy JSON" copied={copiedField === "config"} onCopy={() => void copyText("config", clientConfigSnippet)} />
          </div>
          <pre style={{ overflowX: "auto", fontSize: "0.75rem", marginTop: "var(--space-2)" }}>{clientConfigSnippet}</pre>
        </div>
      ) : null}

      {notice ? <div className="settings-message" style={{ marginTop: "var(--space-3)" }}>{notice}</div> : null}

      <div style={{ marginTop: "var(--space-4)" }}>
        <McpTokenList
          loading={tokensQuery.isLoading}
          failed={tokensQuery.isError}
          tokens={tokens}
          revoking={revokeToken.isPending}
          onRevoke={(token) => void handleRevoke(token)}
        />
      </div>
    </div>
  );
}

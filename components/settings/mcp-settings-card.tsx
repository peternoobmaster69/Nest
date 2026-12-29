"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import { type SubmitEvent, useEffect, useState } from "react";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { apiFetch as fetchJson } from "@/lib/api/client";
import type { McpScope, McpTokenSummary } from "@/lib/mcp/contracts";
import { queryKeys } from "@/lib/query-keys";
import { CopyButton, isUsable, McpTokenCreateForm, McpTokenList, NewTokenPanel, type CopyField } from "./mcp-token-components";
import { SettingsOperationNotice, type SettingsOperationNoticeData } from "./operation-notice";

type McpTokensResponse = {
  tokens: McpTokenSummary[];
  canCreateWriteToken: boolean;
};

type CreateMcpTokenResponse = {
  token: McpTokenSummary;
  rawToken: string;
};

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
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
        <McpTokenCreateForm
          name={name}
          scope={scope}
          expiresInDays={expiresInDays}
          formDisabled={formDisabled}
          pending={createToken.isPending}
          canCreateWrite={canCreateWrite}
          onSubmit={handleSubmit}
          onNameChange={setName}
          onScopeChange={setScope}
          onExpiryChange={setExpiresInDays}
        />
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

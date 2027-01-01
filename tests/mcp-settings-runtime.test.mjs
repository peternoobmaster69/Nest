import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { after, afterEach, beforeEach, mock } from "node:test";
import { createReactHarness } from "./react-harness.mjs";

const ui = await createReactHarness();
const require = createRequire(import.meta.url);
const { QueryClient, QueryClientProvider } = require("@tanstack/react-query");
const { renderToString } = require("react-dom/server");
const requests = [], invalidations = [], clipboardWrites = [], copyTimeouts = [], unexpected = [];
let client, responses, clipboardError;
mock.module("../lib/api/client.ts", { namedExports: { apiFetch: async (url, options = {}) => {
  const parsed = new URL(url, ui.window.location.origin);
  const request = { url, method: options.method ?? "GET", body: options.body && JSON.parse(options.body), parsed };
  requests.push(request);
  const key = `${request.method} ${parsed.pathname}`;
  if (!responses.has(key)) {
    unexpected.push(key);
    throw new Error(`Unexpected API request: ${key}`);
  }
  const reply = responses.get(key);
  if (reply instanceof Error) throw reply;
  return typeof reply === "function" ? reply(request) : reply;
} } });
const { ConfirmDialogProvider } = require("../components/confirm-dialog.tsx");
const { McpSettingsCard } = require("../components/settings/mcp-settings-card.tsx");

const workspaceId = "household / team";
const rawToken = "nest_mcp_test_token_displayed_once";
function token(overrides = {}) {
  return {
    id: "token-one", workspaceId, userId: "owner", name: "Desktop assistant",
    tokenPrefix: "nest_mcp_example", scope: "READ", expiresAt: null, lastUsedAt: null,
    revokedAt: null, createdAt: "2026-12-01T00:00:00.000Z",
    createdByName: "Owner", createdByEmail: "owner@example.test", ...overrides,
  };
}
function deferred() {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
}
function element(nextWorkspaceId = workspaceId) {
  return ui.h(QueryClientProvider, { client }, ui.h(ConfirmDialogProvider, null, ui.h(McpSettingsCard, { workspaceId: nextWorkspaceId })));
}
function show(nextWorkspaceId = workspaceId) { return ui.render(element(nextWorkspaceId)); }
const calls = (method) => requests.filter((request) => request.method === method);
const row = (view, name) => ui.within(view.getByText(name, { selector: "strong" }).closest(".settings-row"));
async function loaded(view) { await view.findByText("No MCP tokens created for this workspace yet."); }
async function submit(view, name = " Desktop assistant ") {
  ui.fireEvent.change(view.getByLabelText("Token name"), { target: { value: name } });
  ui.fireEvent.submit(view.getByLabelText("Token name").closest("form"));
}
async function confirmRevoke(view, name = "Desktop assistant") {
  ui.fireEvent.click(row(view, name).getByRole("button", { name: `Revoke ${name}` }));
  const dialog = await view.findByRole("dialog", { name: "Revoke MCP token" });
  assert.match(dialog.textContent, /Clients using it will immediately lose access/);
  ui.fireEvent.click(ui.within(dialog).getByRole("button", { name: "Revoke", exact: true }));
}

beforeEach((t) => {
  requests.length = invalidations.length = clipboardWrites.length = copyTimeouts.length = unexpected.length = 0;
  clipboardError = null;
  ui.window.history.replaceState(null, "", "/w/household/settings?tab=data");
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false, gcTime: 0 } } });
  const invalidate = client.invalidateQueries.bind(client);
  client.invalidateQueries = (options) => { invalidations.push(options.queryKey); return invalidate(options); };
  responses = new Map([
    ["GET /api/mcp/tokens", { tokens: [], canCreateWriteToken: false }],
    ["POST /api/mcp/tokens", { token: token(), rawToken }],
    ["DELETE /api/mcp/tokens/token-one", { revoked: true }],
  ]);
  const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async (text) => { if (clipboardError) throw clipboardError; clipboardWrites.push(text); },
  } });
  t.after(() => {
    if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
    else delete navigator.clipboard;
  });
  const nativeTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay !== 2000) return nativeTimeout(callback, delay, ...args);
    copyTimeouts.push(callback);
    return 10_000 + copyTimeouts.length;
  });
});
afterEach(async () => {
  ui.cleanup();
  client.clear();
  await ui.window.happyDOM.abort();
  assert.deepEqual(unexpected, []);
});
after(() => ui.dispose());

test("MCP settings render a relative server endpoint, load workspace tokens, and limit scope choices to READ", async () => {
  const html = renderToString(element());
  assert.match(html, /<code>\/api\/mcp<\/code>/);
  assert.match(html, /Loading MCP tokens/);
  const pending = deferred();
  responses.set("GET /api/mcp/tokens", () => pending.promise);
  const view = show();
  assert.ok(view.getByText("Loading MCP tokens..."));
  await ui.act(async () => pending.resolve({ tokens: [], canCreateWriteToken: false }));
  await loaded(view);
  assert.equal(calls("GET").length, 1);
  assert.equal(calls("GET")[0].parsed.searchParams.get("workspaceId"), workspaceId);
  assert.equal(view.getByLabelText("Scope").value, "READ");
  assert.equal(view.queryByRole("option", { name: "Read & Write" }), null);
  assert.equal(view.getByLabelText("Expiration").value, "90");
  assert.equal(view.getByRole("button", { name: "Create token" }).disabled, true);
  assert.ok(view.getByText(`${ui.window.location.origin}/api/mcp`));
});

test("MCP settings do not request or create tokens without a workspace or a nonblank name", async () => {
  const view = show(null);
  for (const label of ["Token name", "Scope", "Expiration"]) assert.equal(view.getByLabelText(label).disabled, true);
  ui.fireEvent.submit(view.getByLabelText("Token name").closest("form"));
  assert.equal(requests.length, 0);
  view.rerender(element());
  await loaded(view);
  await submit(view, "   ");
  assert.equal(calls("POST").length, 0);
  assert.equal(view.getByRole("button", { name: "Create token" }).disabled, true);
});

test("MCP token loading failures are visible without offering WRITE scope", async () => {
  responses.set("GET /api/mcp/tokens", new Error("Database unavailable"));
  const view = show();
  await view.findByText("Failed to load MCP tokens.");
  assert.equal(view.queryByText("No MCP tokens created for this workspace yet."), null);
  assert.equal(view.queryByRole("option", { name: "Read & Write" }), null);
});

test("MCP token rows show creator, usage, expiry, and revoked status with the correct revoke controls", async () => {
  const lastUsedAt = "2026-12-20T08:00:00.000Z";
  const expiresAt = "2100-01-01T00:00:00.000Z";
  responses.set("GET /api/mcp/tokens", { canCreateWriteToken: true, tokens: [
    token({ name: "Active", lastUsedAt, expiresAt }),
    token({ id: "expired", name: "Expired", expiresAt: "2000-01-01T00:00:00.000Z", createdByName: null, createdByEmail: "viewer@example.test" }),
    token({ id: "revoked", name: "Revoked", scope: "WRITE", expiresAt: "2000-01-01T00:00:00.000Z", revokedAt: "2026-12-01T00:00:00.000Z", createdByName: "Editor", createdByEmail: null }),
    token({ id: "unknown", name: "No creator", createdByName: null, createdByEmail: null }),
  ] });
  const view = show();
  await view.findByText("Active", { selector: "strong" });
  assert.ok(view.getByRole("option", { name: "Read & Write" }));
  assert.ok(row(view, "Active").getByText((_, node) => node?.textContent === "nest_mcp_example… · Created by: Owner (owner@example.test)"));
  assert.ok(row(view, "Active").getByText("Active", { selector: ".badge" }));
  assert.ok(row(view, "Active").getByText("Read only", { selector: ".badge" }));
  assert.ok(row(view, "Active").getByText(`Last used: ${new Date(lastUsedAt).toLocaleString()} · Expires: ${new Date(expiresAt).toLocaleString()}`));
  assert.ok(row(view, "Expired").getByText("Expired", { selector: ".badge" }));
  assert.ok(row(view, "Expired").getByText((_, node) => node?.textContent === "nest_mcp_example… · Created by: viewer@example.test"));
  assert.ok(row(view, "Expired").getByRole("button", { name: "Revoke Expired" }));
  assert.ok(row(view, "Revoked").getByText("Revoked", { selector: ".badge" }));
  assert.ok(row(view, "Revoked").getByText("Read & write", { selector: ".badge" }));
  assert.ok(row(view, "Revoked").getByText((_, node) => node?.textContent === "nest_mcp_example… · Created by: Editor"));
  assert.equal(row(view, "Revoked").queryByRole("button", { name: /Revoke/ }), null);
  assert.ok(row(view, "No creator").getByText((_, node) => node?.textContent === "nest_mcp_example… · Created by: Unknown user"));
  assert.ok(row(view, "No creator").getByText("Last used: Never · Expires: Never"));
  assert.ok(view.getByText("2 active"));
  const inactive = view.getByText("Revoked & expired (2)").closest("details");
  assert.equal(inactive.open, false);
  assert.deepEqual(ui.within(inactive).getAllByRole("listitem").map((item) => item.querySelector("strong").textContent), ["Expired", "Revoked"]);
});

test("MCP tokens close to expiry are flagged while still counted as active", async () => {
  const soon = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
  responses.set("GET /api/mcp/tokens", { canCreateWriteToken: false, tokens: [token({ name: "Soon", expiresAt: soon })] });
  const view = show();
  await view.findByText("Soon", { exact: true });
  assert.ok(row(view, "Soon").getByText("Expires soon", { selector: ".badge" }));
  assert.ok(view.getByText("1 active"));
  assert.equal(view.queryByText(/Revoked & expired/), null);
  assert.ok(view.getByText("Write tokens require the Editor role or higher in this workspace."));
});

test("MCP token creation submits trimmed READ settings once, shows the secret, and refreshes only this workspace", async () => {
  const pending = deferred();
  responses.set("POST /api/mcp/tokens", () => pending.promise);
  const view = show();
  await loaded(view);
  await submit(view);
  await view.findByRole("button", { name: "Creating..." });
  for (const label of ["Token name", "Scope", "Expiration"]) assert.equal(view.getByLabelText(label).disabled, true);
  ui.fireEvent.submit(view.getByLabelText("Token name").closest("form"));
  assert.equal(calls("POST").length, 1);
  assert.deepEqual(calls("POST")[0].body, { workspaceId, name: "Desktop assistant", scope: "READ", expiresInDays: 90 });
  responses.set("GET /api/mcp/tokens", { tokens: [token()], canCreateWriteToken: false });
  await ui.act(async () => pending.resolve({ token: token(), rawToken }));
  await view.findByText("Token created. Copy it now — Nest will not display it again.");
  await view.findByText("Desktop assistant", { exact: true });
  assert.equal(view.getByLabelText("Token name").value, "");
  assert.ok(view.getByText(rawToken, { exact: true }));
  assert.deepEqual(invalidations, [["mcp-tokens", workspaceId]]);
  assert.equal(calls("GET").length, 2);
  const raw = view.getByText(rawToken, { exact: true });
  assert.equal(raw.tagName, "CODE");
  ui.fireEvent.click(view.getByRole("button", { name: "I've saved it" }));
  assert.equal(view.queryByText(rawToken, { exact: true }), null);
  assert.equal(view.queryByText("Token created. Copy it now — Nest will not display it again."), null);
});

test("a freshly created MCP secret is cleared when the workspace changes", async () => {
  const view = show();
  await loaded(view);
  await submit(view);
  await view.findByText(rawToken, { exact: true });
  view.rerender(element("other workspace"));
  await ui.waitFor(() => assert.equal(view.queryByText(rawToken, { exact: true }), null));
  assert.equal(view.queryByRole("region", { name: "New MCP token" }), null);
});

test("authorized MCP token creation submits WRITE scope with no expiration", async () => {
  responses.set("GET /api/mcp/tokens", { tokens: [], canCreateWriteToken: true });
  const view = show();
  await loaded(view);
  ui.fireEvent.change(view.getByLabelText("Scope"), { target: { value: "WRITE" } });
  ui.fireEvent.change(view.getByLabelText("Expiration"), { target: { value: "never" } });
  await submit(view, "Code editor");
  await view.findByText(rawToken, { exact: true });
  assert.deepEqual(calls("POST")[0].body, { workspaceId, name: "Code editor", scope: "WRITE", expiresInDays: null });
});

for (const [reason, failure, message] of [
  ["reported", new Error("Token quota reached"), "Token quota reached"],
  ["unexpected", "Unknown failure", "Failed to create MCP token."],
]) {
  test(`MCP creation ${reason} failures preserve the entered form and do not expose a secret`, async () => {
    responses.set("POST /api/mcp/tokens", () => Promise.reject(failure));
    const view = show();
    await loaded(view);
    await submit(view, "Retry me");
    await view.findByText(message);
    assert.equal(view.getByLabelText("Token name").value, "Retry me");
    assert.equal(view.getByRole("button", { name: "Create token" }).disabled, false);
    assert.equal(view.queryByRole("button", { name: "Copy token" }), null);
    assert.deepEqual(invalidations, []);
  });
}

test("MCP revoke cancellation keeps the token active without sending a mutation", async () => {
  responses.set("GET /api/mcp/tokens", { tokens: [token()], canCreateWriteToken: true });
  const view = show();
  await view.findByText("Desktop assistant", { exact: true });
  ui.fireEvent.click(row(view, "Desktop assistant").getByRole("button", { name: "Revoke Desktop assistant" }));
  const dialog = await view.findByRole("dialog", { name: "Revoke MCP token" });
  assert.match(dialog.textContent, /Desktop assistant.*nest_mcp_example/);
  await ui.act(async () => ui.fireEvent.click(ui.within(dialog).getByRole("button", { name: "Cancel" })));
  assert.equal(view.queryByRole("dialog"), null);
  assert.equal(calls("DELETE").length, 0);
  assert.ok(row(view, "Desktop assistant").getByRole("button", { name: "Revoke Desktop assistant" }));
});

test("confirmed MCP revocation encodes identifiers, disables duplicate actions, and refreshes token status", async () => {
  const record = token({ id: "token / one" });
  const path = `/api/mcp/tokens/${encodeURIComponent(record.id)}`;
  const pending = deferred();
  responses.set("GET /api/mcp/tokens", { tokens: [record], canCreateWriteToken: true });
  responses.set(`DELETE ${path}`, () => pending.promise);
  const view = show();
  await view.findByText(record.name, { exact: true });
  await confirmRevoke(view);
  await ui.waitFor(() => assert.equal(row(view, record.name).getByRole("button", { name: `Revoke ${record.name}` }).disabled, true));
  assert.ok(row(view, record.name).getByText("Revoking..."));
  assert.equal(calls("DELETE").length, 1);
  assert.equal(calls("DELETE")[0].parsed.pathname, path);
  assert.equal(calls("DELETE")[0].parsed.searchParams.get("workspaceId"), workspaceId);
  responses.set("GET /api/mcp/tokens", { tokens: [{ ...record, revokedAt: "2026-12-30T00:00:00.000Z" }], canCreateWriteToken: true });
  await ui.act(async () => pending.resolve({ revoked: true }));
  await view.findByText("MCP token revoked.");
  await view.findByText("Revoked", { selector: ".badge" });
  assert.equal(row(view, record.name).queryByRole("button", { name: /Revoke/ }), null);
  assert.ok(view.getByText("No active tokens. Revoked and expired tokens are listed below."));
  assert.deepEqual(invalidations, [["mcp-tokens", workspaceId]]);
});

for (const [reason, failure, message] of [
  ["reported", new Error("Revocation unavailable"), "Revocation unavailable"],
  ["unexpected", "Unknown failure", "Failed to revoke MCP token."],
]) {
  test(`MCP revoke ${reason} failures leave the token available for retry`, async () => {
    responses.set("GET /api/mcp/tokens", { tokens: [token()], canCreateWriteToken: true });
    responses.set("DELETE /api/mcp/tokens/token-one", () => Promise.reject(failure));
    const view = show();
    await view.findByText("Desktop assistant", { exact: true });
    await confirmRevoke(view);
    await view.findByText(message);
    assert.equal(row(view, "Desktop assistant").getByRole("button", { name: "Revoke Desktop assistant" }).disabled, false);
    assert.equal(view.getByText(message).closest("output").getAttribute("role"), "alert");
    assert.deepEqual(invalidations, []);
  });
}

test("MCP copy actions produce exact endpoint, secret, and client JSON while stale timers preserve the latest feedback", async () => {
  const view = show();
  await loaded(view);
  // A recorded clipboard write precedes the handler's state update; flush both before checking feedback.
  await ui.act(async () => ui.fireEvent.click(view.getByRole("button", { name: "Copy URL" })));
  await view.findByRole("button", { name: "Copied" });
  assert.deepEqual(clipboardWrites, [`${ui.window.location.origin}/api/mcp`]);
  await submit(view);
  await view.findByRole("button", { name: "Copy token" });
  await ui.act(async () => ui.fireEvent.click(view.getByRole("button", { name: "Copy token" })));
  assert.equal(clipboardWrites.at(-1), rawToken);
  assert.ok(view.getByRole("button", { name: "Copy URL" }));
  await ui.act(async () => copyTimeouts[0]());
  assert.equal(view.queryByRole("button", { name: "Copy token" }), null);
  await ui.act(async () => ui.fireEvent.click(view.getByRole("button", { name: "Copy JSON" })));
  assert.equal(clipboardWrites.length, 3);
  assert.deepEqual(JSON.parse(clipboardWrites[2]), { mcpServers: { nest: {
    type: "http", url: `${ui.window.location.origin}/api/mcp`, headers: { Authorization: `Bearer ${rawToken}` },
  } } });
  assert.ok(view.getByRole("button", { name: "Copy token" }));
  await ui.act(async () => copyTimeouts[1]());
  assert.equal(view.queryByRole("button", { name: "Copy JSON" }), null);
  await ui.act(async () => copyTimeouts[2]());
  assert.ok(view.getByRole("button", { name: "Copy JSON" }));
  assert.equal(view.queryByRole("button", { name: "Copied" }), null);
  await ui.act(async () => ui.fireEvent.click(view.getByRole("button", { name: "Copy command" })));
  assert.equal(clipboardWrites.length, 4);
  assert.equal(clipboardWrites[3], `claude mcp add --transport http nest ${ui.window.location.origin}/api/mcp --header "Authorization: Bearer ${rawToken}"`);
});

test("MCP clipboard failure reports a useful message without a copied indicator", async () => {
  clipboardError = new Error("Clipboard permission denied");
  const view = show();
  await loaded(view);
  ui.fireEvent.click(view.getByRole("button", { name: "Copy URL" }));
  await view.findByText("Unable to copy to clipboard.");
  assert.equal(view.queryByRole("button", { name: "Copied" }), null);
  assert.deepEqual(clipboardWrites, []);
  assert.equal(copyTimeouts.length, 0);
});

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authenticateMcpRequest } from "@/lib/mcp/auth";
import { McpAccessError } from "@/lib/mcp/contracts";
import { createNestMcpServer } from "@/lib/mcp/server";
import { allowedMcpOrigin, assertMcpOrigin } from "@/lib/mcp/origin";
import { rateLimitResponse } from "@/lib/security-rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function applyMcpHeaders(response: Response, request: Request): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  const vary = new Set((headers.get("Vary") ?? "").split(",").map((value) => value.trim()).filter(Boolean));
  vary.add("Authorization");
  vary.add("Origin");
  headers.set("Vary", [...vary].join(", "));
  const origin = allowedMcpOrigin(request);
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID");
    headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, Retry-After, MCP-Protocol-Version");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function mcpHttpError(error: unknown, request: Request): Response {
  const limited = rateLimitResponse(error);
  if (limited) return applyMcpHeaders(limited, request);
  if (error instanceof McpAccessError) {
    return applyMcpHeaders(
      Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32001, message: error.message, data: { code: error.code } },
          id: null,
        },
        {
          status: error.status,
          headers: error.status === 401 ? { "WWW-Authenticate": 'Bearer realm="nest-mcp"' } : undefined,
        },
      ),
      request,
    );
  }
  return applyMcpHeaders(
    Response.json(
      {
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal MCP server error" },
        id: null,
      },
      { status: 500 },
    ),
    request,
  );
}

async function handleMcpRequest(request: Request): Promise<Response> {
  try {
    assertMcpOrigin(request);
    const auth = await authenticateMcpRequest(request);
    const server = createNestMcpServer(auth);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(request);
      return applyMcpHeaders(response, request);
    } finally {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  } catch (error) {
    return mcpHttpError(error, request);
  }
}

export async function POST(request: Request) {
  return handleMcpRequest(request);
}

export async function GET(request: Request) {
  try {
    assertMcpOrigin(request);
  } catch (error) {
    return mcpHttpError(error, request);
  }
  return applyMcpHeaders(
    Response.json(
      {
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Stateless MCP endpoint accepts POST requests only.",
        },
        id: null,
      },
      { status: 405, headers: { Allow: "POST, OPTIONS" } },
    ),
    request,
  );
}

export async function DELETE(request: Request) {
  try {
    assertMcpOrigin(request);
  } catch (error) {
    return mcpHttpError(error, request);
  }
  return applyMcpHeaders(
    Response.json(
      {
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Stateless MCP sessions do not support DELETE.",
        },
        id: null,
      },
      { status: 405, headers: { Allow: "POST, OPTIONS" } },
    ),
    request,
  );
}

export async function OPTIONS(request: Request) {
  try {
    assertMcpOrigin(request);
  } catch (error) {
    return mcpHttpError(error, request);
  }
  return applyMcpHeaders(
    new Response(null, {
      status: 204,
      headers: {
        Allow: "POST, OPTIONS",
      },
    }),
    request,
  );
}

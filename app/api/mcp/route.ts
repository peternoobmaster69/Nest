import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authenticateMcpRequest } from "@/lib/mcp/auth";
import { McpAccessError } from "@/lib/mcp/contracts";
import { createNestMcpServer } from "@/lib/mcp/server";
import { rateLimitResponse } from "@/lib/security-rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function applyMcpHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Vary", "Authorization");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function mcpHttpError(error: unknown): Response {
  const limited = rateLimitResponse(error);
  if (limited) return applyMcpHeaders(limited);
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
  );
}

async function handleMcpRequest(request: Request): Promise<Response> {
  try {
    const auth = await authenticateMcpRequest(request);
    const server = createNestMcpServer(auth);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(request);
      return applyMcpHeaders(response);
    } finally {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  } catch (error) {
    return mcpHttpError(error);
  }
}

export async function POST(request: Request) {
  return handleMcpRequest(request);
}

export async function GET() {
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
  );
}

export async function DELETE() {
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
  );
}

export async function OPTIONS() {
  return applyMcpHeaders(
    new Response(null, {
      status: 204,
      headers: {
        Allow: "POST, OPTIONS",
      },
    }),
  );
}

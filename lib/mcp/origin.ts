import { McpAccessError } from "./contracts";

function exactHttpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    return value === url.origin ? url.origin : null;
  } catch {
    return null;
  }
}

export function allowedMcpOrigin(request: Request): string | null {
  const origin = request.headers.get("origin");
  if (!origin || !exactHttpOrigin(origin)) return null;
  const canonicalOrigin = new URL(process.env.NEXTAUTH_URL?.trim() || request.url).origin;
  if (origin === canonicalOrigin) return origin;
  const allowedOrigins = (process.env.MCP_ALLOWED_ORIGINS ?? "").split(",").map((value) => exactHttpOrigin(value.trim()));
  return allowedOrigins.includes(origin) ? origin : null;
}

export function assertMcpOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if ((origin && !allowedMcpOrigin(request)) || (!origin && request.headers.get("sec-fetch-site") === "cross-site")) {
    throw new McpAccessError(403, "MCP request origin is not allowed.", "ORIGIN_NOT_ALLOWED");
  }
}

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { NextResponse } from "next/server";
import { authenticateBearerToken, isAllowedOrigin } from "@/lib/auth";
import { createMcpServer } from "@/lib/mcp-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function isTransientDbError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const causeMsg =
    err && typeof err === "object" && "cause" in err && err.cause instanceof Error
      ? err.cause.message
      : "";
  return /CONNECTION_CLOSED|ECONNRESET|ETIMEDOUT|socket hang up/i.test(
    `${msg} ${causeMsg}`
  );
}

export async function POST(req: Request) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json(
      { error: "Forbidden: invalid Origin header." },
      { status: 403 }
    );
  }

  let user;
  try {
    user = await authenticateBearerToken(req);
  } catch (err) {
    if (isTransientDbError(err)) {
      try {
        user = await authenticateBearerToken(req);
      } catch {
        return NextResponse.json(
          { error: "Service temporarily unavailable. Please retry." },
          { status: 503 }
        );
      }
    } else {
      return NextResponse.json(
        { error: "Authentication service error." },
        { status: 503 }
      );
    }
  }

  if (!user) {
    return NextResponse.json(
      { error: "Unauthorized: valid Bearer token required." },
      { status: 401, headers: { "WWW-Authenticate": "Bearer" } }
    );
  }

  const server = createMcpServer(user, "mcp");
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(req);
  } catch (err) {
    console.error(
      JSON.stringify({
        type: "mcp_request_error",
        ts: new Date().toISOString(),
        user_id: user.userId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return NextResponse.json(
      { error: "Temporary server error while handling MCP request." },
      { status: 503 }
    );
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

export async function GET() {
  return NextResponse.json(
    {
      error: "Method Not Allowed: /mcp is stateless Streamable HTTP (use POST).",
    },
    { status: 405, headers: { Allow: "POST, OPTIONS" } }
  );
}

export async function DELETE() {
  return NextResponse.json(
    { error: "Method Not Allowed: stateless MCP server has no sessions." },
    { status: 405, headers: { Allow: "POST, OPTIONS" } }
  );
}

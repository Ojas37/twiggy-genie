import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { NextResponse } from "next/server";
import { authenticateBearerToken, isAllowedOrigin } from "@/lib/auth";
import { createMcpServer } from "@/lib/mcp-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json(
      { error: "Forbidden: invalid Origin header." },
      { status: 403 }
    );
  }

  const user = await authenticateBearerToken(req);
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

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { after, NextResponse } from "next/server";
import { authenticateBearerToken, isAllowedOrigin } from "@/lib/auth";
import { sendOrderConfirmationEmail } from "@/lib/email";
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
  if (!isAllowedOrigin(req, { allowLocalhostInspector: true })) {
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

  const queuedEmailIds: string[] = [];
  const server = createMcpServer(user, "mcp", (orderId) => {
    queuedEmailIds.push(orderId);
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    const response = await transport.handleRequest(req);
    if (queuedEmailIds.length > 0) {
      const ids = [...queuedEmailIds];
      after(async () => {
        for (const orderId of ids) {
          await sendOrderConfirmationEmail(orderId).catch(() => {});
        }
      });
    }
    return response;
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

export async function OPTIONS(req: Request) {
  if (!isAllowedOrigin(req, { allowLocalhostInspector: true })) {
    return new NextResponse(null, { status: 403 });
  }
  const origin = req.headers.get("origin");
  const headers: Record<string, string> = {
    Allow: "POST, OPTIONS",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return new NextResponse(null, { status: 204, headers });
}

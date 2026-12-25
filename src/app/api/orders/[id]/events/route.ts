import { type NextRequest } from "next/server";
import { getSessionUser } from "@/lib/auth";
import { trackOrder } from "@/lib/commerce";
import { CommerceError } from "@/lib/commerce-math";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TERMINAL_STATUSES = new Set(["DELIVERED", "CANCELLED"]);
const POLL_MS = 3000;
const MAX_DURATION_MS = 55_000; // Cleanly close before serverless timeout; client auto-reconnects.

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getSessionUser(req);
  if (!user) {
    return new Response("Unauthorized", { status: 401 });
  }

  const { id } = await context.params;
  try {
    await trackOrder(user, id);
  } catch (err) {
    if (err instanceof CommerceError) {
      return new Response(err.message, { status: err.status });
    }
    return new Response("Failed to load order", { status: 500 });
  }

  const encoder = new TextEncoder();
  const startedAt = Date.now();
  let lastStatus = "";
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const stream = new ReadableStream({
    async start(controller) {
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        try {
          controller.close();
        } catch {
          // Stream already closed.
        }
      };

      const pushUpdate = async () => {
        if (closed) return;
        try {
          const snapshot = await trackOrder(user, id);
          if (snapshot.status !== lastStatus) {
            lastStatus = snapshot.status;
            controller.enqueue(
              encoder.encode(`event: status\ndata: ${JSON.stringify(snapshot)}\n\n`)
            );
          } else {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          }
          if (
            TERMINAL_STATUSES.has(snapshot.status) ||
            Date.now() - startedAt >= MAX_DURATION_MS
          ) {
            cleanup();
          }
        } catch {
          cleanup();
        }
      };

      req.signal.addEventListener("abort", cleanup);
      await pushUpdate();
      if (!closed) {
        timer = setInterval(() => {
          void pushUpdate();
        }, POLL_MS);
      }
    },
    cancel() {
      closed = true;
      if (timer) clearInterval(timer);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser } from "@/lib/auth";
import { CommerceError } from "@/lib/commerce-math";
import {
  authenticateGuestForGroup,
  getGroupSnapshot,
  type GroupViewer,
} from "@/lib/groups";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id } = await ctx.params;
  if (!UUID_RE.test(id)) {
    return NextResponse.json(
      { error: { code: "NOT_FOUND", reason: "Group order not found." } },
      { status: 404 }
    );
  }

  let viewer: GroupViewer | null = null;
  const host = await getSessionUser(req);
  if (host) {
    viewer = { kind: "host", userId: host.userId };
  }
  const guest = await authenticateGuestForGroup(id, req);
  // Allow a browser signed in as someone else (not host) to still act as a guest for this group.
  if (guest && (!viewer || req.nextUrl.searchParams.get("as") === "guest")) {
    viewer = guest;
  }

  if (!viewer) {
    return NextResponse.json(
      { error: "Unauthorized." },
      { status: 401, headers: { "Referrer-Policy": "no-referrer" } }
    );
  }

  const sinceRaw = req.nextUrl.searchParams.get("since");
  const since =
    sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : undefined;

  try {
    let snapshot;
    try {
      snapshot = await getGroupSnapshot(id, viewer, since);
    } catch (err) {
      // If signed-in user wasn't the host of this group, try their guest cookie for this group.
      if (err instanceof CommerceError && err.status === 404 && viewer.kind === "host" && guest) {
        snapshot = await getGroupSnapshot(id, guest, since);
      } else {
        throw err;
      }
    }

    if (snapshot === null) {
      return new NextResponse(null, {
        status: 304,
        headers: { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
      });
    }

    return NextResponse.json(snapshot, {
      headers: { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
    });
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status, headers: { "Referrer-Policy": "no-referrer" } }
      );
    }
    return NextResponse.json(
      { error: { code: "INTERNAL_ERROR", reason: "Could not load group order." } },
      { status: 500, headers: { "Referrer-Policy": "no-referrer" } }
    );
  }
}

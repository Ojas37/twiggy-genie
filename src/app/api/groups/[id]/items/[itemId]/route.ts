import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getClientIp, getSessionUser, isAllowedOrigin } from "@/lib/auth";
import { CommerceError } from "@/lib/commerce-math";
import {
  authenticateGuestForGroup,
  deleteGroupItem,
  getGroupSnapshot,
  updateGroupItem,
  type GroupViewer,
} from "@/lib/groups";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const patchSchema = z.object({
  quantity: z.number().int().min(0).max(40),
});

async function resolveViewer(id: string, req: NextRequest): Promise<{
  viewer: GroupViewer | null;
  guest: GroupViewer | null;
}> {
  const host = await getSessionUser(req);
  const guest = await authenticateGuestForGroup(id, req);
  const viewer: GroupViewer | null =
    req.nextUrl.searchParams.get("as") === "guest" && guest
      ? guest
      : host
        ? { kind: "host", userId: host.userId }
        : guest;
  return { viewer, guest };
}

export async function PATCH(
  req: NextRequest,
  ctx: { params: Promise<{ id: string; itemId: string }> }
) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const { id, itemId } = await ctx.params;

  const ipRl = checkRateLimit(`grp-item-ip:${getClientIp(req)}`, 120, 60 * 1000);
  if (!ipRl.allowed) {
    return NextResponse.json(
      { error: { code: "RATE_LIMITED", reason: "Too many item updates. Slow down." } },
      { status: 429, headers: { "Retry-After": String(ipRl.retryAfterSeconds) } }
    );
  }
  const grpRl = checkRateLimit(`grp-item-g:${id}`, 180, 60 * 1000);
  if (!grpRl.allowed) {
    return NextResponse.json(
      { error: { code: "RATE_LIMITED", reason: "Too many updates for this group." } },
      { status: 429, headers: { "Retry-After": String(grpRl.retryAfterSeconds) } }
    );
  }

  const resolved = await resolveViewer(id, req);
  let viewer = resolved.viewer;
  const guest = resolved.guest;
  if (!viewer) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: "BAD_REQUEST", reason: "Quantity must be an integer 0–40." } },
      { status: 400 }
    );
  }

  try {
    try {
      await updateGroupItem(id, viewer, itemId, parsed.data.quantity);
    } catch (err) {
      if (err instanceof CommerceError && err.status === 404 && viewer.kind === "host" && guest) {
        viewer = guest;
        await updateGroupItem(id, viewer, itemId, parsed.data.quantity);
      } else {
        throw err;
      }
    }
    const snapshot = await getGroupSnapshot(id, viewer);
    return NextResponse.json(snapshot, {
      headers: { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
    });
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status }
      );
    }
    return NextResponse.json({ error: "Could not update item." }, { status: 500 });
  }
}

export async function DELETE(
  req: NextRequest,
  ctx: { params: Promise<{ id: string; itemId: string }> }
) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const { id, itemId } = await ctx.params;

  const resolved = await resolveViewer(id, req);
  let viewer = resolved.viewer;
  const guest = resolved.guest;
  if (!viewer) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  try {
    try {
      await deleteGroupItem(id, viewer, itemId);
    } catch (err) {
      if (err instanceof CommerceError && err.status === 404 && viewer.kind === "host" && guest) {
        viewer = guest;
        await deleteGroupItem(id, viewer, itemId);
      } else {
        throw err;
      }
    }
    const snapshot = await getGroupSnapshot(id, viewer);
    return NextResponse.json(snapshot, {
      headers: { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
    });
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status }
      );
    }
    return NextResponse.json({ error: "Could not delete item." }, { status: 500 });
  }
}

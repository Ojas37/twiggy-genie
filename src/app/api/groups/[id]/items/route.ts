import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getClientIp, getSessionUser, isAllowedOrigin } from "@/lib/auth";
import { CommerceError } from "@/lib/commerce-math";
import {
  addGroupItem,
  authenticateGuestForGroup,
  getGroupSnapshot,
  type GroupViewer,
} from "@/lib/groups";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const addItemSchema = z.object({
  dish_id: z.string().min(1).max(32),
  quantity: z.number().int().min(1).max(40).default(1),
});

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const { id } = await ctx.params;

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

  const host = await getSessionUser(req);
  const guest = await authenticateGuestForGroup(id, req);
  let viewer: GroupViewer | null =
    req.nextUrl.searchParams.get("as") === "guest" && guest
      ? guest
      : host
        ? { kind: "host", userId: host.userId }
        : guest;

  if (!viewer) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = addItemSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: "BAD_REQUEST", reason: "Valid dish_id and quantity (1–40) are required." } },
      { status: 400 }
    );
  }

  try {
    try {
      await addGroupItem(id, viewer, parsed.data);
    } catch (err) {
      if (err instanceof CommerceError && err.status === 404 && viewer.kind === "host" && guest) {
        viewer = guest;
        await addGroupItem(id, viewer, parsed.data);
      } else {
        throw err;
      }
    }
    const snapshot = await getGroupSnapshot(id, viewer);
    return NextResponse.json(snapshot, {
      status: 201,
      headers: { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
    });
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status }
      );
    }
    return NextResponse.json({ error: "Could not add item." }, { status: 500 });
  }
}

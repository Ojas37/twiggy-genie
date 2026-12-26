import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser, isAllowedOrigin } from "@/lib/auth";
import { CommerceError } from "@/lib/commerce-math";
import { setGroupLocked } from "@/lib/groups";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const { id } = await ctx.params;
  try {
    const res = await setGroupLocked(id, user, false);
    return NextResponse.json(res, { headers: { "Referrer-Policy": "no-referrer" } });
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status }
      );
    }
    return NextResponse.json({ error: "Could not unlock group." }, { status: 500 });
  }
}

import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser, isAllowedOrigin } from "@/lib/auth";
import { previewOrder } from "@/lib/commerce";
import { CommerceError } from "@/lib/commerce-math";

export async function POST(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  try {
    const preview = await previewOrder(user);
    return NextResponse.json(preview);
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status }
      );
    }
    return NextResponse.json({ error: "Preview failed." }, { status: 500 });
  }
}

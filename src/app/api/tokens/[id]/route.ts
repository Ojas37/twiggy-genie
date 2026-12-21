import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser, isAllowedOrigin, revokeApiToken } from "@/lib/auth";

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }

  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const { id } = await context.params;
  const revoked = await revokeApiToken(user.userId, id);
  if (!revoked) {
    return NextResponse.json(
      { error: "Token not found or already revoked." },
      { status: 404 }
    );
  }

  return NextResponse.json({ ok: true });
}

import { asc, desc, eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { chats, messages } from "@/db/schema";
import { getSessionUser, isAllowedOrigin } from "@/lib/auth";

export async function GET(req: NextRequest) {
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const chatRows = await db
    .select()
    .from(chats)
    .where(eq(chats.userId, user.userId))
    .orderBy(desc(chats.updatedAt))
    .limit(1);

  if (chatRows.length === 0) {
    return NextResponse.json({ chat_id: null, messages: [] });
  }

  const msgs = await db
    .select({
      id: messages.id,
      role: messages.role,
      content: messages.content,
      toolCalls: messages.toolCalls,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(eq(messages.chatId, chatRows[0].id))
    .orderBy(asc(messages.createdAt));

  return NextResponse.json({
    chat_id: chatRows[0].id,
    messages: msgs.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      tool_calls: m.toolCalls,
      created_at: m.createdAt.toISOString(),
    })),
  });
}

export async function DELETE(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  await db.delete(chats).where(eq(chats.userId, user.userId));
  return NextResponse.json({ ok: true });
}

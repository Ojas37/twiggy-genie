import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { isAnyLlmConfigured } from "@/lib/llm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  let dbOk = false;
  try {
    await db.execute(sql.raw("select 1"));
    dbOk = true;
  } catch {
    dbOk = false;
  }

  const smtpConfigured = Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
  const llmConfigured = isAnyLlmConfigured();

  return NextResponse.json(
    {
      ok: dbOk,
      service: "twiggy-genie",
      db: dbOk ? "ok" : "error",
      llm_configured: llmConfigured,
      smtp_configured: smtpConfigured,
      timestamp: new Date().toISOString(),
    },
    { status: dbOk ? 200 : 503 }
  );
}

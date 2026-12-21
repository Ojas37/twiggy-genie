import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({
    ok: true,
    service: "twiggy-genie",
    timestamp: new Date().toISOString(),
  });
}

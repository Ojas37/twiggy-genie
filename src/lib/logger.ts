export function logToolCall(entry: {
  userId: string;
  tool: string;
  ok: boolean;
  durationMs: number;
  errorCode?: string;
  source?: "mcp" | "web";
}): void {
  // Never log passwords, bearer tokens, cookies, or emails.
  console.log(
    JSON.stringify({
      type: "tool_call",
      ts: new Date().toISOString(),
      source: entry.source ?? "mcp",
      user_id: entry.userId,
      tool: entry.tool,
      ok: entry.ok,
      duration_ms: entry.durationMs,
      ...(entry.errorCode ? { error_code: entry.errorCode } : {}),
    })
  );
}

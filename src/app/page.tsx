export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-6 px-6 py-16">
      <div className="space-y-2">
        <p className="text-xs font-semibold uppercase tracking-widest text-orange-600">
          Twiggy Genie
        </p>
        <h1 className="text-3xl font-semibold tracking-tight">
          Safe food ordering over MCP and chat
        </h1>
        <p className="text-neutral-600">
          The AI suggests and the code decides. Core scaffold is live; Commerce API,
          MCP server, and Genie chat are being built next.
        </p>
      </div>
      <div className="rounded-lg border border-neutral-200 bg-white p-4 text-sm text-neutral-700 space-y-1">
        <p>
          <span className="font-medium">Health:</span>{" "}
          <code className="rounded bg-neutral-100 px-1.5 py-0.5">/api/health</code>
        </p>
        <p>
          <span className="font-medium">MCP endpoint (planned):</span>{" "}
          <code className="rounded bg-neutral-100 px-1.5 py-0.5">/mcp</code>
        </p>
      </div>
    </main>
  );
}

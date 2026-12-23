// HOSTED DEMO ONLY (PREFLIGHT_DEMO=1): exposes the in-container mock provider's control
// endpoints so the web runner and the spike script can read counters over HTTPS.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED = new Set(["metrics", "reset", "mode", "health"]);

async function forward(req: Request, action: string) {
  if (process.env.PREFLIGHT_DEMO !== "1" || !ALLOWED.has(action)) {
    return Response.json({ error: "not found" }, { status: 404 });
  }
  const base = (process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:4100/v1").replace(/\/v1\/?$/, "");
  const res = await fetch(`${base}/__preflight/${action}`, {
    method: req.method,
    headers: { "content-type": "application/json" },
    body: req.method === "POST" ? await req.text() : undefined,
  });
  return new Response(await res.text(), { status: res.status, headers: { "content-type": "application/json" } });
}

export async function GET(req: Request, ctx: { params: Promise<{ action: string }> }) {
  return forward(req, (await ctx.params).action);
}

export async function POST(req: Request, ctx: { params: Promise<{ action: string }> }) {
  return forward(req, (await ctx.params).action);
}

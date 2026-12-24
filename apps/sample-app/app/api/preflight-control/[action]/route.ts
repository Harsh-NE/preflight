// HOSTED DEMO ONLY: exposes the in-container mock provider's control endpoints over HTTPS for
// the spike script and `preflight check --control`. Off unless PREFLIGHT_DEMO=1 and a
// PREFLIGHT_CONTROL_SECRET is set; every call must send that secret in x-preflight-control-token.
// (The web runner talks to the mock inside the container and never needs this route.)
import { createHash, timingSafeEqual } from "node:crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED = new Set(["metrics", "reset", "mode", "health"]);
const digest = (s: string) => createHash("sha256").update(s).digest();

/** Constant-time comparison (hashing first makes the lengths equal). */
function tokenMatches(given: string | null, secret: string): boolean {
  return given !== null && timingSafeEqual(digest(given), digest(secret));
}

async function forward(req: Request, action: string) {
  const secret = process.env.PREFLIGHT_CONTROL_SECRET;
  if (process.env.PREFLIGHT_DEMO !== "1" || !secret || !ALLOWED.has(action)) {
    return Response.json({ error: "not found" }, { status: 404 });
  }
  if (!tokenMatches(req.headers.get("x-preflight-control-token"), secret)) {
    return Response.json({ error: "forbidden" }, { status: 403 });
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

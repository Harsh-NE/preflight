// Partly protected route (Preflight demo target): capped output, abort signal passed, input
// trimmed, and a custom quota wrapper. The wrapper is the interesting part: see lib/team-quota.ts.
import { openai, MODEL } from "@/lib/openai";
import { withTeamQuota } from "@/lib/team-quota";

// ---- preflight: request limits (written by `preflight fix`; yours to read, tune and keep) ----
// Counters live in this server's memory: right for one long-running server. On serverless hosts
// each instance counts on its own, so use a shared store (e.g. Redis) there.
const PREFLIGHT_LIMITS = { maxRpm: 20, routeRpm: 40, maxInputChars: 4000, maxBodyChars: 128000 };
const preflightClients = new Map<string, { start: number; count: number }>();
const preflightRoute = { start: 0, count: 0 };

/** Why the request is too big to send to an AI model (answered with 413), or null. In a chat only the
 * newest message is capped; the history is bounded by the whole-body limit. */
function preflightTooBig(body: string): string | null {
  if (body.length > PREFLIGHT_LIMITS.maxBodyChars) return "Request too large";
  let json: any;
  try {
    json = JSON.parse(body);
  } catch {
    return body.length > PREFLIGHT_LIMITS.maxInputChars ? "Message too long" : null;
  }
  const texts: string[] = Array.isArray(json?.messages)
    ? [JSON.stringify(json.messages.at(-1)?.content ?? "")]
    : Object.values(json ?? {}).filter((v) => typeof v === "string") as string[];
  return texts.some((text) => text.length > PREFLIGHT_LIMITS.maxInputChars) ? "Message too long" : null;
}

/** Counts one request; false when this client, or the route as a whole, is over its limit for the minute.
 * Clients are told apart by X-Forwarded-For, which a client can forge unless your host overwrites it: the
 * route-wide limit still caps forged IPs. If users sign in, key on their id instead. */
function preflightTakeLimit(req: Request): boolean {
  const now = Date.now();
  const key = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (preflightClients.size > 10_000) preflightClients.clear();
  const client = preflightClients.get(key) ?? { start: now, count: 0 };
  if (now - client.start >= 60_000) Object.assign(client, { start: now, count: 0 });
  if (now - preflightRoute.start >= 60_000) Object.assign(preflightRoute, { start: now, count: 0 });
  if (client.count >= PREFLIGHT_LIMITS.maxRpm || preflightRoute.count >= PREFLIGHT_LIMITS.routeRpm) return false;
  client.count++;
  preflightRoute.count++;
  preflightClients.set(key, client);
  return true;
}
// ---- end preflight ----

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function explain(req: Request) {
  const { question } = await req.json().catch(() => ({ question: "" }));
  const text = String(question ?? "").slice(0, 2000);
  const res = await openai.chat.completions.create(
    {
      model: MODEL,
      messages: [
        { role: "system", content: "Explain the concept simply, in under 120 words." },
        { role: "user", content: text },
      ],
      max_tokens: 200,
    },
    { signal: req.signal },
  );
  return Response.json({ answer: res.choices[0]?.message?.content ?? "" });
}

const preflightWrappedPOST = withTeamQuota(explain);
export async function POST(...args: Parameters<typeof preflightWrappedPOST>) {
  const req = args[0];
  // preflight: forged IPs answered 30/30
  const preflightTooBigReason = preflightTooBig(await req.clone().text());
  if (preflightTooBigReason) return Response.json({ error: preflightTooBigReason }, { status: 413 });
  if (!preflightTakeLimit(req)) return Response.json({ error: "Too many requests. Try again in a minute." }, { status: 429, headers: { "retry-after": "60" } });
  return preflightWrappedPOST(...args);
}

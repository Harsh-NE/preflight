// DELIBERATELY VULNERABLE (Preflight demo target): failure mode 3, the retry storm.
// When the provider answers 429, this loop retries with no ceiling, and the SDK client it uses
// also retries on its own (default 2), so one user request multiplies into many paid calls.
import { openaiDefaultRetries, MODEL } from "@/lib/openai";
import { demoGuards } from "@/lib/demo-guards";

// ---- preflight: request limits (written by `preflight fix`; yours to read, tune and keep) ----
// Counters live in this server's memory: right for one long-running server. On serverless hosts
// each instance counts on its own, so use a shared store (e.g. Redis) there.
const PREFLIGHT_LIMITS = { maxRpm: 60, routeRpm: 40, maxInputChars: 4000, maxBodyChars: 128000 };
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function POST(req: Request) {
  // preflight: bot flood answered 30/30; 50k-char prompt sent 25,021 tokens to the AI
  const preflightTooBigReason = preflightTooBig(await req.clone().text());
  if (preflightTooBigReason) return Response.json({ error: preflightTooBigReason }, { status: 413 });
  if (!preflightTakeLimit(req)) return Response.json({ error: "Too many requests. Try again in a minute." }, { status: 429, headers: { "retry-after": "60" } });
  const guards = demoGuards(req);
  const { text } = await req.json().catch(() => ({ text: "" }));
  let attempt = 0;

  let preflightAttempts = 0; // preflight: one request made 66 AI calls during a 429
  while (true) {
    if (++preflightAttempts > 3) return Response.json({ error: "The AI service is busy. Please try again shortly." }, { status: 503 }); // preflight: at most 3 attempts
    try {
      const res = await openaiDefaultRetries.chat.completions.create(
        {
          model: MODEL,
          messages: [
            { role: "system", content: "Summarize the user's notes in three bullet points." },
            { role: "user", content: String(text ?? "") },
          ],
          max_tokens: 300,
        },
        { ...(guards.has("retry-cap") ? { maxRetries: 0 } : undefined), maxRetries: 0 /* preflight: the loop above already retries; SDK retries would multiply it */ },
      );
      return Response.json({ summary: res.choices[0]?.message?.content ?? "" });
    } catch {
      attempt++;
      if (guards.has("retry-cap") && attempt > 2) {
        return Response.json({ error: "The AI service is busy. Please try again shortly." }, { status: 503 });
      }
      await sleep(100); // "it'll work next time"
    }
  }
}

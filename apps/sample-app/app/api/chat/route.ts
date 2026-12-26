// DELIBERATELY VULNERABLE (Preflight demo target). Four of the five failure modes live here:
//  1. No auth and no rate limit: anyone, including bots, can call it.
//  2. No input-length check: a 50,000-character prompt is forwarded as-is.
//  3. No max_tokens: every answer can run to the model's maximum.
//  4. Zombie stream: the full answer is generated (and saved to history) even after the
//     user closes the tab, because req.signal is never passed to the AI call.
import { openai, MODEL } from "@/lib/openai";
import { saveAnswer } from "@/lib/history";
import { demoGuards } from "@/lib/demo-guards";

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

type Msg = { role: "system" | "user" | "assistant"; content: string };

export async function POST(req: Request) {
  // preflight: bot flood answered 30/30; 50k-char prompt sent 25,007 tokens to the AI
  const preflightTooBigReason = preflightTooBig(await req.clone().text());
  if (preflightTooBigReason) return Response.json({ error: preflightTooBigReason }, { status: 413 });
  if (!preflightTakeLimit(req)) return Response.json({ error: "Too many requests. Try again in a minute." }, { status: 429, headers: { "retry-after": "60" } });
  const guards = demoGuards(req);
  const body = await req.json().catch(() => ({}));
  const messages: Msg[] = Array.isArray(body.messages)
    ? body.messages
    : [{ role: "user", content: String(body.prompt ?? "") }];

  const capped = guards.has("max-tokens") ? { max_tokens: 500 } : {};
  const requestOptions = guards.has("abort-signal") ? { signal: req.signal } : undefined;

  if (body.stream === false) {
    const res = await openai.chat.completions.create({ model: MODEL, messages, ...capped, max_completion_tokens: 4000 /* preflight: 2 AI calls had no output cap; reasoning tokens count toward this cap */ }, requestOptions);
    const text = res.choices[0]?.message?.content ?? "";
    await saveAnswer(text);
    return Response.json({ text });
  }

  const upstream = await openai.chat.completions.create(
    { model: MODEL, messages, stream: true, ...capped, max_completion_tokens: 4000 /* preflight: 2 AI calls had no output cap; reasoning tokens count toward this cap */ },
    { ...requestOptions, signal: req.signal /* preflight: 64 chunks generated after the user left */ },
  );

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let full = "";
      let clientGone = false;
      try {
        for await (const chunk of upstream) {
          const delta = chunk.choices[0]?.delta?.content ?? "";
          full += delta;
          if (!clientGone) {
            try {
              controller.enqueue(encoder.encode(delta));
            } catch {
              // The user closed the tab. We keep going so the whole answer lands in history.
              clientGone = true;
            }
          }
        }
        await saveAnswer(full);
        if (!clientGone) controller.close();
      } catch (err) {
        // With the abort-signal fix, a disconnect lands here and generation stops.
        if (!clientGone) {
          try {
            controller.error(err);
          } catch {}
        }
      }
    },
  });

  return new Response(stream, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
  });
}

// DELIBERATELY VULNERABLE (Preflight demo target). Four of the five failure modes live here:
//  1. No auth and no rate limit: anyone, including bots, can call it.
//  2. No input-length check: a 50,000-character prompt is forwarded as-is.
//  3. No max_tokens: every answer can run to the model's maximum.
//  4. Zombie stream: the full answer is generated (and saved to history) even after the
//     user closes the tab, because req.signal is never passed to the AI call.
import { openai, MODEL } from "@/lib/openai";
import { saveAnswer } from "@/lib/history";
import { demoGuards } from "@/lib/demo-guards";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Msg = { role: "system" | "user" | "assistant"; content: string };

export async function POST(req: Request) {
  const guards = demoGuards(req);
  const body = await req.json().catch(() => ({}));
  const messages: Msg[] = Array.isArray(body.messages)
    ? body.messages
    : [{ role: "user", content: String(body.prompt ?? "") }];

  const capped = guards.has("max-tokens") ? { max_tokens: 500 } : {};
  const requestOptions = guards.has("abort-signal") ? { signal: req.signal } : undefined;

  if (body.stream === false) {
    const res = await openai.chat.completions.create({ model: MODEL, messages, ...capped }, requestOptions);
    const text = res.choices[0]?.message?.content ?? "";
    await saveAnswer(text);
    return Response.json({ text });
  }

  const upstream = await openai.chat.completions.create(
    { model: MODEL, messages, stream: true, ...capped },
    requestOptions,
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

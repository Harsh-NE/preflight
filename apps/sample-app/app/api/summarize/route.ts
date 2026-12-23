// DELIBERATELY VULNERABLE (Preflight demo target): failure mode 3, the retry storm.
// When the provider answers 429, this loop retries with no ceiling, and the SDK client it uses
// also retries on its own (default 2), so one user request multiplies into many paid calls.
import { openaiDefaultRetries, MODEL } from "@/lib/openai";
import { demoGuards } from "@/lib/demo-guards";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function POST(req: Request) {
  const guards = demoGuards(req);
  const { text } = await req.json().catch(() => ({ text: "" }));
  let attempt = 0;

  while (true) {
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
        guards.has("retry-cap") ? { maxRetries: 0 } : undefined,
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

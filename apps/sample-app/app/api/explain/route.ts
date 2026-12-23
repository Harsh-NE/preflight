// Partly protected route (Preflight demo target): capped output, abort signal passed, input
// trimmed, and a custom quota wrapper. The wrapper is the interesting part: see lib/team-quota.ts.
import { openai, MODEL } from "@/lib/openai";
import { withTeamQuota } from "@/lib/team-quota";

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

export const POST = withTeamQuota(explain);

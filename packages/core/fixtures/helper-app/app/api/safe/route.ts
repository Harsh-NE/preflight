import { streamText } from "ai";
import { openai } from "@ai-sdk/openai";
import { Ratelimit } from "@upstash/ratelimit";

const ratelimit = new Ratelimit({} as never);

export async function POST(req: Request) {
  const ip = req.headers.get("x-real-ip") ?? "anon";
  const { success } = await ratelimit.limit(ip);
  if (!success) return new Response("Too many requests", { status: 429 });
  const { prompt } = await req.json();
  if (prompt.length > 4000) return new Response("Too long", { status: 413 });
  const result = streamText({ model: openai("gpt-4o-mini"), prompt, maxOutputTokens: 500, abortSignal: req.signal });
  return result.toTextStreamResponse();
}

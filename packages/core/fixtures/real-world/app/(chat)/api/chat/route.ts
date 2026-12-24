// ai-chatbot shape: zod schema with .max, auth, a custom IP limiter, a per-user quota,
// resumable streams, streamText without maxOutputTokens
import { streamText } from "ai";
import { createResumableStreamContext } from "resumable-stream";
import { auth } from "@/app/(auth)/auth";
import { postRequestBodySchema } from "./schema";

async function checkIpRateLimit(_ip: string) {}
const entitlements = { guest: { maxMessagesPerHour: 20 } };

export async function POST(request: Request) {
  const body = postRequestBodySchema.parse(await request.json());
  const session = await auth();
  if (!session?.user) return new Response("unauthorized", { status: 401 });
  await checkIpRateLimit(request.headers.get("x-forwarded-for") ?? "");
  const messageCount = 3;
  if (messageCount > entitlements.guest.maxMessagesPerHour) return new Response("limit", { status: 429 });
  const ctx = createResumableStreamContext({ waitUntil: () => {} });
  const result = streamText({ model: "openai/gpt-4o-mini" as never, messages: body.message.parts as never });
  return new Response(String(ctx) + String(result));
}

// chatbot-ui shape: the cap comes from a lookup table (cannot be proven here)
import OpenAI from "openai";
import { LIMITS } from "@/lib/limits";
const client = new OpenAI();

export async function POST(request: Request) {
  const { messages, model } = await request.json();
  const r = await client.chat.completions.create({ model, messages, max_tokens: LIMITS[model].MAX_OUTPUT });
  return Response.json(r);
}

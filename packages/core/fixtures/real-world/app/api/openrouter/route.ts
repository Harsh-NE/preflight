// chatbot-ui shape: bring-your-own-key, max_tokens explicitly undefined, no abort signal
import OpenAI from "openai";
import { getServerProfile } from "@/lib/profile";

export async function POST(request: Request) {
  const { messages, model } = await request.json();
  const profile = await getServerProfile();
  const client = new OpenAI({ apiKey: profile.openrouter_api_key || "", baseURL: "https://openrouter.ai/api/v1" });
  const response = await client.chat.completions.create({ model, messages, max_tokens: undefined, stream: true });
  return new Response(response.toReadableStream());
}

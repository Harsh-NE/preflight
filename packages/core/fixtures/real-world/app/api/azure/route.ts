// chatbot-ui shape: a cap on one model only
import OpenAI from "openai";
const client = new OpenAI();

export async function POST(request: Request) {
  const { messages, model } = await request.json();
  const response = await client.chat.completions.create({ model, messages, max_tokens: model === "vision" ? 4096 : null, stream: true }, { signal: request.signal });
  return new Response(response.toReadableStream());
}

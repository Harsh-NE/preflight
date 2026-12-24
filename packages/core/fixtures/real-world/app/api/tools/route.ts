// chatbot-ui shape: `.length > 0` is not an input-size check
import OpenAI from "openai";
const client = new OpenAI();

export async function POST(request: Request) {
  const { messages, tools } = await request.json();
  const response = await client.chat.completions.create({ model: "gpt-4o-mini", messages, tools: tools.length > 0 ? tools : undefined, max_tokens: 800 });
  return Response.json(response);
}

// proven caps: a const in the same file, and Math.min with a literal
import OpenAI from "openai";
const client = new OpenAI();
const CAP = 800;

export async function POST(request: Request) {
  const { messages, want } = await request.json();
  const a = await client.chat.completions.create({ model: "gpt-4o-mini", messages, max_tokens: CAP });
  const b = await client.chat.completions.create({ model: "gpt-4o-mini", messages, max_tokens: Math.min(want, 1000) });
  return Response.json([a, b]);
}

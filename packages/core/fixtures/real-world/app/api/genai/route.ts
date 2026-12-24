// @google/genai: models.generateContentStream with a fixed cap in config
import { GoogleGenAI } from "@google/genai";
const ai = new GoogleGenAI({});

export async function POST(request: Request) {
  const { prompt } = await request.json();
  if (prompt.length > 4000) return new Response("too long", { status: 413 });
  const stream = await ai.models.generateContentStream({ model: "gemini-2.5-flash", contents: prompt, config: { maxOutputTokens: 512, abortSignal: request.signal } });
  return new Response(String(stream));
}

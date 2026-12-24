// @google/genai: ai.chats.create then chat.sendMessageStream
import { GoogleGenAI } from "@google/genai";
const ai = new GoogleGenAI({});

export async function POST(request: Request) {
  const { message } = await request.json();
  const chat = ai.chats.create({ model: "gemini-2.5-flash" });
  const stream = await chat.sendMessageStream({ message });
  return new Response(String(stream));
}

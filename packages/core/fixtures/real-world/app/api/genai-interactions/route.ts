// @google/genai: Interactions API
import { GoogleGenAI } from "@google/genai";
const ai = new GoogleGenAI({});

export async function POST(request: Request) {
  const { input } = await request.json();
  const interaction = await ai.interactions.create({ model: "gemini-2.5-flash", input });
  return Response.json(interaction);
}

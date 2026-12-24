// chatbot-ui shape: legacy Gemini SDK, startChat then sendMessageStream
import { GoogleGenerativeAI } from "@google/generative-ai";

export async function POST(request: Request) {
  const { history, last } = await request.json();
  const genAI = new GoogleGenerativeAI("");
  const model = genAI.getGenerativeModel({ model: "gemini-pro" });
  const chat = model.startChat({ history, generationConfig: { temperature: 0.5 } });
  const response = await chat.sendMessageStream(last);
  return new Response(String(response));
}

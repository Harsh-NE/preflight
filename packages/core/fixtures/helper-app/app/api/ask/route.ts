import { askModel } from "../../../lib/ai";

export async function POST(req: Request) {
  const { question } = await req.json();
  const r = await askModel(question);
  return Response.json(r);
}

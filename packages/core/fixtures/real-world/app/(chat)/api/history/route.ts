import { auth } from "@/app/(auth)/auth";
export async function GET() {
  const session = await auth();
  return Response.json(session);
}
export async function DELETE() {
  const session = await auth();
  return Response.json(session);
}

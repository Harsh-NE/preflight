import { callVendor } from "@/vendor/client";

export async function POST(req: Request) {
  return Response.json(await callVendor(await req.text()));
}

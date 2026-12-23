// Test-only: a copy of fixtures/helper-app with one more route that hard-codes an API key.
// The key is assembled here at run time so no key-shaped string is ever committed: GitHub's
// secret scanning (rightly) blocks pushes that contain one, even a fake.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
let dir: string | null = null;

export function helperApp(): string {
  if (dir) return dir;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-helper-app-"));
  fs.cpSync(path.resolve(here, "../fixtures/helper-app"), dir, { recursive: true });
  const fakeKey = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz0123456789ABCD"].join("-");
  fs.mkdirSync(path.join(dir, "app/api/key"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "app/api/key/route.ts"),
    `import OpenAI from "openai";\nconst client = new OpenAI({ apiKey: "${fakeKey}" });\n\nexport async function GET() {\n  return Response.json(await client.models.list());\n}\n`,
  );
  process.on("exit", () => fs.rmSync(dir!, { recursive: true, force: true }));
  return dir;
}

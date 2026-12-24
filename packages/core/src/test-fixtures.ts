// Test-only fixtures, each a throwaway copy, so tests never read or change the real repo:
// - helperApp(): fixtures/helper-app plus one route that hard-codes an API key. The key is
//   assembled at run time so no key-shaped string is ever committed (GitHub's secret
//   scanning rightly blocks pushes that contain one, even a fake).
// - sampleApp(): StudyBuddy as committed, without your demo edits' build output or state.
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

const SAMPLE_SRC = path.resolve(here, "../../../apps/sample-app");
let sample: string | null = null;

/** A copy of StudyBuddy's source (node_modules linked, not copied, so it still type-checks). */
export function sampleApp(): string {
  if (sample) return sample;
  sample = fs.mkdtempSync(path.join(os.tmpdir(), "pf-sample-"));
  for (const f of ["app", "lib", "tsconfig.json", "package.json", "next-env.d.ts", "preflight.config.json"])
    if (fs.existsSync(path.join(SAMPLE_SRC, f))) fs.cpSync(path.join(SAMPLE_SRC, f), path.join(sample, f), { recursive: true });
  // a guard file left over from a demo run would make StudyBuddy look fixed
  fs.rmSync(path.join(sample, "lib", "preflight-guard.ts"), { force: true });
  // so would routes the web runner's build step generates (app/api/fixed/*)
  fs.rmSync(path.join(sample, "app", "api", "fixed"), { recursive: true, force: true });
  linkModules(sample);
  process.on("exit", () => fs.rmSync(sample!, { recursive: true, force: true }));
  return sample;
}

/** Links StudyBuddy's node_modules into a copy ("junction" needs no admin rights on Windows). */
export function linkModules(dir: string) {
  const target = path.join(SAMPLE_SRC, "node_modules");
  if (fs.existsSync(target) && !fs.existsSync(path.join(dir, "node_modules"))) fs.symlinkSync(target, path.join(dir, "node_modules"), "junction");
}

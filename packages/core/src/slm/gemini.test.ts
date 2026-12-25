import test from "node:test";
import assert from "node:assert/strict";
import { geminiBody, geminiChat, maskSlice } from "./gemini.ts";
import { SPEC } from "./slice.ts";
import { checkAnswer, parseSliceView } from "./checker.ts";

const fakeKey = ["sk", "proj", "A".repeat(24)].join("-"); // built at runtime: no key-shaped string in the repo
const user = [
  "Route: POST /api/chat",
  "Paid calls:",
  "- app/api/integrations/slack/webhooks/incoming/route.ts:3 generateText (non-streaming)",
  "",
  "<slice>",
  "=== app/api/integrations/slack/webhooks/incoming/route.ts ===",
  `1| const client = new OpenAI({ apiKey: "${fakeKey}" });`,
  "2| export async function POST(req: Request) {",
  "3|   const out = await generateText({ model, prompt: (await req.text()).slice(0, 4000), maxOutputTokens: 300 });",
  "4| }",
  "</slice>",
].join("\n");

test("gemini: secrets are masked in code lines only; long file paths in headers stay intact", () => {
  const m = maskSlice(user);
  assert.ok(!m.includes(fakeKey));
  assert.match(m, /\[MASKED\]/);
  assert.match(m, /=== app\/api\/integrations\/slack\/webhooks\/incoming\/route\.ts ===/);
  const body = geminiBody([{ role: "system", content: SPEC.system_prompt }, { role: "user", content: user }]);
  assert.equal(body.systemInstruction.parts[0].text, SPEC.system_prompt);
  assert.ok(!body.contents[0].parts[0].text.includes(fakeKey));
  assert.deepEqual(body.generationConfig.responseJsonSchema, SPEC.response_schema);
  assert.equal(body.generationConfig.temperature, 0);
});

test("gemini: the answer goes through the same checker; a busy API is retried; a bad key fails clearly", async () => {
  const answer = { claims: [{ kind: "output_cap", file: "app/api/integrations/slack/webhooks/incoming/route.ts", line: 3, quote: "maxOutputTokens: 300", value: 300 }, { kind: "rate_limit", file: "app/api/integrations/slack/webhooks/incoming/route.ts", line: 2, quote: "export async function POST", value: 20 }] };
  let calls = 0;
  const fakeFetch = (async (_u: string, init: RequestInit) => {
    calls++;
    assert.equal((init.headers as Record<string, string>)["x-goog-api-key"], "test-key");
    if (calls === 1) return new Response("{}", { status: 503 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 80 } }));
  }) as unknown as typeof fetch;
  const r = await geminiChat("gemini-x", [{ role: "system", content: "s" }, { role: "user", content: user }], { apiKey: "test-key", fetch: fakeFetch, retryBaseMs: 1 });
  assert.equal(calls, 2);
  assert.equal(r.promptTokens, 900);
  const checked = checkAnswer(r.content, parseSliceView(maskSlice(user)));
  assert.equal(checked.surviving.length, 1); // the cap survives; the "rate limit" on the function line does not
  assert.equal(checked.surviving[0].kind, "output_cap");
  const denied = (async () => new Response(JSON.stringify({ error: { message: "API key not valid. Please pass a valid API key." } }), { status: 400 })) as unknown as typeof fetch;
  await assert.rejects(geminiChat("gemini-x", [{ role: "system", content: "s" }, { role: "user", content: user }], { apiKey: "bad", fetch: denied }), /HTTP 400: API key not valid/);
});

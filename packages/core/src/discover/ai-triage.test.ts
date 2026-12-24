import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanProject } from "./scan.ts";
import { aiTriage, triageItems } from "./ai-triage.ts";
import { sampleApp } from "../test-fixtures.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = sampleApp();

/** A fake Gemini that answers every question with `answer`, recording what it was sent. */
function fakeGemini(answer: object, sent: string[] = []): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    sent.push(body.contents[0].parts[0].text);
    assert.equal(body.generationConfig.responseMimeType, "application/json");
    assert.ok(body.generationConfig.responseJsonSchema.properties.quote);
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 60 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
}

test("the custom wrapper is sent with its source file, keys masked", () => {
  const scan = scanProject(SAMPLE);
  const item = triageItems(scan).find((i) => i.question.includes("withTeamQuota"));
  assert.ok(item, "withTeamQuota is a triage candidate");
  assert.deepEqual(item.files.map((f) => f.file), ["app/api/explain/route.ts", "lib/team-quota.ts"]);
});

test("a verified answer becomes a REVIEW finding, never a pass", async () => {
  const scan = scanProject(SAMPLE);
  const answer = {
    kind: "rate_limiter",
    applies: "always",
    keyedOn: "x-forwarded-for request header",
    file: "lib/team-quota.ts",
    line: 16,
    quote: "} else if (++w.count > perMinute) {",
    explanation: "Counts requests per X-Forwarded-For value per minute and answers 429 above the limit.",
  };
  const sent: string[] = [];
  const out = await aiTriage(scan, { apiKey: "test", fetchImpl: fakeGemini(answer, sent) });
  const wrapperFinding = out.added.find((f) => f.file === "lib/team-quota.ts");
  assert.ok(wrapperFinding, "verified answer kept");
  assert.equal(wrapperFinding.severity, "review");
  assert.match(wrapperFinding.message, /header the client can forge/);
  assert.ok(out.added.every((f) => f.severity === "review"));
  assert.ok(!sent.some((t) => /\.env/.test(t.split("\n")[0])));
});

test("an answer whose quote is not in the file is discarded", async () => {
  const scan = scanProject(SAMPLE);
  const bogus = { kind: "rate_limiter", applies: "always", keyedOn: "user id", file: "lib/team-quota.ts", line: 18, quote: "await redis.incr(userKey)", explanation: "made up" };
  const out = await aiTriage(scan, { apiKey: "test", fetchImpl: fakeGemini(bogus) });
  assert.equal(out.added.length, 0);
  assert.ok(out.discarded.length > 0);
  assert.ok(out.discarded.every((d) => /quote not found|not provided|outside/.test(d.reason)));
});

test("dry run sends nothing", async () => {
  const scan = scanProject(SAMPLE);
  let called = false;
  const out = await aiTriage(scan, {
    dryRun: true,
    fetchImpl: (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch,
  });
  assert.equal(called, false);
  assert.ok(out.sent.length > 0);
});

test("a busy Gemini (503) is retried, and duplicate answers for one line are kept once", async () => {
  const scan = scanProject(SAMPLE);
  let calls = 0;
  const answer = { kind: "output_cap", applies: "conditionally", keyedOn: "", file: "app/api/chat/route.ts", line: 23, quote: 'const capped = guards.has("max-tokens") ? { max_tokens: 500 } : {};', explanation: "Capped only when a demo header asks for it." };
  const flaky = (async () => {
    calls++;
    if (calls === 1) return new Response(JSON.stringify({ error: { code: 503, message: "This model is currently experiencing high demand. Try later." } }), { status: 503 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const out = await aiTriage(scan, { apiKey: "test", fetchImpl: flaky, retryBaseMs: 5 });
  assert.ok(calls > 5, "first 503 was retried");
  assert.equal(out.discarded.filter((d) => /503/.test(d.reason)).length, 0);
  assert.equal(out.added.filter((f) => f.file === "app/api/chat/route.ts" && f.line === 23).length, 1, "one answer per line");
  assert.ok(out.added.every((f) => f.reviewOf));
});

test("a timeout is retried and never crashes the scan", async () => {
  const scan = scanProject(SAMPLE);
  let calls = 0;
  const slow = (async () => {
    calls++;
    const err = new Error("The operation was aborted due to timeout");
    err.name = "TimeoutError";
    throw err;
  }) as unknown as typeof fetch;
  const out = await aiTriage(scan, { apiKey: "test", fetchImpl: slow, retryBaseMs: 1 });
  assert.equal(out.added.length, 0);
  assert.ok(out.discarded.length > 0);
  assert.ok(out.discarded.every((d) => /no answer within 90 s/.test(d.reason) && /temporary/.test(d.reason)));
  assert.ok(calls >= 4 * out.discarded.length, "each question tried 4 times");
});

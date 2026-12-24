// Regression lock for "PASS only with proof": patterns found in real open-source apps
// (rewritten in fixtures/real-world), each pinned to the verdict it must get.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanProject } from "./scan.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const r = scanProject(path.resolve(here, "../../fixtures/real-world"));
const verdict = (route: string, failureId: string) => r.findings.filter((f) => f.route === route && f.failureId === failureId).map((f) => f.severity);

test("max_tokens: undefined / null is no cap (FAIL), never a PASS", () => {
  assert.deepEqual(verdict("/api/openrouter", "max-tokens"), ["fail"]);
});

test("a cap on one branch only is a WARN", () => {
  assert.deepEqual(verdict("/api/azure", "max-tokens"), ["warn"]);
});

test("a cap read from a lookup table cannot be proven: REVIEW", () => {
  assert.deepEqual(verdict("/api/lookup", "max-tokens"), ["review"]);
});

test("a same-file const and Math.min with a literal are proven caps", () => {
  assert.deepEqual(verdict("/api/const-cap", "max-tokens"), ["pass", "pass"]);
});

test("`.length > 0` is not an input-size check", () => {
  assert.deepEqual(verdict("/api/tools", "input-cap"), ["fail"]);
});

test("a zod schema with .max() in another file counts as an input check", () => {
  assert.deepEqual(verdict("/api/chat", "input-cap"), ["pass"]);
});

test("a custom limiter or a usage quota is REVIEW (not WARN, not PASS)", () => {
  assert.deepEqual(verdict("/api/chat", "rate-limit"), ["review"]);
});

test("resumable streams: a missing abort signal is REVIEW, with the reason", () => {
  assert.deepEqual(verdict("/api/chat", "abort-signal"), ["review"]);
  assert.match(r.findings.find((f) => f.route === "/api/chat" && f.failureId === "abort-signal")!.message, /resumable/);
  assert.match(r.routes.find((x) => x.path === "/api/chat")!.context!.join(), /resumable/);
  assert.deepEqual(verdict("/api/chat", "max-tokens"), ["fail"], "an uncapped resumable stream is still uncapped");
});

test("Gemini: legacy startChat/sendMessageStream and @google/genai chats, models and interactions are AI calls", () => {
  const ai = new Set(r.routes.filter((x) => x.probeable).map((x) => x.path));
  for (const p of ["/api/gemini-legacy", "/api/genai", "/api/genai-chat", "/api/genai-interactions"]) assert.ok(ai.has(p), `${p} reaches an AI call`);
  assert.deepEqual(verdict("/api/genai", "max-tokens"), ["pass"], "config.maxOutputTokens: 512");
  assert.deepEqual(verdict("/api/genai", "abort-signal"), ["pass"], "config.abortSignal: request.signal");
  assert.deepEqual(verdict("/api/genai-chat", "max-tokens"), ["review"], "the cap may be set where the chat is created");
  assert.deepEqual(verdict("/api/genai-interactions", "max-tokens"), ["fail"]);
});

test("bring-your-own-key routes are labelled", () => {
  assert.match(r.routes.find((x) => x.path === "/api/openrouter")!.context!.join(), /bring your own key/);
});

test("auth helpers the scanner cannot open collapse into one line", () => {
  const auth = r.unresolved.filter((u) => /auth/.test(u.reason));
  assert.equal(auth.length, 1);
  assert.match(auth[0].reason, /^3 calls to auth helpers/);
});

test("no route gets a PASS for anything it does not prove", () => {
  const passes = r.findings.filter((f) => f.severity === "pass").map((f) => `${f.route} ${f.failureId}`).sort();
  assert.deepEqual(passes, ["/api/azure abort-signal", "/api/chat input-cap", "/api/const-cap max-tokens", "/api/const-cap max-tokens", "/api/genai abort-signal", "/api/genai input-cap", "/api/genai max-tokens", "/api/tools max-tokens"]);
});

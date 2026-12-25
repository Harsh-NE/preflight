import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { ConfigSchema } from "../config.ts";
import { scanProject } from "../discover/scan.ts";
import { helperApp, linkModules, sampleApp } from "../test-fixtures.ts";
import type { CheckReport, ProbeResult } from "../types.ts";
import { applyEdits, planFixes } from "./plan.ts";
import { newTsErrors, runUndo, typecheck } from "./apply.ts";
import { GUARD_FILE_TS } from "./guard-template.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = sampleApp();
const FIXTURE = helperApp();
const config = ConfigSchema.parse({});

/** A throwaway copy of StudyBuddy that can be type-checked (node_modules linked, not copied). */
function sampleCopy(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-fix-"));
  for (const f of ["app", "lib", "tsconfig.json", "package.json", "next-env.d.ts"]) fs.cpSync(path.join(SAMPLE, f), path.join(dir, f), { recursive: true });
  linkModules(dir);
  return dir;
}

const probe = (route: string, id: ProbeResult["probe"], outcome: ProbeResult["outcome"], counters: ProbeResult["counters"] = {}): ProbeResult =>
  ({ probe: id, title: id, route, failureId: "rate-limit", outcome, evidenceLevel: "mock", statuses: {}, counters, evidence: "" }) as ProbeResult;

/** The evidence the explain route needs before Preflight will wrap a custom limiter. */
const checkReport = {
  routes: [{ path: "/api/explain", stream: false, probes: [probe("/api/explain", "flood", "pass"), probe("/api/explain", "spoof", "fail", { accepted: 30, requestsSent: 30 })] }],
} as unknown as CheckReport;

test("plan (inline, the default): limits written into each route, no import, the leaked key stays manual", () => {
  const plan = planFixes(scanProject(SAMPLE), checkReport, config);
  const byFile = Object.fromEntries([...plan.files].map(([f, v]) => [f, v.after]));
  assert.deepEqual(Object.keys(byFile).sort(), ["app/api/chat/route.ts", "app/api/explain/route.ts", "app/api/summarize/route.ts"]);
  assert.equal(plan.guard, null, "no shared guard file");
  for (const f of Object.values(byFile)) {
    assert.doesNotMatch(f, /withPreflight|preflight-guard/);
    assert.match(f, /const PREFLIGHT_LIMITS = \{ maxRpm: 20, routeRpm: 40, maxInputChars: 4000, maxBodyChars: 128000 \};/);
  }
  assert.match(byFile["app/api/chat/route.ts"], /export async function POST\(req: Request\) \{\r?\n  \/\/ preflight: [^\r\n]*\r?\n  const preflightTooBigReason = preflightTooBig\(await req\.clone\(\)\.text\(\)\);/);
  // explain keeps its own withTeamQuota wrapper; Preflight's checks run before it
  assert.match(byFile["app/api/explain/route.ts"], /const preflightWrappedPOST = withTeamQuota\(explain\);\r?\nexport async function POST\(\.\.\.args: Parameters<typeof preflightWrappedPOST>\) \{\r?\n  const req = args\[0\];\r?\n  \/\/ preflight: forged IPs answered 30\/30/);
  assert.match(byFile["app/api/explain/route.ts"], /return preflightWrappedPOST\(\.\.\.args\);/);
  assert.match(byFile["app/api/chat/route.ts"], /...capped, max_completion_tokens: 4000 \/\* preflight:/);
  assert.match(byFile["app/api/chat/route.ts"], /\{ \.\.\.requestOptions, signal: req\.signal \/\* preflight:/);
  assert.match(byFile["app/api/summarize/route.ts"], /if \(\+\+preflightAttempts > 3\) return Response\.json/);
  assert.deepEqual(plan.manual.map((m) => m.failureId), ["leaked-key"]);
});

test("plan (helper style): one shared guard file and withPreflight(), existing wrappers kept", () => {
  const plan = planFixes(scanProject(SAMPLE), checkReport, config, { style: "helper" });
  const byFile = Object.fromEntries([...plan.files].map(([f, v]) => [f, v.after]));
  assert.match(byFile["app/api/chat/route.ts"], /export const POST = withPreflight\(postHandler, \{ maxRpm: 20, routeRpm: 40, maxInputChars: 4000 \}\);/);
  assert.match(byFile["app/api/chat/route.ts"], /...capped, max_completion_tokens: 4000 \/\* preflight:/);
  assert.match(byFile["app/api/chat/route.ts"], /\{ \.\.\.requestOptions, signal: req\.signal \/\* preflight:/);
  assert.match(byFile["app/api/explain/route.ts"], /withPreflight\(withTeamQuota\(explain\), /);
  assert.match(byFile["app/api/summarize/route.ts"], /maxRetries: 0 \/\* preflight:/);
  assert.equal(plan.guard?.file, "lib/preflight-guard.ts");
});

test("plan: without live evidence a custom limiter is left alone", () => {
  const plan = planFixes(scanProject(SAMPLE), null, config);
  assert.equal(plan.files.has("app/api/explain/route.ts"), false);
  assert.ok(plan.skipped.some((s) => s.route === "/api/explain" && s.failureId === "rate-limit"));
});

for (const style of ["inline", "helper"] as const)
test(`${style}: patched code scans clean, and every keep/discard combination compiles`, { timeout: 240_000 }, () => {
  const dir = sampleCopy();
  try {
    const before = typecheck(dir);
    assert.equal(before.ran, true, before.reason);
    const plan = planFixes(scanProject(dir), checkReport, config, { style });
    if (plan.guard) fs.writeFileSync(path.join(dir, plan.guard.file), plan.guard.content);
    const files = [...plan.files];

    // all applied: the scanner now sees guards everywhere it complained
    for (const [f, v] of files) fs.writeFileSync(path.join(dir, f), v.after);
    const rescan = scanProject(dir);
    // every route still reaches its paid call after the fix (an inline guard must not hide it)
    for (const r of ["/api/chat", "/api/explain", "/api/summarize"]) assert.ok(rescan.routes.find((x) => x.path === r)?.sinks.length, `${r} lost its paid call`);
    const after = rescan.findings.filter((f) => f.failureId !== "leaked-key" && f.source === "static");
    assert.deepEqual(after.filter((f) => f.severity !== "pass").map((f) => `${f.severity} ${f.failureId} ${f.file}:${f.line}`), []);

    // each subset of kept files (the guard file kept)
    for (let mask = 0; mask < 1 << files.length; mask++) {
      files.forEach(([f, v], i) => fs.writeFileSync(path.join(dir, f), mask & (1 << i) ? v.after : v.before));
      const t = typecheck(dir);
      assert.deepEqual(newTsErrors(before.errors, t.errors), [], `combination ${mask.toString(2)} broke the build`);
    }
    // helper style: the guard file discarded while a route still imports it, and verify must notice
    if (plan.guard) {
      files.forEach(([f, v]) => fs.writeFileSync(path.join(dir, f), v.after));
      fs.rmSync(path.join(dir, plan.guard.file));
      const broken = typecheck(dir);
      assert.ok(newTsErrors(before.errors, broken.errors).some((e) => e.code === "TS2307"));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("helper code: the cap lands in the helper; a signal the helper cannot see is a manual step", () => {
  const plan = planFixes(scanProject(FIXTURE), null, config);
  const helper = plan.files.get("lib/ai.ts")?.after ?? "";
  assert.match(helper, /max_completion_tokens: 4000/);
  assert.ok(!plan.files.has("app/api/broken/route.ts"), "a file with a syntax error is never edited");
});

test("edits keep Windows line endings", () => {
  const out = applyEdits("a\r\nb\r\n", [{ pos: 3, end: 3, text: "x\ny\n" }]);
  assert.equal(out, "a\r\nx\r\ny\r\nb\r\n");
});

test("undo restores the originals byte for byte and never overwrites later edits", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-undo-"));
  try {
    const sha = async (s: string) => (await import("node:crypto")).createHash("sha256").update(s).digest("hex");
    const run = path.join(dir, ".preflight", "last-run");
    fs.mkdirSync(path.join(run, "files"), { recursive: true });
    fs.writeFileSync(path.join(run, "files", "a.ts"), "original a\n");
    fs.writeFileSync(path.join(run, "files", "b.ts"), "original b\n");
    fs.writeFileSync(path.join(dir, "a.ts"), "patched a\n");
    fs.writeFileSync(path.join(dir, "b.ts"), "patched b, then edited by hand\n");
    fs.writeFileSync(path.join(dir, "guard.ts"), "guard\n");
    return Promise.all(["original a\n", "patched a\n", "original b\n", "patched b\n", "guard\n"].map(sha)).then(([oa, pa, ob, pb, g]) => {
      fs.writeFileSync(
        path.join(run, "manifest.json"),
        JSON.stringify({ files: [{ path: "a.ts", created: false, beforeSha: oa, afterSha: pa }, { path: "b.ts", created: false, beforeSha: ob, afterSha: pb }, { path: "guard.ts", created: true, beforeSha: "", afterSha: g }] }),
      );
      const r = runUndo({ project: dir });
      assert.deepEqual(r.restored, ["a.ts"]);
      assert.deepEqual(r.removed, ["guard.ts"]);
      assert.equal(r.kept[0]?.file, "b.ts");
      assert.equal(fs.readFileSync(path.join(dir, "a.ts"), "utf8"), "original a\n");
      assert.equal(fs.readFileSync(path.join(dir, "b.ts"), "utf8"), "patched b, then edited by hand\n");
      const forced = runUndo({ project: dir, force: true });
      assert.deepEqual(forced.restored, ["b.ts"]);
      assert.equal(fs.readFileSync(path.join(dir, "b.ts"), "utf8"), "original b\n");
    });
  } finally {
    setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 0);
  }
});

test("guard: 413 before any counting, 429 per client, route budget stops forged IPs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-guard-"));
  fs.writeFileSync(path.join(dir, "guard.ts"), GUARD_FILE_TS);
  const { withPreflight } = await import(pathToFileURL(path.join(dir, "guard.ts")).href);
  let calls = 0;
  const handler = withPreflight(async () => {
    calls++;
    return new Response("ok");
  }, { maxRpm: 3, routeRpm: 5, maxInputChars: 100 });
  const req = (ip: string, body: unknown) => new Request("http://x/api", { method: "POST", headers: { "x-forwarded-for": ip, "content-type": "application/json" }, body: JSON.stringify(body) });

  assert.equal((await handler(req("1.1.1.1", { messages: [{ role: "user", content: "a".repeat(101) }] }))).status, 413);
  assert.equal((await handler(req("1.1.1.1", { question: "b".repeat(101) }))).status, 413);
  const long = { messages: Array.from({ length: 5 }, () => ({ role: "user", content: "c".repeat(90) })) };
  assert.equal((await handler(req("1.1.1.1", long))).status, 200, "a long chat of short messages is fine");
  // a document pasted earlier in the chat, then a short question: a real conversation, not an attack
  const history = { messages: [{ role: "user", content: "d".repeat(2_000) }, { role: "assistant", content: "ok" }, { role: "user", content: "and now?" }] };
  assert.equal((await handler(req("9.9.9.9", history))).status, 200, "a long earlier message with a short newest one passes");
  // ...but the whole body is still bounded (32 x maxInputChars = 3,200 here)
  const huge = { messages: [{ role: "user", content: "e".repeat(3_300) }, { role: "user", content: "hi" }] };
  assert.equal((await handler(req("9.9.9.9", huge))).status, 413);
  assert.equal((await handler(req("9.9.9.9", { prompt: "f".repeat(101) }))).status, 413, "single-turn { prompt } falls back to every text field");
  assert.equal((await handler(req("1.1.1.1", { q: "hi" }))).status, 200);
  assert.equal((await handler(req("1.1.1.1", { q: "hi" }))).status, 200);
  const limited = await handler(req("1.1.1.1", { q: "hi" }));
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  // forged IPs: each new identity gets through until the route budget (5) is spent
  // the route budget (5) already holds 4 (three from 1.1.1.1, one history request): one more gets in
  const forged = await Promise.all(["2.2.2.2", "3.3.3.3", "4.4.4.4"].map((ip) => handler(req(ip, { q: "hi" }))));
  assert.deepEqual(forged.map((r) => r.status), [200, 429, 429]);
  assert.equal(calls, 5);
  fs.rmSync(dir, { recursive: true, force: true });
});

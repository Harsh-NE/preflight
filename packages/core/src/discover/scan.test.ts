import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanProject } from "./scan.ts";
import { helperApp } from "../test-fixtures.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.resolve(here, "../../../../apps/sample-app");
const FIXTURE = helperApp();
const sig = (f: { severity: string; failureId: string; file: string }) => `${f.severity} ${f.failureId} ${f.file}`;

test("golden: StudyBuddy findings", () => {
  const r = scanProject(SAMPLE);
  assert.deepEqual(r.skipped, []);
  assert.equal(r.blocksLiveTest, false);
  assert.deepEqual(
    r.routes.filter((x) => x.probeable).map((x) => x.path),
    ["/api/chat", "/api/explain", "/api/summarize"],
  );
  const got = r.findings.map(sig).sort();
  const expected = [
    "critical leaked-key lib/client-config.ts",
    "fail rate-limit app/api/chat/route.ts",
    "fail input-cap app/api/chat/route.ts",
    "warn max-tokens app/api/chat/route.ts",
    "warn max-tokens app/api/chat/route.ts",
    "warn abort-signal app/api/chat/route.ts",
    "review rate-limit app/api/explain/route.ts",
    "pass input-cap app/api/explain/route.ts",
    "pass max-tokens app/api/explain/route.ts",
    "fail rate-limit app/api/summarize/route.ts",
    "fail input-cap app/api/summarize/route.ts",
    "pass max-tokens app/api/summarize/route.ts",
    "warn retry-cap app/api/summarize/route.ts",
  ].sort();
  assert.deepEqual(got, expected);
  assert.equal(r.routes.find((x) => x.path === "/api/summarize")?.bodyTemplate, '{"text":"{{input}}"}');
  assert.equal(r.routes.find((x) => x.path === "/api/explain")?.wrapper, "withTeamQuota");
});

test("follows helpers, skips broken files, lists lost imports, blocks on a hard-coded key", () => {
  const r = scanProject(FIXTURE);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0].file, /broken\/route\.ts$/);
  assert.match(r.skipped[0].reason, /syntax error at line 2/);
  assert.equal(r.unresolved.length, 1);
  assert.match(r.unresolved[0].reason, /callVendor/);
  assert.equal(r.blocksLiveTest, true);

  const ask = r.routes.find((x) => x.path === "/api/ask")!;
  assert.deepEqual(ask.sinks.map((s) => `${s.file} via ${s.via.join(">")}`), ["lib/ai.ts via askModel"]);
  assert.ok(r.findings.some((f) => sig(f) === "fail max-tokens lib/ai.ts" && f.route === "/api/ask"));

  const safe = r.findings.filter((f) => f.route === "/api/safe");
  assert.deepEqual(safe.map((f) => f.severity), ["pass", "pass", "pass", "pass"]);
});

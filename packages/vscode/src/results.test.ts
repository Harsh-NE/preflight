import test from "node:test";
import assert from "node:assert/strict";
import { parseCliJson, problemsFrom, summaryOf } from "./results.ts";

const report = {
  tool: "preflight",
  routes: [
    {
      path: "/api/summarize",
      probes: [
        { probe: "retry-storm", title: "429 retry storm", outcome: "fail", evidence: "1 request -> 83 AI calls", cause: { file: "app/api/summarize/route.ts", line: 33, message: "the retry ceiling applies only under a condition" } },
        { probe: "output-cap", title: "Output cap", outcome: "pass", evidence: "capped" },
      ],
    },
  ],
  scan: {
    findings: [
      { file: "app/api/summarize/route.ts", line: 33, severity: "fail", source: "static", message: "the retry ceiling applies only under a condition", route: "/api/summarize" },
      { file: "app/api/summarize/route.ts", line: 26, severity: "review", source: "ai", message: "local model", route: "/api/summarize", claim: { kind: "output_cap", value: 300 }, proof: { verdict: "confirmed", probe: "output-cap", evidence: "capped at 300" } },
      { file: "app/api/summarize/route.ts", line: 33, severity: "review", source: "ai", message: "local model", route: "/api/summarize", claim: { kind: "retry_bound", value: 2 }, proof: { verdict: "refuted", probe: "retry-storm", evidence: "83 AI calls" } },
      { file: "lib/client-config.ts", line: 5, severity: "critical", source: "static", message: "NEXT_PUBLIC_ key" },
    ],
  },
};

test("results: failing attacks are errors at their cause, AI pointers carry their verdict, nothing is shown twice", () => {
  const p = problemsFrom(report as never);
  assert.equal(p.length, 4);
  assert.equal(p[0].level, "error");
  assert.match(p[0].message, /^FAIL \/api\/summarize: 429 retry storm/);
  assert.deepEqual(p.filter((x) => x.source === "ai").map((x) => [x.level, x.message.split(" ")[0]]), [["info", "CONFIRMED"], ["warning", "REFUTED"]]);
  assert.equal(p.find((x) => x.file === "lib/client-config.ts")!.level, "error");
  assert.equal(summaryOf(report as never), "1 failing, 1 passing attacks · AI pointers: 1 confirmed, 1 refuted, 0 not proven");
});

test("results: reads pretty-printed JSON after progress lines", () => {
  const out = "· scanning\n· done\n{\n  \"tool\": \"preflight\",\n  \"routes\": []\n}\n";
  assert.deepEqual(parseCliJson(out), { tool: "preflight", routes: [] });
  assert.equal(parseCliJson("no json here"), null);
});

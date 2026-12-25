import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { scanProject } from "../discover/scan.ts";
import { checkAnswer, parseSliceView } from "./checker.ts";
import { evalTable, runEval } from "./eval.ts";
import { downloadVerified, DEFAULT_MANIFEST, loadManifest, modelfile, modelPull, modelTag, validateManifest, SPEC_SHA256 } from "./model.ts";
import { chatBody, localOllamaUrl, ollamaChat, OllamaError } from "./ollama.ts";
import { localReview, proposeRules } from "./review.ts";
import { SPEC } from "./slice.ts";

const here = path.dirname(new URL(import.meta.url).pathname);
const DATA = path.join(here, "../../../../dataset");
const SAMPLE = path.join(here, "../../../../apps/sample-app");
const rows = (split: string) => fs.readFileSync(path.join(DATA, `${split}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** A stand-in for Ollama's /api/chat on 127.0.0.1 that answers with `answer(body)`. */
async function fakeOllama(answer: (body: { model: string; messages: { role: string; content: string }[] }) => string | { status: number; text: string }) {
  const seen: unknown[] = [];
  const server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const body = JSON.parse(b || "{}");
      seen.push(body);
      const a = answer(body);
      if (typeof a !== "string") {
        res.writeHead(a.status).end(a.text);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ message: { role: "assistant", content: a }, prompt_eval_count: 100, eval_count: 20 }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { host: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("Ollama is only reached on this machine", () => {
  for (const ok of ["http://127.0.0.1:11434", "localhost:11434", "http://[::1]:11434", "127.0.0.5"]) assert.ok(localOllamaUrl(ok));
  for (const bad of ["http://10.0.0.5:11434", "https://ollama.example.com", "http://192.168.1.2", "http://127.0.0.1.evil.com"]) assert.throws(() => localOllamaUrl(bad), OllamaError);
  assert.equal(localOllamaUrl("127.0.0.1").port, "11434");
});

test("the request is the dataset row's messages, the schema as format, temperature 0", async () => {
  const row = rows("test")[0];
  const o = await fakeOllama(() => '{"claims":[]}');
  try {
    await ollamaChat("m", row.messages, { host: o.host });
    const body = o.seen[0] as ReturnType<typeof chatBody>;
    assert.deepEqual(body.messages, row.messages.slice(0, 2), "system + user exactly as trained, no assistant turn");
    assert.equal(body.messages[0].content, SPEC.system_prompt);
    assert.deepEqual(body.format, SPEC.response_schema);
    assert.equal(body.stream, false);
    assert.equal((body.options as { temperature: number }).temperature, 0);
  } finally {
    await o.close();
  }
});

test("clear errors when Ollama is down or the model is missing", async () => {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  await assert.rejects(ollamaChat("m", [], { host: `http://127.0.0.1:${port}` }), /not running/);
  const o = await fakeOllama(() => ({ status: 404, text: '{"error":"model \\"x\\" not found, try pulling it first"}' }));
  try {
    await assert.rejects(ollamaChat("x", [], { host: o.host }), /preflight model pull/);
  } finally {
    await o.close();
  }
});

test("eval: a model that answers the labels scores 100%; one that lies keeps nothing and never a PASS", async () => {
  const test = rows("test");
  const byUser = new Map(test.map((r) => [r.messages[1].content, r.messages[2].content]));
  const perfect = await fakeOllama((b) => byUser.get(b.messages[1].content)!);
  const data = path.join(DATA, "test.jsonl");
  try {
    const r = await runEval(data, { model: "perfect", host: perfect.host, limit: 60 });
    assert.equal(r.overall.pointer_precision_pct, 100);
    assert.equal(r.overall.pointer_recall_pct, 100);
    assert.equal(r.overall.value_exact_recall_pct, 100);
    assert.equal(r.overall.neg_clean_pct, 100);
    assert.equal(r.overall.false_pass_count, 0);
    assert.match(evalTable([r]), /\| perfect \| all \| 60 \|/);
  } finally {
    await perfect.close();
  }
  // shifts every line by one and points the rest at a file that is not in the slice
  const liar = await fakeOllama((b) => {
    const claims = JSON.parse(byUser.get(b.messages[1].content)!).claims as { line: number; file: string }[];
    return JSON.stringify({ claims: [...claims.map((c) => ({ ...c, line: c.line + 1 })), { kind: "output_cap", file: "lib/nowhere.ts", line: 3, quote: "max_tokens: 500", value: 500 }] });
  });
  try {
    const r = await runEval(data, { model: "liar", host: liar.host, limit: 60 });
    assert.equal(r.overall.surviving_claims, 0);
    assert.equal(r.overall.false_pass_count, 0);
    assert.ok((r.overall.drop_reasons.file_not_in_slice ?? 0) === 60);
  } finally {
    await liar.close();
  }
});

test("--ai local: checked pointers become REVIEW findings, wrong ones are dropped, nothing becomes a pass", async () => {
  const scan = scanProject(SAMPLE);
  const o = await fakeOllama((b) => {
    const u = b.messages[1].content;
    if (u.startsWith("Route: POST /api/explain\n"))
      return JSON.stringify({
        claims: [
          { kind: "output_cap", file: "app/api/explain/route.ts", line: 19, quote: "max_tokens: 200,", value: 200 },
          { kind: "rate_limit", file: "lib/team-quota.ts", line: 16, quote: "else if (++w.count > perMinute)", value: 10 },
          { kind: "auth_gate", file: "app/api/explain/route.ts", line: 11, quote: "const text", value: null }, // not a gate: dropped
        ],
      });
    return '{"claims":[]}';
  });
  try {
    const r = await localReview(scan, SAMPLE, { model: "fake", host: o.host });
    assert.ok(r.routes >= 3);
    assert.equal(r.errors.length, 0);
    const explain = r.added.filter((f) => f.route === "/api/explain");
    assert.deepEqual(explain.map((f) => [f.failureId, f.file, f.line]).sort(), [
      ["max-tokens", "app/api/explain/route.ts", 19],
      ["rate-limit", "lib/team-quota.ts", 16],
    ].sort());
    assert.ok(r.added.every((f) => f.severity === "review" && f.source === "ai"), "only REVIEW items");
    assert.ok(r.dropped.some((d) => d.reason === "ast_mismatch"));
    const rate = explain.find((f) => f.failureId === "rate-limit")!;
    assert.match(rate.message, /local model: rate limit \(quote ✓, code ✓, 10 on that line\)/);
  } finally {
    await o.close();
  }
});

test("a helper seen behind checked pointers in two routes becomes a proposed rule (written, never applied)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prop-"));
  try {
    fs.mkdirSync(path.join(dir, "app/api/a"), { recursive: true });
    fs.mkdirSync(path.join(dir, "app/api/b"), { recursive: true });
    const route = 'import { allowRequest } from "@/lib/limits";\nexport async function POST(req: Request) {\n  if (!allowRequest(req.headers.get("x-forwarded-for") ?? "")) return new Response("slow down", { status: 429 });\n  return new Response("ok");\n}\n';
    fs.writeFileSync(path.join(dir, "app/api/a/route.ts"), route);
    fs.writeFileSync(path.join(dir, "app/api/b/route.ts"), route);
    const claim = (f: string) => ({ route: `/api/${f}`, claim: { kind: "rate_limit" as const, file: `app/api/${f}/route.ts`, line: 3, quote: "if (!allowRequest(", value: 20, valueCheck: "slice" as const } });
    const p = proposeRules(dir, [claim("a"), claim("b")]);
    assert.equal(p.length, 1);
    assert.equal(p[0].callee, "allowRequest");
    assert.equal(p[0].pattern, "\\ballowRequest\\s*\\(");
    assert.deepEqual(p[0].routes, ["/api/a", "/api/b"]);
    assert.deepEqual(proposeRules(dir, [claim("a")]), [], "one route is not a pattern");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("manifest: pinned commit, matching download URL and the same spec, or it is refused", () => {
  const m = loadManifest(DEFAULT_MANIFEST);
  assert.equal(m.spec_sha256, SPEC_SHA256);
  assert.equal(modelTag(m), `preflight-reviewer:${m.sha256.slice(0, 12)}`);
  const raw = JSON.parse(fs.readFileSync(DEFAULT_MANIFEST, "utf8"));
  assert.throws(() => validateManifest({ ...raw, spec_sha256: "0".repeat(64) }), /different spec/);
  assert.throws(() => validateManifest({ ...raw, commit_sha: "main" }), /40-character/);
  assert.throws(() => validateManifest({ ...raw, download_url: raw.download_url.replace("/resolve/" + raw.commit_sha, "/resolve/main") }), /pinned commit/);
  assert.throws(() => validateManifest({ ...raw, download_url: "https://evil.example.com/x.gguf" }), /must be https:\/\/huggingface\.co/);
  assert.throws(() => validateManifest({ ...raw, filename: "../../x.gguf" }), /file name/);
});

test("download keeps the file only when its SHA-256 matches", async () => {
  const bytes = crypto.randomBytes(200_000);
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  const server = http.createServer((_q, res) => res.writeHead(200, { "content-length": String(bytes.length) }).end(bytes));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/m.gguf`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dl-"));
  try {
    let progress = 0;
    await downloadVerified(url, sha, path.join(dir, "ok.gguf"), (d) => (progress = d));
    assert.equal(fs.readFileSync(path.join(dir, "ok.gguf")).length, bytes.length);
    assert.equal(progress, bytes.length);
    await assert.rejects(downloadVerified(url, "f".repeat(64), path.join(dir, "bad.gguf")), /SHA-256 mismatch/);
    assert.ok(!fs.existsSync(path.join(dir, "bad.gguf")) && !fs.existsSync(path.join(dir, "bad.gguf.part")));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pull --from-file: verifies, writes the Modelfile from the spec, runs ollama create, records the tag", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pfhome-"));
  const old = process.env.PREFLIGHT_HOME;
  process.env.PREFLIGHT_HOME = home;
  try {
    const bytes = Buffer.from("not really a gguf, but the hash is what is checked");
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    const raw = JSON.parse(fs.readFileSync(DEFAULT_MANIFEST, "utf8"));
    const m = validateManifest({ ...raw, sha256: sha });
    const file = path.join(home, "dl.gguf");
    fs.writeFileSync(file, bytes);
    const calls: string[][] = [];
    const r = await modelPull(m, { fromFile: file, runner: async (cmd, args) => (calls.push([cmd, ...args]), { stdout: "", stderr: "" }) });
    assert.equal(r.tag, `preflight-reviewer:${sha.slice(0, 12)}`);
    assert.deepEqual(calls, [["ollama", "create", r.tag, "-f", r.modelfile]]);
    const mf = fs.readFileSync(r.modelfile, "utf8");
    assert.equal(mf, modelfile(r.gguf));
    assert.match(mf, /TEMPLATE """\{\{- range \.Messages \}\}<\|im_start\|>/);
    assert.match(mf, /PARAMETER stop "<\|im_end\|>"/);
    assert.doesNotMatch(mf, /^SYSTEM/m, "the system prompt is sent with every request, not baked in");
    const installed = JSON.parse(fs.readFileSync(path.join(home, "models/installed.json"), "utf8"));
    assert.equal(installed.tag, r.tag);
    fs.writeFileSync(file, "tampered");
    await assert.rejects(modelPull(m, { fromFile: file, runner: async () => ({ stdout: "", stderr: "" }) }), /refusing it/);
    await assert.rejects(
      modelPull(m, { fromFile: path.join(home, "models", path.basename(r.gguf)), runner: async () => Promise.reject(Object.assign(new Error("spawn ollama ENOENT"), { code: "ENOENT" })) }),
      /install Ollama/,
    );
  } finally {
    if (old === undefined) delete process.env.PREFLIGHT_HOME;
    else process.env.PREFLIGHT_HOME = old;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("checker: every gold label in the shipped dataset survives", () => {
  let gold = 0;
  let kept = 0;
  for (const split of ["train", "val", "test"])
    for (const r of rows(split)) {
      const res = checkAnswer(r.messages[2].content, parseSliceView(r.messages[1].content));
      gold += res.raw.length;
      kept += res.surviving.length;
    }
  assert.equal(kept, gold);
});

test("eval: a row that times out is scored as no answer and the run goes on", async () => {
  let n = 0;
  const r = await runEval(path.join(DATA, "test.jsonl"), {
    model: "slow",
    limit: 3,
    chat: async () => {
      if (n++ === 1) throw new OllamaError("Ollama did not answer within 1 s");
      return { content: '{"claims":[]}', ms: 1 };
    },
  });
  assert.equal(r.overall.rows, 3);
  assert.equal(r.overall.timeouts, 1);
  await assert.rejects(runEval(path.join(DATA, "test.jsonl"), { model: "down", limit: 2, chat: async () => Promise.reject(new OllamaError("Ollama is not running at 127.0.0.1:11434")) }), /not running/);
});

test("checker: a status code elsewhere in the slice is never a check's limit", () => {
  const user = [
    "Route: POST /api/chat",
    "Paid calls:",
    "- app/api/chat/route.ts:9 streamText (streaming)",
    "",
    "<slice>",
    "=== app/api/chat/route.ts ===",
    "4| export async function POST(req: Request) {",
    "5|   const ip = req.headers.get(\"x-forwarded-for\") ?? \"\";",
    "6|   if (!enforceRateLimit(ip)) {",
    "7|     return Response.json({ error: \"Too many requests\" }, { status: 429 });",
    "8|   }",
    "9|   const result = streamText({ model, messages, maxOutputTokens: 300 });",
    "10| }",
    "</slice>",
  ].join("\n");
  const claim = (value: number) => JSON.stringify({ claims: [{ kind: "rate_limit", file: "app/api/chat/route.ts", line: 6, quote: "if (!enforceRateLimit(ip)) {", value }] });
  const res = checkAnswer(claim(429), parseSliceView(user));
  assert.equal(res.surviving.length, 0);
  assert.equal(res.dropped[0].reason, "value_not_in_slice");
  // a real number written elsewhere in the slice still counts
  assert.equal(checkAnswer(claim(300), parseSliceView(user)).surviving.length, 1);
});

const sliceOf = (sinkLine: number, lines: string[]) =>
  ["Route: POST /api/x", "Paid calls:", `- app/api/x/route.ts:${sinkLine} generateText (non-streaming)`, "", "<slice>", "=== app/api/x/route.ts ===", ...lines.map((l, i) => `${i + 1}| ${l}`), "</slice>"].join("\n");
const one = (kind: string, line: number, quote: string, value: number | null) => JSON.stringify({ claims: [{ kind, file: "app/api/x/route.ts", line, quote, value }] });

test("checker: an input check must act on the request, not the model's answer or stored data", () => {
  const user = sliceOf(8, [
    "function sanitize(raw: any) {",
    "  const arr = Array.isArray(raw?.questions) ? raw.questions : [];",
    "  return arr.slice(0, 8);",
    "}",
    "export async function POST(req: Request) {",
    "  const { prompt } = await req.json();",
    "  const text = prompt.slice(0, 4000);",
    "  const result = await generateText({ model, prompt: text, maxOutputTokens: 500 });",
    "  const { data: item } = await supabase.from('notes').select('*').single();",
    "  const body = item.content.substring(0, 15000);",
    "  return Response.json(sanitize(JSON.parse(result.text)));",
    "}",
  ]);
  const v = parseSliceView(user);
  // the request's own prompt: kept
  assert.equal(checkAnswer(one("input_check", 7, "prompt.slice(0, 4000)", 4000), v).surviving.length, 1);
  // a slice of the model's answer, reached through a helper's parameter: dropped
  const ai = checkAnswer(one("input_check", 3, "arr.slice(0, 8)", 8), v);
  assert.equal(ai.surviving.length, 0);
  assert.equal(ai.dropped[0].reason, "not_request_input");
  // stored content from the database: dropped
  const stored = checkAnswer(one("input_check", 10, "item.content.substring(0, 15000)", 15000), v);
  assert.equal(stored.dropped[0]?.reason, "not_request_input");
});

test("checker: a limit found elsewhere in the slice must be a named value, not any number", () => {
  const user = sliceOf(9, [
    "const DAILY = Number(process.env.AI_DAILY ?? 2000);",
    "export async function POST(req: Request) {",
    "  const gate = await canRun(req);",
    "  if (!gate.allowed) {",
    "    return NextResponse.json({ error: \"Daily limit reached\" },",
    "      429,",
    "    );",
    "  }",
    "  const out = await generateText({ model, prompt: (await req.text()).slice(0, 28) });",
    "}",
  ]);
  const v = parseSliceView(user);
  const claim = (value: number) => one("rate_limit", 4, "if (!gate.allowed) {", value);
  assert.equal(checkAnswer(claim(28), v).dropped[0]?.reason, "value_unbound"); // .slice(0, 28)
  assert.equal(checkAnswer(claim(429), v).dropped[0]?.reason, "value_unbound"); // a bare status argument
  assert.equal(checkAnswer(claim(2000), v).surviving.length, 1); // bound to DAILY
});

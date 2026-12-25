import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { genProject, STYLES } from "./gen.ts";
import { sliceProject, SPEC } from "./slice.ts";
import { quoteOf } from "./build-dataset.ts";

test("generated routes parse, are sliced, and every label sits on a slice line with its number visible", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slm-"));
  try {
    const p = genProject(99, STYLES.bolt, 40, 0.3);
    for (const [f, t] of Object.entries(p.files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), t);
    }
    const { slices, scan } = sliceProject(dir);
    assert.deepEqual(scan.skipped, []);
    for (const g of p.routes) {
      const s = slices.find((x) => x.route === g.routePath);
      assert.ok(s, `${g.routePath} was not sliced`);
      assert.ok(s.text.length <= SPEC.render.max_slice_chars + 10);
      for (const l of g.labels) {
        const line = s.text.split("\n").find((t) => t.startsWith(`${l.line}| `) && s.files.some((f) => f.file === l.file));
        assert.ok(line, `${g.routePath}: ${l.kind} at ${l.file}:${l.line} is not in the slice`);
        assert.ok(quoteOf(p.files[l.file].split("\n")[l.line - 1]).length >= 3);
        assert.equal(SPEC.numeric_kinds.includes(l.kind), l.value !== null, `${l.kind} value rule`);
        if (l.value !== null) assert.match(s.text.replace(/_/g, ""), new RegExp(`\\b${l.value}\\b`), `${l.kind} number not visible`);
      }
      assert.ok(!Object.values(p.files).some((t) => t.includes("«")), "markers stripped");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a long handler keeps its head and the whole paid call", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slm-long-"));
  try {
    const filler = Array.from({ length: 260 }, (_, i) => `  const step${i} = await prepare(${i}, "${"x".repeat(20)}");`).join("\n");
    fs.mkdirSync(path.join(dir, "app/api/long"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "app/api/long/route.ts"),
      `import OpenAI from "openai";\nconst openai = new OpenAI();\nasync function prepare(n: number, s: string) { return s + n; }\n\nexport async function POST(req: Request) {\n  const { prompt } = await req.json();\n${filler}\n  const res = await openai.chat.completions.create({\n    model: "gpt-4o-mini",\n    messages: [{ role: "user", content: prompt }],\n    max_tokens: 700,\n  }, { signal: req.signal });\n  return Response.json(res);\n}\n`,
    );
    const { slices } = sliceProject(dir);
    const s = slices[0];
    assert.ok(s.trimmed);
    assert.ok(s.text.length <= SPEC.render.max_slice_chars);
    assert.match(s.text, /\| export async function POST/);
    assert.match(s.text, /\|     max_tokens: 700,/);
    assert.match(s.text, /\| {3}\}, \{ signal: req\.signal \}\);/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

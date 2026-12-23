import { test } from "node:test";
import assert from "node:assert/strict";
import { startMockProxy } from "./mock-proxy.ts";

const chat = (base: string, body: object) =>
  fetch(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("counts prompt tokens and honours max_tokens (JSON)", async () => {
  const p = await startMockProxy();
  try {
    const r = await chat(p.openAiBaseUrl, { model: "gpt-4o-mini", messages: [{ role: "user", content: "hello world" }], max_tokens: 50 });
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.usage.completion_tokens, 50);
    const m = p.metrics();
    assert.equal(m.requests, 1);
    assert.ok(m.promptTokens > 0);
    assert.equal(m.uncappedRequests, 0);
    assert.equal(m.maxOutputRequested, 50);
  } finally {
    await p.close();
  }
});

test("uncapped request is counted and generates the stand-in maximum", async () => {
  const p = await startMockProxy();
  try {
    await (await chat(p.openAiBaseUrl, { model: "m", messages: [{ role: "user", content: "x" }] })).json();
    const m = p.metrics();
    assert.equal(m.uncappedRequests, 1);
    assert.equal(m.completionTokens, 400);
  } finally {
    await p.close();
  }
});

test("force429 mode answers 429 and counts it", async () => {
  const p = await startMockProxy();
  try {
    p.setMode({ force429: true });
    const r = await chat(p.openAiBaseUrl, { model: "m", messages: [] });
    assert.equal(r.status, 429);
    assert.equal(p.metrics().rateLimited, 1);
  } finally {
    await p.close();
  }
});

test("stream stops counting when the caller hangs up", async () => {
  const p = await startMockProxy();
  try {
    p.setMode({ chunkIntervalMs: 10 });
    const ac = new AbortController();
    const r = await fetch(`${p.openAiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "go" }] }),
      signal: ac.signal,
    });
    const reader = r.body!.getReader();
    await reader.read();
    await reader.read();
    ac.abort();
    await new Promise((res) => setTimeout(res, 150));
    const at = p.metrics().chunks;
    await new Promise((res) => setTimeout(res, 300));
    const m = p.metrics();
    assert.equal(m.chunks, at, "no chunks after the caller closed");
    assert.equal(m.closedEarly, 1);
  } finally {
    await p.close();
  }
});

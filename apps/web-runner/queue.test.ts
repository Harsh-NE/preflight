import { test } from "node:test";
import assert from "node:assert/strict";
import { Queue, type Job } from "./queue.ts";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test("one job at a time, in order, with live positions; a visitor who leaves is dropped", async () => {
  const q = new Queue(1000);
  const order: number[] = [];
  const seen: Record<string, number[]> = { a: [], b: [], c: [] };
  const job = (name: string, n: number) => q.add(async () => { order.push(n); await tick(20); }, (e, d) => { if (e === "queue") seen[name].push((d as { position: number }).position); }, () => {});
  job("a", 1);
  const b = job("b", 2);
  job("c", 3);
  assert.equal(q.busy, true);
  assert.deepEqual(seen.c, [2, 3, 2].slice(0, seen.c.length));
  q.cancel(b);
  await tick(80);
  assert.deepEqual(order, [1, 3], "the cancelled job never ran");
  assert.ok(seen.c.includes(1), "c moved up when b left");
  assert.equal(q.busy, false);
});

test("a job that hangs is stopped at the timeout and the queue moves on", async () => {
  const q = new Queue(30);
  const errors: string[] = [];
  let ran = false;
  q.add(() => new Promise(() => {}), (e, d) => e === "error" && errors.push((d as { message: string }).message), () => {});
  q.add(async () => { ran = true; }, () => {}, () => {});
  await tick(100);
  assert.match(errors[0], /too long/);
  assert.equal(ran, true);
});

test("a visitor who leaves mid-run gets nothing more, but the run finishes", async () => {
  const q = new Queue(1000);
  const got: string[] = [];
  let finished = false;
  const j: Job = q.add(async (job) => { job.emit("log", 1); await tick(20); job.emit("log", 2); finished = true; }, (e) => got.push(e), () => {});
  await tick(5);
  q.cancel(j);
  await tick(40);
  assert.equal(finished, true);
  assert.ok(!got.includes("log") || got.filter((e) => e === "log").length === 1);
});

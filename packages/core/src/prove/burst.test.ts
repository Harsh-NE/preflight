import { test } from "node:test";
import assert from "node:assert/strict";
import { burstVerdict } from "./probes.ts";

test("a burst inside one window: over the limit fails, at or under passes", () => {
  assert.equal(burstVerdict(20, 20, 5_000), "pass");
  assert.equal(burstVerdict(30, 20, 5_000), "fail");
});

test("a burst longer than the window is never a false FAIL or a false PASS", () => {
  // 30 accepted over 90 s: a correct 20/min limiter can accept up to 40, an unlimited route looks the same
  assert.equal(burstVerdict(30, 20, 90_000), "slow");
  // more than two windows' worth over 90 s: the limiter really let too much through
  assert.equal(burstVerdict(45, 20, 90_000), "fail");
});

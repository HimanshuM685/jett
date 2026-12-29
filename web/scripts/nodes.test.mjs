import assert from "node:assert/strict";
import { test } from "node:test";
import { duration, region, uptime } from "../lib/nodes.ts";

test("region names a country, and says Unknown for anything else", () => {
  assert.equal(region("IN"), "India");
  for (const c of [null, "", "xx", "ZZZ", "QQ"]) assert.equal(region(c), "Unknown", String(c));
});

test("duration shows the two biggest units", () => {
  assert.deepEqual([0, 59, 60, 3599, 3600, 86399, 93784].map(duration), ["under 1m", "under 1m", "1m", "59m", "1h 0m", "23h 59m", "1d 2h"]);
});

test("uptime is 100% only for a node that was never away", () => {
  assert.equal(uptime(100, 100), "100%");
  assert.equal(uptime(0, 0), "100%"); // connected this very second
  assert.equal(uptime(99_999, 100_000), "99.9%");
  assert.equal(uptime(0, 100), "0.0%");
});

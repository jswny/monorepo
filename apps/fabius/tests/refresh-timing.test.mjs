import assert from "node:assert/strict";
import test from "node:test";
import { nextRefreshAt, refreshInterval } from "../src/stores/refresh-timing.ts";

const checked = "2026-09-26T12:00:00.000Z";
const failed = "2026-09-26T12:03:00.000Z";
const time = (value) => Date.parse(value);

void test("a recovered alarm keeps the original refresh deadline", () => {
  assert.equal(
    nextRefreshAt(checked, null, 5 * 60_000, 2 * 60_000, time("2026-09-26T12:02:00.000Z")),
    time("2026-09-26T12:05:00.000Z"),
  );
  assert.equal(
    nextRefreshAt(checked, null, 5 * 60_000, 2 * 60_000, time("2026-09-26T12:06:00.000Z")),
    time("2026-09-26T12:06:01.000Z"),
  );
});

void test("a failed refresh keeps its retry deadline when a request arrives", () => {
  assert.equal(
    nextRefreshAt(checked, failed, 5 * 60_000, 2 * 60_000, time("2026-09-26T12:04:00.000Z")),
    time("2026-09-26T12:05:00.000Z"),
  );
  assert.equal(refreshInterval("3000", 300_000), 3000);
  assert.equal(refreshInterval("invalid", 300_000), 300_000);
});

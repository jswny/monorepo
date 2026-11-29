import assert from "node:assert/strict";
import test from "node:test";
import { contentVersion, nextChangeMetadata } from "../src/stores/source-version.ts";

void test("content version ignores object key order but changes with source content", async () => {
  const first = await contentVersion({ games: [{ team: "BUF", win: 0.6 }], season: 2026 });
  const same = await contentVersion({ season: 2026, games: [{ win: 0.6, team: "BUF" }] });
  const changed = await contentVersion({ season: 2026, games: [{ team: "BUF", win: 0.61 }] });
  assert.equal(first, same);
  assert.notEqual(first, changed);
});

void test("change time advances only when content changes", () => {
  const first = nextChangeMetadata(null, null, null, "a", "2026-09-26T12:00:00Z");
  const unchanged = nextChangeMetadata(
    first,
    "a",
    "2026-09-26T12:00:00Z",
    "a",
    "2026-09-26T13:00:00Z",
  );
  const changed = nextChangeMetadata(
    unchanged,
    "a",
    "2026-09-26T13:00:00Z",
    "b",
    "2026-09-26T14:00:00Z",
  );
  assert.equal(first.last_change_observed_at, null);
  assert.equal(unchanged.last_change_observed_at, null);
  assert.equal(changed.tracking_started_at, first.tracking_started_at);
  assert.equal(changed.last_change_observed_at, "2026-09-26T14:00:00Z");
});

import assert from "node:assert/strict";
import test from "node:test";
import { build2025DecisionState, build2025ModelSnapshot } from "../backtests/2025-pool-ev.mjs";
import {
  calculationHistoryKey,
  saveCalculationHistory,
} from "../src/stores/calculation-history.ts";

function historyInput() {
  const state = build2025DecisionState(7);
  const entry = state.entrants[0];
  return {
    season: 2025,
    cache_key: "same-source-versions",
    queued_at: "2025-10-23T12:00:00.000Z",
    computed_at: "2025-10-23T12:01:00.000Z",
    worker_version_id: "test-worker-version",
    calculation_kind: "interactive",
    source_versions: { games: "g", forecast: "f", pool: "p", historical_odds: "o", model: "m" },
    snapshot: build2025ModelSnapshot(state, state.snapshot, entry.entry_id, [], 40),
    result: { week: 7, recommended_team: "KC" },
  };
}

void test("completed decisions are archived once and retries reuse the first result", async () => {
  const input = historyInput();
  const objects = new Map();
  const bucket = {
    async put(key, body, options) {
      assert.equal(options.httpMetadata.contentType, "application/json");
      assert.equal(options.onlyIf.get("If-None-Match"), "*");
      if (objects.has(key)) {
        return null;
      }
      objects.set(key, body);
      return { key };
    },
    async get(key) {
      const body = objects.get(key);
      return body
        ? {
            async json() {
              return JSON.parse(body);
            },
          }
        : null;
    },
  };
  const first = await saveCalculationHistory(bucket, input);
  assert.match(
    first.archive_key,
    /^calculations\/v1\/2025\/week-7\/2025-10-23\/[a-f0-9]{64}\.json$/,
  );
  assert.equal(first.archive_key.includes(input.snapshot.selectedEntryId), false);
  assert.equal(first.archive_key, await calculationHistoryKey(input));
  assert.deepEqual(JSON.parse(objects.get(first.archive_key)), first);

  const retry = await saveCalculationHistory(bucket, {
    ...input,
    computed_at: "2025-10-23T12:05:00.000Z",
    result: { week: 7, recommended_team: "BUF" },
  });
  assert.deepEqual(retry, first);
  assert.equal(objects.size, 1);
});

void test("archive write failures remain visible to the calculation retry path", async () => {
  const bucket = {
    async put() {
      throw new Error("R2 unavailable");
    },
    async get() {
      throw new Error("get should not run");
    },
  };
  await assert.rejects(saveCalculationHistory(bucket, historyInput()), /R2 unavailable/);
});

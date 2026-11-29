import assert from "node:assert/strict";
import test from "node:test";
import {
  analysisCacheKey,
  analysisExpiresAt,
  gameAnalysisVersion,
  linkedAnalysisCacheKey,
} from "../src/stores/analysis-cache.ts";

const versions = { games: "g1", forecast: "f1", pool: "p1", historical_odds: "o1", model: "m1" };

void test("analysis key is stable for the same used teams and changes with every input version", () => {
  const original = analysisCacheKey("entry", ["BUF", "KC"], versions);
  assert.equal(original, analysisCacheKey("entry", ["KC", "BUF"], versions));
  assert.notEqual(original, analysisCacheKey("other", ["BUF", "KC"], versions));
  assert.notEqual(original, analysisCacheKey("entry", ["BUF"], versions));
  for (const part of Object.keys(versions)) {
    assert.notEqual(
      original,
      analysisCacheKey("entry", ["BUF", "KC"], { ...versions, [part]: "changed" }),
    );
  }
});

void test("linked analysis key includes both entries and both used-team sets", () => {
  const entries = [
    { entry_id: "a", used_teams: ["BUF", "KC"] },
    { entry_id: "b", used_teams: ["MIN"] },
  ];
  const key = linkedAnalysisCacheKey(entries, versions);
  assert.equal(
    key,
    linkedAnalysisCacheKey([{ ...entries[0], used_teams: ["KC", "BUF"] }, entries[1]], versions),
  );
  assert.notEqual(
    key,
    linkedAnalysisCacheKey([entries[0], { ...entries[1], used_teams: ["DET"] }], versions),
  );
  assert.notEqual(key, linkedAnalysisCacheKey([...entries].reverse(), versions));
  assert.notEqual(key, linkedAnalysisCacheKey(entries, { ...versions, pool: "p2" }));
});

void test("analysis expires at the next confirmed kickoff, capped at one day", () => {
  const now = Date.parse("2026-09-26T12:00:00Z");
  const game = (offset, kickoff_confirmed = true) => ({
    kickoff_at: new Date(now + offset).toISOString(),
    kickoff_confirmed,
  });
  assert.equal(
    analysisExpiresAt([game(-1000), game(3_600_000), game(1_800_000, false)], now),
    now + 3_600_000,
  );
  assert.equal(analysisExpiresAt([game(48 * 3_600_000)], now), now + 24 * 3_600_000);
  assert.equal(analysisExpiresAt([], now), now + 24 * 3_600_000);
});

void test("live scores do not invalidate decisions, while game outcomes do", async () => {
  const game = {
    game_id: "2026_07_NYG_HOU",
    status: "in_progress",
    outcome: null,
    home_score: 7,
    away_score: 10,
  };
  const snapshot = { season: 2026, games: [game] };
  const version = await gameAnalysisVersion(snapshot);
  assert.equal(
    await gameAnalysisVersion({
      ...snapshot,
      games: [{ ...game, home_score: 21, away_score: 27 }],
    }),
    version,
  );
  assert.notEqual(
    await gameAnalysisVersion({
      ...snapshot,
      games: [{ ...game, status: "final", outcome: "away" }],
    }),
    version,
  );
});

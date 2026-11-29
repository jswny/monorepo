import assert from "node:assert/strict";
import test from "node:test";
import {
  applyKnownCurrentPicks,
  InvalidKnownPick,
  parseKnownCurrentPicks,
} from "../src/data/known-picks.ts";

const snapshot = {
  retrieved_at: "2026-10-31T12:00:00Z",
  weeks: [
    {
      week: 1,
      entries: [
        { entry_id: "mine", pick: "BUF", result: "won", buyback: "none" },
        { entry_id: "rival", pick: "NYJ", result: "won", buyback: "none" },
        { entry_id: "recorded", pick: "CHI", result: "won", buyback: "none" },
      ],
    },
    {
      week: 2,
      entries: [
        { entry_id: "mine", pick: null, result: "pending", buyback: "none" },
        { entry_id: "rival", pick: null, result: "pending", buyback: "none" },
        { entry_id: "recorded", pick: "GB", result: "pending", buyback: "none" },
      ],
    },
  ],
};
const games = [
  { week: 2, home_team: "CHI", away_team: "GB" },
  { week: 2, home_team: "BUF", away_team: "NYJ" },
];

void test("known picks fill a blank rival cell without changing the sheet snapshot", () => {
  const picks = parseKnownCurrentPicks('[{"entry_id":"Rival","team":"CHI"}]');
  const { pool, applied } = applyKnownCurrentPicks(snapshot, games, 2, picks, ["mine"]);
  assert.deepEqual(applied, [{ entry_id: "rival", team: "CHI" }]);
  assert.equal(pool.weeks[1].entries[1].pick, "CHI");
  assert.equal(pool.weeks[1].entries[1].pick_source, "user");
  assert.equal(snapshot.weeks[1].entries[1].pick, null);
});

void test("the recorded sheet pick wins when a known pick is superseded", () => {
  const { pool, applied } = applyKnownCurrentPicks(
    snapshot,
    games,
    2,
    [{ entry_id: "recorded", team: "CHI" }],
    ["mine"],
  );
  assert.equal(pool, snapshot);
  assert.deepEqual(applied, []);
  assert.equal(pool.weeks[1].entries[2].pick, "GB");
});

void test("known picks reject duplicate entries, reused teams, and controlled entries", () => {
  assert.throws(
    () =>
      parseKnownCurrentPicks(
        '[{"entry_id":"Rival","team":"CHI"},{"entry_id":"rival","team":"GB"}]',
      ),
    InvalidKnownPick,
  );
  assert.throws(
    () =>
      applyKnownCurrentPicks(snapshot, games, 2, [{ entry_id: "rival", team: "NYJ" }], ["mine"]),
    /already used/,
  );
  assert.throws(
    () => applyKnownCurrentPicks(snapshot, games, 2, [{ entry_id: "mine", team: "CHI" }], ["mine"]),
    /selected entry/,
  );
  assert.throws(
    () =>
      applyKnownCurrentPicks(snapshot, games, 1, [{ entry_id: "rival", team: "CHI" }], ["mine"]),
    /different sheet week/,
  );
});

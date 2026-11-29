import assert from "node:assert/strict";
import test from "node:test";
import { nextHistoricalOddsBatch } from "../src/stores/historical-odds-selection.ts";

const games = [1, 2, 3, 4, 5].map((week) => ({
  game_id: `game-${week}`,
  kickoff_at: `2026-09-${String(week).padStart(2, "0")}T00:00:00.000Z`,
}));

void test("historical odds batches rotate past missing games that never return quotes", () => {
  const first = nextHistoricalOddsBatch(games, null, 2);
  const second = nextHistoricalOddsBatch(games, first.cursor, 2);
  const third = nextHistoricalOddsBatch(games, second.cursor, 2);
  assert.deepEqual(
    first.games.map((game) => game.game_id),
    ["game-1", "game-2"],
  );
  assert.deepEqual(
    second.games.map((game) => game.game_id),
    ["game-3", "game-4"],
  );
  assert.deepEqual(
    third.games.map((game) => game.game_id),
    ["game-5", "game-1"],
  );
});

void test("historical odds cursor works after successful games disappear from the missing list", () => {
  const after = `${games[1].kickoff_at}:${games[1].game_id}`;
  const batch = nextHistoricalOddsBatch([games[0], games[2], games[3]], after, 2);
  assert.deepEqual(
    batch.games.map((game) => game.game_id),
    ["game-3", "game-4"],
  );
});

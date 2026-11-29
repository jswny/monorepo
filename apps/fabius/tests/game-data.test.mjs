import assert from "node:assert/strict";
import test from "node:test";
import { finalOutcomes, mergeEspnGames, parseEspnWeek } from "../src/data/game-data.ts";

function event({
  id = "401872948",
  home = "GB",
  away = "ATL",
  homeScore = "14",
  awayScore = "35",
  completed = true,
  state = "post",
  name = "STATUS_FINAL",
  timeValid = true,
  date = "2026-09-25T00:15Z",
} = {}) {
  return {
    id,
    season: { year: 2026 },
    week: { number: 3 },
    date,
    status: { type: { completed, state, name } },
    competitions: [
      {
        timeValid,
        neutralSite: false,
        competitors: [
          { homeAway: "home", team: { abbreviation: home }, score: homeScore },
          { homeAway: "away", team: { abbreviation: away }, score: awayScore },
        ],
      },
    ],
  };
}

function scoreboard(events) {
  return { season: { year: 2026 }, week: { number: 3 }, events };
}

void test("ESPN finals determine outcomes, while scheduled games retain their kickoff state", () => {
  const games = parseEspnWeek(
    scoreboard([
      event(),
      event({
        id: "next",
        home: "WSH",
        away: "LAR",
        completed: false,
        state: "pre",
        name: "STATUS_SCHEDULED",
        timeValid: false,
        date: "2026-09-28T05:00Z",
      }),
    ]),
    2026,
    3,
  );
  assert.deepEqual(finalOutcomes(games), { "2026_03_ATL_GB": "away" });
  assert.equal(games[1].game_id, "2026_03_LAR_WAS");
  assert.equal(games[1].kickoff_confirmed, false);
  assert.equal(games[1].outcome, null);
  assert.deepEqual([games[0].home_score, games[0].away_score], [14, 35]);
  assert.deepEqual([games[1].home_score, games[1].away_score], [null, null]);
});

void test("ESPN results require explicit final status and valid scores", () => {
  const tied = parseEspnWeek(scoreboard([event({ homeScore: "21", awayScore: "21" })]), 2026, 3);
  assert.deepEqual(finalOutcomes(tied), { "2026_03_ATL_GB": "tie" });
  assert.deepEqual(
    finalOutcomes(
      parseEspnWeek(
        scoreboard([event({ completed: false, state: "in", name: "STATUS_IN_PROGRESS" })]),
        2026,
        3,
      ),
    ),
    {},
  );
  const live = parseEspnWeek(
    scoreboard([
      event({
        completed: false,
        state: "in",
        name: "STATUS_IN_PROGRESS",
        homeScore: "0",
        awayScore: "7",
      }),
    ]),
    2026,
    3,
  )[0];
  assert.deepEqual([live.home_score, live.away_score], [0, 7]);
  assert.throws(
    () => parseEspnWeek(scoreboard([event({ homeScore: "-1" })]), 2026, 3),
    /score is invalid/,
  );
  assert.throws(
    () =>
      parseEspnWeek(scoreboard([event({ completed: true, name: "STATUS_POSTPONED" })]), 2026, 3),
    /unsupported status/,
  );
  assert.throws(
    () => parseEspnWeek(scoreboard([event({ home: "ATL", away: "ATL" })]), 2026, 3),
    /same team/,
  );
  assert.throws(() => parseEspnWeek(scoreboard([event()]), 2026, 4), /does not match/);
});

void test("schedule refresh updates kickoff times but cannot lose a final result", () => {
  const previous = parseEspnWeek(scoreboard([event()]), 2026, 3);
  const changedTime = parseEspnWeek(scoreboard([event({ date: "2026-09-25T01:00Z" })]), 2026, 3);
  assert.equal(mergeEspnGames(previous, changedTime)[0].kickoff_at, "2026-09-25T01:00:00.000Z");
  const regressed = parseEspnWeek(
    scoreboard([event({ completed: false, state: "pre", name: "STATUS_SCHEDULED" })]),
    2026,
    3,
  );
  assert.throws(() => mergeEspnGames(previous, regressed), /final score changed/);
  const changedTeams = parseEspnWeek(scoreboard([event({ home: "CHI" })]), 2026, 3);
  assert.throws(() => mergeEspnGames(previous, changedTeams), /changed game identities/);
});

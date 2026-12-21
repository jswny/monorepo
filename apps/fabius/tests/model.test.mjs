import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { estimateRemainingTeamValue } from "../src/model/future-survival.ts";
import {
  bestRemainingPicks,
  planSurvivorPicks,
  rankCurrentWeekPicks,
} from "../src/model/survivor.ts";
import {
  joinElwayProjections,
  parseElwayProjections,
  preserveStartedProjections,
} from "../src/data/elway-projections.ts";
import { fromElwayCode, fromEspnCode, parseTeamCode } from "../src/data/team-codes.ts";

const option = (game_id, week, home_team, away_team, home_win, away_win) => ({
  game_id,
  week,
  home_team,
  away_team,
  home_win,
  away_win,
  kickoff_at: "2026-09-27T17:00:00Z",
});

const game = {
  game_id: "one",
  week: 1,
  kickoff_at: "2026-09-27T17:00:00Z",
  kickoff_confirmed: true,
  status: "scheduled",
  home_team: "ARI",
  away_team: "ATL",
  neutral_site: false,
};

test("survivor planner uses only game probabilities and plans across weeks", () => {
  const games = [
    option("w1-ab", 1, "ARI", "ATL", 0.9, 0.1),
    option("w1-cd", 1, "BUF", "CAR", 0.8, 0.2),
    option("w2-ac", 2, "ARI", "BUF", 0.99, 0.01),
    option("w2-bd", 2, "ATL", "CAR", 0.5, 0.5),
  ];
  const plan = planSurvivorPicks(games);
  assert.deepEqual(
    plan.picks.map((pick) => pick.team),
    ["BUF", "ARI"],
  );
  assert.equal(plan.survival_probability, 0.8 * 0.99);

  const withPriorPick = planSurvivorPicks(games, ["BUF"]);
  assert.ok(withPriorPick.picks.every((pick) => pick.team !== "BUF"));
});

test("a remaining team's value depends on the entry's alternatives across weeks", () => {
  const games = [
    option("w17-buf", 17, "BUF", "NYJ", 0.81, 0.19),
    option("w17-det", 17, "DET", "CHI", 0.79, 0.21),
    option("w17-kc", 17, "KC", "LV", 0.72, 0.28),
    option("w18-buf", 18, "BUF", "MIA", 0.8, 0.2),
    option("w18-det", 18, "DET", "MIN", 0.58, 0.42),
    option("w18-kc", 18, "KC", "DEN", 0.62, 0.38),
  ];
  const withDetroit = estimateRemainingTeamValue(games, []);
  const withoutDetroit = estimateRemainingTeamValue(games, ["DET"]);
  assert.equal(withDetroit.survival_probability, 0.79 * 0.8);
  assert.equal(withDetroit.team_value.KC ?? 0, 0);
  assert.equal(withoutDetroit.survival_probability, 0.72 * 0.8);
  assert.equal(withoutDetroit.team_value.KC, 0.72 * 0.8 - 0.81 * 0.42);
});

test("each team gets its best remaining matchup, including games away", () => {
  const best = bestRemainingPicks([
    option("w18-buf", 18, "BUF", "MIA", 0.82, 0.18),
    option("w17-buf", 17, "BUF", "NYJ", 0.8, 0.2),
    option("w16-buf", 16, "NE", "BUF", 0.18, 0.82),
    option("w18-det", 18, "DET", "MIN", 0.58, 0.42),
    option("w17-det", 17, "DET", "CHI", 0.79, 0.21),
  ]);
  assert.equal(best.BUF.week, 16);
  assert.equal(best.BUF.opponent, "NE");
  assert.equal(best.BUF.win_probability, 0.82);
  assert.equal(best.DET.week, 17);
  assert.equal(best.DET.win_probability, 0.79);
  assert.equal(best.KC, undefined);
});

test("current-week picks rank by the best full-season route", () => {
  const games = [
    { ...game, game_id: "w1-ab", home_win: 0.9, away_win: 0.1 },
    { ...game, game_id: "w1-cd", home_team: "BUF", away_team: "CAR", home_win: 0.8, away_win: 0.2 },
    {
      ...game,
      game_id: "w2-ac",
      week: 2,
      home_team: "ARI",
      away_team: "BUF",
      home_win: 0.99,
      away_win: 0.01,
    },
    {
      ...game,
      game_id: "w2-bd",
      week: 2,
      home_team: "ATL",
      away_team: "CAR",
      home_win: 0.5,
      away_win: 0.5,
    },
  ];
  const ranked = rankCurrentWeekPicks(games);
  assert.equal(ranked[0].pick.team, "BUF");
  assert.ok(Math.abs(ranked[0].survival_probability - 0.8 * 0.99) < 1e-12);
  const arizona = ranked.find((option) => option.pick.team === "ARI");
  assert.ok(Math.abs(arizona.survival_probability - 0.9 * 0.5) < 1e-12);
  assert.equal(arizona.plan.picks[0].team, "ARI");
  assert.equal(
    rankCurrentWeekPicks(games, ["BUF"]).some((option) => option.pick.team === "BUF"),
    false,
  );

  const blocked = rankCurrentWeekPicks(
    [
      { ...game, home_win: 0.9, away_win: 0.1 },
      { ...game, week: 2, home_team: "ARI", away_team: "BUF", home_win: 0.8, away_win: 0.2 },
    ],
    ["BUF"],
  );
  assert.equal(blocked.find((option) => option.pick.team === "ARI").plan, null);
  assert.equal(blocked.find((option) => option.pick.team === "ATL").plan?.picks[1].team, "ARI");
});

test("source team codes convert to the shared internal format", () => {
  assert.equal(fromEspnCode("WSH"), "WAS");
  assert.equal(fromElwayCode("JAC"), "JAX");
  assert.equal(parseTeamCode("LAR"), "LAR");
  assert.throws(() => parseTeamCode("LA"));
  assert.throws(() => fromElwayCode("UNK"));
});

test("ELWAY projections join the schedule using converted team codes", () => {
  const csv = "week,home_sb_fran_id,away_sb_fran_id,win_home,win_away\n3,LA,JAC,72.5,27.2\n";
  const projections = parseElwayProjections(csv);
  const schedule = [
    {
      ...game,
      week: 3,
      home_team: "LAR",
      away_team: "JAX",
      kickoff_confirmed: true,
      status: "scheduled",
    },
  ];
  const [joined] = joinElwayProjections(projections, schedule, Date.parse("2026-09-01T00:00:00Z"));
  assert.equal(joined.home_team, "LAR");
  assert.equal(joined.away_team, "JAX");
  assert.equal(joined.home_win, 0.725);
  assert.ok(Math.abs(joined.tie - 0.003) < 1e-10);
  assert.deepEqual(
    joinElwayProjections(projections, schedule, Date.parse("2026-09-28T00:00:00Z")),
    [],
  );
  assert.throws(() => joinElwayProjections([], schedule, Date.parse("2026-09-01T00:00:00Z")));
});

test("started current-week projections stay available for simulation and are frozen on refresh", () => {
  const now = Date.parse("2026-09-25T01:00:00Z");
  const games = [
    {
      ...game,
      game_id: "started",
      week: 3,
      kickoff_at: "2026-09-25T00:15:00Z",
      home_team: "GB",
      away_team: "ATL",
      status: "in_progress",
    },
    { ...game, game_id: "future", week: 3, home_team: "PIT", away_team: "CIN" },
  ];
  const previous = {
    season: 2026,
    source: "test",
    retrieved_at: "2026-09-25T00:00:00Z",
    projections: [
      { week: 3, home: "GB", away: "ATL", homeWin: 0.6, awayWin: 0.4 },
      { week: 3, home: "PIT", away: "CIN", homeWin: 0.55, awayWin: 0.45 },
    ],
  };
  const fetched = {
    ...previous,
    retrieved_at: "2026-09-25T01:00:00Z",
    projections: [
      { week: 3, home: "GB", away: "ATL", homeWin: 0.2, awayWin: 0.8 },
      { week: 3, home: "PIT", away: "CIN", homeWin: 0.7, awayWin: 0.3 },
    ],
  };
  const merged = preserveStartedProjections(previous, fetched, games);
  assert.equal(merged.projections.find((item) => item.home === "GB").homeWin, 0.6);
  assert.equal(merged.projections.find((item) => item.home === "PIT").homeWin, 0.7);
  assert.equal(
    preserveStartedProjections(null, fetched, games).projections.some((item) => item.home === "GB"),
    false,
  );
  assert.deepEqual(
    joinElwayProjections(merged.projections, games, now).map((item) => item.game_id),
    ["future"],
  );
  assert.deepEqual(
    joinElwayProjections(merged.projections, games, now, true).map((item) => item.game_id),
    ["started", "future"],
  );
  assert.equal(
    preserveStartedProjections(
      previous,
      { ...fetched, projections: fetched.projections.slice(1) },
      games,
    ).projections.find((item) => item.home === "GB").homeWin,
    0.6,
  );
});

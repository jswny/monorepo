import assert from "node:assert/strict";
import test from "node:test";
import { createFuturePickPolicy } from "../src/model/ev-pick-policy.ts";
import { planSurvivorPicks } from "../src/model/survivor.ts";

function choice(week, rivalTeams, homeWin = 0.6, rebuyProbability = () => 0.5) {
  const game = {
    game_id: `week-${week}`,
    week,
    kickoff_at: "2026-10-01T17:00:00Z",
    home_team: "BUF",
    away_team: "NYJ",
    home_win: homeWin,
    away_win: 1 - homeWin,
  };
  const rivals = rivalTeams.map((team) => ({
    routes: [new Map([[week, { game_id: game.game_id, team }]])],
  }));
  return createFuturePickPolicy(rivals, [game], 10, rebuyProbability);
}

void test("future EV pick accounts for shared outcomes with the remaining field", () => {
  const alive = [true, true];
  const policy = choice(6, ["BUF", "BUF"]);
  assert.equal(policy(6, new Set(), alive, 100)?.team, "NYJ");
  assert.equal(policy(6, new Set(), [false, false], 100)?.team, "BUF");
  assert.equal(policy(6, new Set(["NYJ"]), alive, 100)?.team, "BUF");
  assert.equal(choice(6, [])(6, new Set(), [], 100)?.team, "BUF");
});

void test("a Week 5 loss can be valued for rebuy, while a Week 6 loss ends the entry", () => {
  assert.equal(choice(5, ["BUF"])(5, new Set(), [true], 100)?.team, "BUF");
  assert.equal(choice(6, ["BUF"])(6, new Set(), [true], 100)?.team, "NYJ");
});

void test("future picks respond to the rival rebuy strategy", () => {
  const alive = [true, true];
  assert.equal(choice(5, ["BUF", "BUF"], 0.6, () => 0)(5, new Set(), alive, 100)?.team, "BUF");
  assert.equal(choice(5, ["BUF", "BUF"], 0.6, () => 1)(5, new Set(), alive, 100)?.team, "NYJ");
});

void test("cached future choices keep used teams, rivals, and rebuy-period pot distinct", () => {
  const policy = choice(5, ["BUF", "BUF"], 0.6, (_index, context) => (context.pot >= 100 ? 1 : 0));
  const alive = [true, true];
  assert.equal(policy(5, new Set(), alive, 50)?.team, "BUF");
  assert.equal(policy(5, new Set(), alive, 100)?.team, "NYJ");
  assert.equal(policy(5, new Set(["NYJ"]), alive, 100)?.team, "BUF");
  assert.equal(policy(5, new Set(), [false, false], 100)?.team, "BUF");
});

void test("after the rebuy cutoff, positive pot changes do not change the chosen pick", () => {
  const policy = choice(6, ["BUF", "BUF"]);
  assert.equal(policy(6, new Set(), [true, true], 25)?.team, "NYJ");
  assert.equal(policy(6, new Set(), [true, true], 250)?.team, "NYJ");
});

void test("future policy preserves teams across the whole season while a rival remains", () => {
  const rows = [
    [6, "ARI", "BUF", 0.33],
    [6, "KC", "NYJ", 0.8],
    [6, "GB", "SEA", 0.26],
    [6, "ATL", "DEN", 0.8],
    [7, "SEA", "NYJ", 0.26],
    [7, "ATL", "BUF", 0.17],
    [7, "KC", "DEN", 0.79],
    [7, "GB", "ARI", 0.47],
    [8, "ARI", "GB", 0.42],
    [8, "SEA", "ATL", 0.57],
    [8, "DEN", "KC", 0.25],
    [8, "NYJ", "BUF", 0.28],
    [9, "KC", "DEN", 0.67],
    [9, "ARI", "GB", 0.16],
    [9, "SEA", "NYJ", 0.38],
    [9, "ATL", "BUF", 0.55],
  ];
  const forecasts = rows.map(([week, home_team, away_team, home_win], index) => ({
    game_id: `game-${index}`,
    week,
    home_team,
    away_team,
    home_win,
    away_win: 1 - home_win,
    kickoff_at: `2026-11-${String(week + 1).padStart(2, "0")}T17:00:00Z`,
  }));
  const rivalTeams = ["MIA", "CHI", "NE", "LAC"];
  const rivalRoute = new Map();
  for (let index = 0; index < rivalTeams.length; index++) {
    const week = index + 6;
    const game_id = `rival-${week}`;
    forecasts.push({
      game_id,
      week,
      home_team: rivalTeams[index],
      away_team: ["CAR", "HOU", "JAX", "LV"][index],
      home_win: 1,
      away_win: 0,
      kickoff_at: `2026-11-${String(week + 1).padStart(2, "0")}T17:00:00Z`,
    });
    rivalRoute.set(week, { game_id, team: rivalTeams[index] });
  }
  const exact = planSurvivorPicks(forecasts, rivalTeams);
  const policy = createFuturePickPolicy([{ routes: [rivalRoute] }], forecasts, 10, () => 0, 5);
  const used = new Set(rivalTeams);
  const choices = [];
  let survival = 1;
  for (let week = 6; week <= 9; week++) {
    const pick = policy(week, used, [true], 10);
    choices.push(pick.team);
    survival *= pick.win_probability;
    used.add(pick.team);
  }
  assert.deepEqual(
    choices,
    exact.picks.map((pick) => pick.team),
  );
  assert.ok(Math.abs(survival - exact.survival_probability) < 1e-12);
});

void test("a small surviving field values winning the pot before the season ends", () => {
  const rows = [
    [6, "NYJ", "KC", 0.43],
    [6, "BUF", "DEN", 0.27],
    [7, "BUF", "NYJ", 0.68],
    [7, "KC", "DEN", 0.7],
    [8, "BUF", "NYJ", 0.59],
    [8, "DEN", "KC", 0.48],
  ];
  const forecasts = rows.map(([week, home_team, away_team, home_win], index) => ({
    game_id: `${week}-${index % 2}`,
    week,
    home_team,
    away_team,
    home_win,
    away_win: 1 - home_win,
    kickoff_at: `2026-11-${String(week + 1).padStart(2, "0")}T17:00:00Z`,
  }));
  const route = new Map([
    [6, { game_id: "6-1", team: "DEN" }],
    [7, { game_id: "7-0", team: "NYJ" }],
    [8, { game_id: "8-1", team: "KC" }],
  ]);
  const games = new Map(forecasts.map((game) => [game.game_id, game]));
  const options = (week, used) =>
    forecasts
      .flatMap((game) =>
        game.week === week
          ? [
              { game_id: game.game_id, team: game.home_team },
              { game_id: game.game_id, team: game.away_team },
            ]
          : [],
      )
      .filter((pick) => !used.has(pick.team));
  const exact = (week, used) => {
    if (week > 8) {
      return { value: 5, team: null };
    }
    let best = { value: 0, team: null };
    for (const pick of options(week, used)) {
      const gamesThisWeek = forecasts.filter((game) => game.week === week);
      let value = 0;
      for (const first of ["home", "away"]) {
        for (const second of ["home", "away"]) {
          const probability =
            (first === "home" ? gamesThisWeek[0].home_win : gamesThisWeek[0].away_win) *
            (second === "home" ? gamesThisWeek[1].home_win : gamesThisWeek[1].away_win);
          const outcomes = new Map([
            [gamesThisWeek[0].game_id, first],
            [gamesThisWeek[1].game_id, second],
          ]);
          const ownGame = games.get(pick.game_id);
          if (outcomes.get(pick.game_id) !== (pick.team === ownGame.home_team ? "home" : "away")) {
            continue;
          }
          const rival = route.get(week);
          const rivalGame = games.get(rival.game_id);
          const rivalWon =
            outcomes.get(rival.game_id) === (rival.team === rivalGame.home_team ? "home" : "away");
          value +=
            probability * (rivalWon ? exact(week + 1, new Set([...used, pick.team])).value : 10);
        }
      }
      if (value > best.value) {
        best = { value, team: pick.team };
      }
    }
    return best;
  };
  const oracle = exact(6, new Set());
  assert.equal(oracle.team, "DEN");
  assert.ok(Math.abs(oracle.value - 4.964) < 1e-9);
  const policy = createFuturePickPolicy([{ routes: [route] }], forecasts, 10, () => 0, 5);
  assert.equal(policy(6, new Set(), [true], 10)?.team, oracle.team);
});

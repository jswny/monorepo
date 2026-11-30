import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { createFuturePickPolicy } from "../src/model/ev-pick-policy.ts";

let seed = 0xc0_ff_ee;
const random = () => (seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32;
const teams = ["BUF", "NYJ", "KC", "DEN"];

function scenario(index) {
  const forecasts = [];
  const route = new Map();
  const rivalUsed = new Set();
  for (let week = 6; week <= 8; week++) {
    const shuffled = [...teams];
    for (let at = shuffled.length - 1; at > 0; at--) {
      const other = Math.floor(random() * (at + 1));
      [shuffled[at], shuffled[other]] = [shuffled[other], shuffled[at]];
    }
    for (let gameIndex = 0; gameIndex < 2; gameIndex++) {
      const home_win = 0.2 + 0.6 * random();
      const tie = 0.02 * random();
      forecasts.push({
        game_id: `${index}:${week}:${gameIndex}`,
        week,
        home_team: shuffled[gameIndex * 2],
        away_team: shuffled[gameIndex * 2 + 1],
        home_win,
        away_win: 1 - home_win - tie,
        kickoff_at: `2026-11-${String(week + 1).padStart(2, "0")}T17:00:00Z`,
      });
    }
    const eligible = forecasts
      .flatMap((game) =>
        game.week === week
          ? [
              { game_id: game.game_id, team: game.home_team },
              { game_id: game.game_id, team: game.away_team },
            ]
          : [],
      )
      .filter((pick) => !rivalUsed.has(pick.team));
    const rivalPick = eligible[Math.floor(random() * eligible.length)];
    rivalUsed.add(rivalPick.team);
    route.set(week, rivalPick);
  }
  return { forecasts, route };
}

function exactChoice(forecasts, route, terminalShare = 0.5) {
  const byWeek = new Map(
    [6, 7, 8].map((week) => [week, forecasts.filter((game) => game.week === week)]),
  );
  const cache = new Map();
  const solve = (week, used) => {
    if (week > 8) {
      return { value: terminalShare, pick: null };
    }
    const key = `${week}:${[...used].sort((a, b) => a.localeCompare(b)).join(",")}`;
    if (cache.has(key)) {
      return cache.get(key);
    }
    let best = { value: 0, pick: null };
    const games = byWeek.get(week);
    for (const game of games) {
      for (const pick of [
        { game_id: game.game_id, team: game.home_team },
        { game_id: game.game_id, team: game.away_team },
      ]) {
        if (used.has(pick.team)) {
          continue;
        }
        let value = 0;
        for (const first of ["home", "away", "tie"]) {
          for (const second of ["home", "away", "tie"]) {
            const probability = [first, second].reduce(
              (product, result, at) =>
                product *
                (result === "home"
                  ? games[at].home_win
                  : result === "away"
                    ? games[at].away_win
                    : 1 - games[at].home_win - games[at].away_win),
              1,
            );
            const outcomes = new Map([
              [games[0].game_id, first],
              [games[1].game_id, second],
            ]);
            const ownGame = games.find((item) => item.game_id === pick.game_id);
            if (
              outcomes.get(pick.game_id) !== (pick.team === ownGame.home_team ? "home" : "away")
            ) {
              continue;
            }
            const rivalPick = route.get(week);
            const rivalGame = games.find((item) => item.game_id === rivalPick.game_id);
            const rivalWon =
              outcomes.get(rivalPick.game_id) ===
              (rivalPick.team === rivalGame.home_team ? "home" : "away");
            value +=
              probability * (rivalWon ? solve(week + 1, new Set([...used, pick.team])).value : 1);
          }
        }
        if (value > best.value) {
          best = { value, pick };
        }
      }
    }
    cache.set(key, best);
    return best;
  };
  return solve(6, new Set());
}

test("single-rival three-week policy matches exhaustive game outcomes across seeded cases", () => {
  for (let index = 0; index < 40; index++) {
    const { forecasts, route } = scenario(index);
    const expected = exactChoice(forecasts, route);
    const policy = createFuturePickPolicy([{ routes: [route] }], forecasts, 10, () => 0, 5);
    assert.equal(
      policy(6, new Set(), [true], 10)?.team,
      expected.pick.team,
      `Scenario ${index}: exact EV ${expected.value}`,
    );
    const excluded = new Set([expected.pick.team]);
    assert.notEqual(
      policy(6, new Set(), [true], 10, excluded)?.team,
      expected.pick.team,
      `Scenario ${index}: excluded current-week team`,
    );
    if (index < 10) {
      const customShare = exactChoice(forecasts, route, 0.2);
      const customPolicy = createFuturePickPolicy(
        [{ routes: [route] }],
        forecasts,
        10,
        () => 0,
        5,
        { equity: () => 0.2 },
      );
      assert.equal(
        customPolicy(6, new Set(), [true], 10)?.team,
        customShare.pick.team,
        `Scenario ${index} with custom terminal value`,
      );
    }
  }
});

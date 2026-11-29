import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_POST_REBUY_BETA_PRIOR_SHIFT,
  currentWeekPopularityScale,
  fitFavoriteBias,
  learnRivalPickModel,
  pickChoiceProbability,
  popularityEffectsForField,
} from "../src/model/rival-pick-learning.ts";
import { learnedRivalPickStrategy } from "../src/model/rival-pick-strategies.ts";

const kickoff = "2026-09-20T17:00:00.000Z";
const game = (week, home, away) => ({
  game_id: `2026_${week}_${away}_${home}`,
  week,
  home_team: home,
  away_team: away,
  kickoff_at: kickoff,
  kickoff_confirmed: true,
  status: "final",
  outcome: "home",
});
const games = [
  game(1, "BUF", "NYJ"),
  game(2, "KC", "LV"),
  game(3, "BAL", "CLE"),
  game(6, "SF", "SEA"),
];
const quote = (game, team, midpoint) => ({
  game_id: game.game_id,
  week: game.week,
  team,
  kickoff_at: game.kickoff_at,
  quoted_at: game.kickoff_at,
  market_ticker: `TEST-${team}`,
  bid: midpoint - 0.01,
  ask: midpoint + 0.01,
  midpoint,
});
const odds = {
  season: 2026,
  retrieved_at: kickoff,
  quotes: [
    quote(games[0], "BUF", 0.8),
    quote(games[0], "NYJ", 0.2),
    quote(games[1], "KC", 0.75),
    quote(games[1], "LV", 0.25),
  ],
};
const forecasts = games.map((item) => ({
  game_id: item.game_id,
  week: item.week,
  kickoff_at: item.kickoff_at,
  home_team: item.home_team,
  away_team: item.away_team,
  home_win: 0.7,
  away_win: 0.3,
}));
const entry = (entry_id, pick, pick_source = "sheet") => ({
  entry_id,
  pick,
  pick_source,
  result: "pending",
  buyback: "none",
});
const pool = {
  retrieved_at: kickoff,
  weeks: [
    {
      week: 1,
      entries: Array.from({ length: 30 }, (_, i) => entry(`r${i}`, i < 25 ? "BUF" : "NYJ")),
    },
    {
      week: 2,
      entries: Array.from({ length: 30 }, (_, i) => entry(`r${i}`, i < 24 ? "KC" : "LV")),
    },
    { week: 3, entries: [entry("r0", "BAL"), entry("r1", "BAL"), entry("r2", "BAL")] },
  ],
};

void test("favorite bias is fitted from eligible picks and remains regularized", () => {
  const observations = Array.from({ length: 30 }, (_, i) => ({
    entry_id: `r${i}`,
    week: 1,
    selected: i < 25 ? "BUF" : "NYJ",
    options: [
      { team: "BUF", win_probability: 0.8 },
      { team: "NYJ", win_probability: 0.2 },
    ],
  }));
  const beta = fitFavoriteBias(observations);
  assert.ok(beta > 0);
  assert.ok(pickChoiceProbability(observations[0], beta) > 0.5);
  assert.equal(fitFavoriteBias([], 4.5), 4.5);
});

void test("small fields halve current-week popularity without changing larger fields", () => {
  const effects = new Map([
    ["BAL", 0.4],
    ["CLE", -0.2],
  ]);
  assert.equal(currentWeekPopularityScale(15), 0.5);
  assert.equal(currentWeekPopularityScale(16), 1);
  assert.deepEqual(
    [...popularityEffectsForField(effects, 15)],
    [
      ["BAL", 0.2],
      ["CLE", -0.1],
    ],
  );
  assert.equal(popularityEffectsForField(effects, 16), effects);
});

void test("starts the post-rebuy phase with a stronger-favorite prior and uses current submissions", () => {
  const learned = learnRivalPickModel(pool, odds, games, forecasts, 3, 5);
  assert.equal(learned.pre_rebuy_observations, 60);
  assert.equal(learned.post_rebuy_observations, 0);
  assert.equal(
    learned.post_rebuy_beta,
    learned.pre_rebuy_beta + DEFAULT_POST_REBUY_BETA_PRIOR_SHIFT,
  );
  assert.equal(learned.current_week_observations, 3);
  assert.ok(learned.current_week_effects.get("BAL") > learned.current_week_effects.get("CLE"));

  const unseeded = learnRivalPickModel(pool, odds, games, forecasts, 3, 5, 0);
  assert.equal(unseeded.post_rebuy_beta, unseeded.pre_rebuy_beta);

  const withoutSubmitted = learnRivalPickModel(
    { ...pool, weeks: pool.weeks.slice(0, 2) },
    odds,
    games,
    forecasts,
    3,
    5,
  );
  assert.equal(withoutSubmitted.current_week_observations, 0);
  assert.equal(withoutSubmitted.current_week_effects.size, 0);
});

void test("incomplete odds weeks and autopicks are excluded from training", () => {
  const partialOdds = { ...odds, quotes: odds.quotes.filter((item) => item.week === 1) };
  const autopickPool = structuredClone(pool);
  autopickPool.weeks[0].entries[0].pick_source = "autopick";
  const learned = learnRivalPickModel(autopickPool, partialOdds, games, forecasts, 3, 5);
  assert.equal(learned.pre_rebuy_observations, 29);
  assert.equal(learned.post_rebuy_observations, 0);
});

void test("later completed weeks fit the post-rebuy phase independently", () => {
  const postPool = structuredClone(pool);
  postPool.weeks.push({
    week: 6,
    entries: Array.from({ length: 30 }, (_, i) => entry(`r${i}`, i < 24 ? "SEA" : "SF")),
  });
  const postOdds = {
    ...odds,
    quotes: [...odds.quotes, quote(games[3], "SF", 0.8), quote(games[3], "SEA", 0.2)],
  };
  const learned = learnRivalPickModel(postPool, postOdds, games, forecasts, 7, 5);
  assert.equal(
    learned.post_rebuy_observations,
    0,
    "missing Week 3-5 histories are not treated as choices",
  );
  for (let week = 3; week <= 5; week++) {
    postPool.weeks.push({
      week,
      entries: Array.from({ length: 30 }, (_, i) =>
        entry(`r${i}`, ["BAL", "CLE", "NYG"][week - 3]),
      ),
    });
  }
  const complete = learnRivalPickModel(postPool, postOdds, games, forecasts, 7, 5);
  assert.equal(complete.post_rebuy_observations, 30);
  assert.ok(complete.post_rebuy_beta < complete.pre_rebuy_beta);
});

void test("sampled routes lock current picks, avoid used teams, and switch phase after Week 5", () => {
  const learned = learnRivalPickModel(pool, odds, games, forecasts, 3, 5);
  const routes = learnedRivalPickStrategy(learned).routes(
    {
      entry_id: "r0",
      observed_picks: [],
      used_teams: ["BUF", "KC"],
      missing_past_weeks: [],
      current_pick: "BAL",
    },
    {
      forecasts: forecasts.filter((item) => item.week >= 3),
      games,
      outcomes: {},
      popularity: new Map(),
      current_week: 3,
    },
  );
  assert.equal(routes.length, 16);
  for (const route of routes) {
    assert.equal(route.get(3).team, "BAL");
    const teams = [...route.values()].map((pick) => pick.team);
    assert.equal(new Set(teams).size, teams.length);
    assert.ok(!teams.includes("BUF") && !teams.includes("KC"));
    assert.ok(route.has(6));
  }
});

void test("future route sampling applies the post-rebuy preference after Week 5", () => {
  const phaseGames = [game(5, "BUF", "NYJ"), game(6, "KC", "LV")];
  const phaseForecasts = phaseGames.map((item) => ({ ...item, home_win: 0.9, away_win: 0.1 }));
  const model = {
    pre_rebuy_beta: 12,
    post_rebuy_beta: 0,
    pre_rebuy_observations: 50,
    post_rebuy_observations: 50,
    current_week_observations: 0,
    current_week_effects: new Map(),
    last_rebuy_loss_week: 5,
  };
  const routes = learnedRivalPickStrategy(model).routes(
    {
      entry_id: "r",
      observed_picks: [],
      used_teams: [],
      missing_past_weeks: [],
      current_pick: null,
    },
    {
      forecasts: phaseForecasts,
      games: phaseGames,
      outcomes: {},
      popularity: new Map(),
      current_week: 5,
    },
  );
  assert.equal(routes.filter((route) => route.get(5).team === "BUF").length, 16);
  assert.ok(routes.filter((route) => route.get(6).team === "KC").length < 16);
});

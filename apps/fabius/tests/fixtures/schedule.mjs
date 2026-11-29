const games = [
  { week: 1, home_team: "BUF", away_team: "NYJ", kickoff_at: "2026-09-13T17:00:00Z" },
  { week: 1, home_team: "KC", away_team: "DEN", kickoff_at: "2026-09-13T17:00:00Z" },
  { week: 2, home_team: "CAR", away_team: "NYJ", kickoff_at: "2026-09-20T17:00:00Z" },
  { week: 2, home_team: "DEN", away_team: "KC", kickoff_at: "2026-09-20T17:00:00Z" },
  { week: 3, home_team: "GB", away_team: "ATL", kickoff_at: "2026-09-25T00:15:00Z" },
  { week: 3, home_team: "SEA", away_team: "ARI", kickoff_at: "2026-09-27T17:00:00Z" },
  { week: 3, home_team: "MIN", away_team: "CHI", kickoff_at: "2026-09-27T17:00:00Z" },
  { week: 4, home_team: "IND", away_team: "HOU", kickoff_at: "2026-10-04T17:00:00Z" },
];

export const schedule = {
  season: 2026,
  games: games.map((game, index) => ({
    ...game,
    game_id: `test-game-${index + 1}`,
    neutral_site: false,
  })),
};

export const fixtureGames = schedule.games.map((game) => ({
  ...game,
  espn_id: game.game_id,
  kickoff_confirmed: true,
  status: game.week < 3 ? "final" : "scheduled",
  outcome: game.week < 3 ? "home" : null,
}));

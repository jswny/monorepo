import assert from "node:assert/strict";
import { createExecutionContext } from "cloudflare:test";
import { test } from "vite-plus/test";
import worker from "../src/index.ts";

function game(week, home, away, homeWin, status = "scheduled", outcome = null) {
  return {
    record: {
      game_id: `${week}:${home}`,
      week,
      kickoff_at: status === "scheduled" ? "2099-12-31T18:00:00Z" : "2000-01-01T18:00:00Z",
      kickoff_confirmed: true,
      home_team: home,
      away_team: away,
      neutral_site: false,
      status,
      outcome,
    },
    projection: { week, home, away, homeWin, awayWin: 1 - homeWin },
  };
}

function store(snapshot) {
  return {
    getByName: () => ({
      async getSnapshot() {
        return { snapshot, refresh_overdue: false, last_refresh_failed_at: null };
      },
    }),
  };
}

async function teamAvailability(week, picks, fixtures) {
  const retrieved_at = "2026-12-24T17:00:00Z";
  const response = await worker.fetch(
    new Request("https://fabius.test/pool/team-availability"),
    {
      POOL_WORKBOOK_URL: "https://example.test/pool",
      POOL_STORE: store({
        retrieved_at,
        weeks: [
          {
            week,
            entries: Object.entries(picks).map(([entry_id, pick]) => ({
              entry_id,
              pick,
              result: "pending",
              buyback: "none",
            })),
          },
        ],
      }),
      GAME_STORE: store({ season: 2026, games: fixtures.map(({ record }) => record) }),
      FORECAST_STORE: store({
        season: 2026,
        projections: fixtures.map(({ projection }) => projection),
      }),
    },
    createExecutionContext(),
  );
  assert.equal(response.status, 200);
  return response.json();
}

test("availability scores this week for open and pending entries and advances confirmed winners", async () => {
  const picks = { open: null, pending: "HOU", won: "DET" };
  const lockedAndLater = [
    game(16, "HOU", "PHI", 0.9, "in_progress"),
    game(16, "DET", "CHI", 0.75, "final", "home"),
    game(17, "SF", "NYJ", 0.8),
    game(18, "HOU", "LV", 0.75),
    game(18, "DET", "CHI", 0.6),
  ];
  const { values } = await teamAvailability(16, picks, [
    game(16, "BAL", "CLE", 0.7),
    ...lockedAndLater,
  ]);
  assert.equal(values.from_week, 16);
  assert.equal(values.by_team.BAL.week, 16);
  assert.equal(values.by_team.HOU.week, 18);
  assert.equal(values.by_entry.open.survival_probability, 0.7 * 0.8 * 0.75);
  assert.equal(values.by_entry.pending.survival_probability, 0.9 * (0.8 * 0.6));
  assert.equal(values.by_entry.pending.team_value.DET, 0.9 * (0.8 * 0.6 - 0.8 * 0.4));
  assert.equal(values.by_entry.won.survival_probability, 0.8 * 0.75);

  const closed = await teamAvailability(16, picks, [
    game(16, "BAL", "CLE", 0.7, "in_progress"),
    ...lockedAndLater,
  ]);
  assert.equal(closed.values.by_entry.open, null);
  assert.deepEqual(closed.values.by_entry.pending, values.by_entry.pending);
  assert.deepEqual(closed.values.by_entry.won, values.by_entry.won);
});

test("availability includes the final regular-season week", async () => {
  const { values } = await teamAvailability(18, { open: null, pending: "HOU" }, [
    game(18, "BAL", "CLE", 0.8),
    game(18, "HOU", "LV", 0.7),
  ]);
  assert.equal(values.from_week, 18);
  assert.equal(values.through_week, 18);
  assert.equal(values.by_entry.open.survival_probability, 0.8);
  assert.equal(values.by_entry.pending.survival_probability, 0.7);
});

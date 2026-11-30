import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vite-plus/test";
import type { GameRecord } from "../src/data/game-data";
import { POOL_MODEL_VERSION, evaluatePoolDecision } from "../src/model/pool-decision";
import type { PoolDecisionSnapshot } from "../src/model/pool-decision";
import { defaultPoolModelRules } from "../src/model/pool-model-rules";
import { defaultPoolTieRules } from "../src/model/tie-break-strategies";
import { calculationHistoryKey, saveCalculationHistory } from "../src/stores/calculation-history";

function historyInput() {
  const queuedAt = "2025-09-04T12:00:00.000Z";
  const game: GameRecord = {
    game_id: "2025_01_DAL_PHI",
    week: 1,
    kickoff_at: "2025-09-05T00:20:00.000Z",
    kickoff_confirmed: true,
    home_team: "PHI",
    away_team: "DAL",
    neutral_site: false,
    status: "scheduled",
    outcome: null,
  };
  const selectedEntryId = "selected-entry";
  const snapshot: PoolDecisionSnapshot = {
    schemaVersion: 1,
    modelVersion: POOL_MODEL_VERSION,
    asOf: queuedAt,
    selectedEntryId,
    usedTeams: [],
    pool: {
      retrieved_at: queuedAt,
      weeks: [
        {
          week: 1,
          entries: [
            { entry_id: selectedEntryId, pick: null, result: "pending", buyback: "none" },
            { entry_id: "rival-entry", pick: null, result: "pending", buyback: "none" },
          ],
        },
      ],
    },
    games: [game],
    forecasts: [{ ...game, home_win: 0.75, away_win: 0.25 }],
    historicalOdds: null,
    settings: {
      requiredLastWeek: 1,
      samplesPerScenario: 40,
      rules: defaultPoolModelRules,
      tieRules: defaultPoolTieRules,
    },
  };
  return {
    season: 2025,
    cache_key: "same-source-versions",
    queued_at: queuedAt,
    computed_at: "2025-09-04T12:01:00.000Z",
    worker_version_id: "test-worker-version",
    calculation_kind: "interactive",
    source_versions: { games: "g", forecast: "f", pool: "p", historical_odds: "o", model: "m" },
    snapshot,
    result: evaluatePoolDecision(snapshot, {}, { simulationSeed: 1 }),
  } satisfies Parameters<typeof saveCalculationHistory>[1];
}

test("completed decisions are archived once in R2 and retries reuse the first result", async () => {
  const input = historyInput();
  const first = await saveCalculationHistory(env.FABIUS_DATA, input);
  expect(first.archive_key).toMatch(
    /^calculations\/v1\/2025\/week-1\/2025-09-04\/[a-f0-9]{64}\.json$/,
  );
  expect(first.archive_key).not.toContain(input.snapshot.selectedEntryId);
  expect(first.archive_key).toBe(await calculationHistoryKey(input));

  const retry = await saveCalculationHistory(env.FABIUS_DATA, {
    ...input,
    computed_at: "2025-09-04T12:05:00.000Z",
    result: { ...input.result, recommended_team: "DAL" },
  });
  expect(retry).toEqual(first);

  const stored = await env.FABIUS_DATA.get(first.archive_key);
  expect(stored?.httpMetadata?.contentType).toBe("application/json");
  expect(await stored?.json()).toEqual(first);
});

test("archive write failures remain visible to the calculation retry path", async () => {
  await expect(
    saveCalculationHistory(
      {
        async put() {
          throw new Error("R2 unavailable");
        },
        async get() {
          throw new Error("get should not run");
        },
      },
      historyInput(),
    ),
  ).rejects.toThrow("R2 unavailable");
});

test("sensitivity alarms retry a missing archive and retain the terminal error", async () => {
  const archiveKey = "missing-sensitivity-archive";
  const stub = env.SENSITIVITY_STORE.getByName(archiveKey);
  const pending = await runInDurableObject(stub, async (instance, state) =>
    state.blockConcurrencyWhile(async () => {
      const response = await instance.getOrStart(archiveKey);
      expect(await state.storage.getAlarm()).not.toBeNull();
      // Keep the first alarm available for explicit delivery on a busy test runner.
      await state.storage.setAlarm(Date.now() + 60_000);
      return response;
    }),
  );
  expect(pending).toMatchObject({ pending: true, completed: 0 });

  for (let retry = 0; retry < 3; retry += 1) {
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getOrStart(archiveKey)).toMatchObject({ pending: true, completed: 0 });
  }
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(await stub.getOrStart(archiveKey)).toEqual({ error: "Sensitivity check is unavailable" });
  expect(await runDurableObjectAlarm(stub)).toBe(false);
});

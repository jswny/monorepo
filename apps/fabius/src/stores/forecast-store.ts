import { fetchElwaySnapshot, preserveStartedProjections } from "../data/elway-projections";
import type { ElwaySnapshot } from "../data/elway-projections";
import { refreshInterval } from "./refresh-timing";
import { RefreshingStore, SnapshotNotReady } from "./refreshing-store";
import type { StoredSnapshot } from "./refreshing-store";

const DEFAULT_REFRESH_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;
type ForecastEnv = Env & { ELWAY_REFRESH_INTERVAL_MS?: string };

export type StoredForecast = StoredSnapshot<ElwaySnapshot>;

/** One durable, shared snapshot of the external ELWAY game projections. */
export class ForecastStore extends RefreshingStore<ElwaySnapshot, ForecastEnv> {
  constructor(ctx: DurableObjectState, env: ForecastEnv) {
    const refreshMs = refreshInterval(env.ELWAY_REFRESH_INTERVAL_MS, DEFAULT_REFRESH_MS);
    super(ctx, env, {
      snapshotKey: "elway-snapshot",
      refreshMs,
      retryMs: RETRY_MS,
      source: "ELWAY forecast",
    });
  }

  protected async fetchSnapshot(previous: ElwaySnapshot | null): Promise<ElwaySnapshot> {
    const games = await this.env.GAME_STORE.getByName("nfl-2026").getSnapshot();
    if (!games) {
      throw new SnapshotNotReady("ESPN game data is not ready");
    }
    const fetched = await fetchElwaySnapshot(
      this.env.ELWAY_FORECASTS_CSV_URL,
      games.snapshot.games,
      games.snapshot.season,
    );
    return preserveStartedProjections(previous, fetched, games.snapshot.games);
  }

  protected versionContent(snapshot: ElwaySnapshot) {
    return [
      snapshot.season,
      snapshot.source,
      [...snapshot.projections].sort(
        (left, right) =>
          left.week - right.week ||
          left.home.localeCompare(right.home) ||
          left.away.localeCompare(right.away),
      ),
    ];
  }
}

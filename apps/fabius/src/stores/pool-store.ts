import { fetchPoolWorkbook } from "../data/pool-data.ts";
import type { PoolSnapshot } from "../data/pool-data.ts";
import { refreshInterval } from "./refresh-timing";
import { RefreshingStore } from "./refreshing-store";
import type { StoredSnapshot } from "./refreshing-store";

const DEFAULT_REFRESH_MS = 5 * 60_000;
const RETRY_MS = 2 * 60_000;
type PoolEnv = Env & { POOL_WORKBOOK_URL?: string; POOL_REFRESH_INTERVAL_MS?: string };

export type StoredPool = StoredSnapshot<PoolSnapshot>;

/** The pool workbook has its own lifecycle, independent of game forecasts. */
export class PoolStore extends RefreshingStore<PoolSnapshot, PoolEnv> {
  constructor(ctx: DurableObjectState, env: PoolEnv) {
    const refreshMs = refreshInterval(env.POOL_REFRESH_INTERVAL_MS, DEFAULT_REFRESH_MS);
    super(ctx, env, {
      snapshotKey: "pool-snapshot",
      refreshMs,
      retryMs: RETRY_MS,
      source: "Pool workbook",
    });
  }

  protected async fetchSnapshot(_previous: PoolSnapshot | null): Promise<PoolSnapshot> {
    if (!this.env.POOL_WORKBOOK_URL) {
      throw new Error("Pool workbook is not configured");
    }
    return fetchPoolWorkbook(this.env.POOL_WORKBOOK_URL);
  }

  protected versionContent(snapshot: PoolSnapshot) {
    return [
      snapshot.history_conflicts ?? 0,
      [...snapshot.weeks]
        .sort((left, right) => left.week - right.week)
        .map((week) => [
          week.week,
          [...week.entries]
            .sort((left, right) => left.entry_id.localeCompare(right.entry_id))
            .map((entry) => ({
              ...entry,
              historical_picks: [...(entry.historical_picks ?? [])].sort(
                (left, right) => left.week - right.week,
              ),
            })),
        ]),
    ];
  }
}

import { useEffect, useState } from "react";
import type { CSSProperties } from "react";
import type { PoolSummary } from "../src/data/pool-data";
import type { PoolPickStatus, PoolWeekPickSummary } from "../src/data/pool-picks";
import type { PickMatchup } from "../src/data/pick-matchup";
import type { GameRecord } from "../src/data/game-data";
import type { KnownCurrentPick } from "../src/data/known-picks";
import type {
  PoolEntryOption,
  PoolEntryProfile,
  PoolTeamAvailabilityResponse,
} from "../src/data/pool-entries";
import type { PoolGroupModelResult, PoolModelResult } from "../src/model/pool-model";
import type { SurvivorPlan } from "../src/model/survivor";
import type { SensitivityReport } from "../src/model/decision-sensitivity";
import type { SourceStatus } from "../src/stores/source-status";
import { NFL_TEAM_CODES } from "../src/data/team-codes";
import type { NflTeamCode } from "../src/data/team-codes";
import { teamColors } from "./team-branding";
import { errorMessage } from "../src/logging";
import { preferredEntryPick } from "./entry-overrides";
import type { EntryOverrides } from "./entry-overrides";

type AnalysisFreshness = {
  analysis_calculated_at: string;
  analysis_cache_hit: boolean;
  analysis_history_key: string | null;
  known_picks_applied: Array<KnownCurrentPick>;
  current_week_matchups: Partial<Record<NflTeamCode, PickMatchup>>;
  sources: {
    games: SourceStatus;
    forecast: SourceStatus;
    pool: SourceStatus;
    historical_odds: SourceStatus | null;
  };
  historical_odds_coverage: { eligible_games: number; complete_games: number };
};
type PoolAnalysisResponse = PoolModelResult &
  AnalysisFreshness & {
    survival_paths?: Partial<Record<NflTeamCode, SurvivorPlan>>;
  };
type PoolGroupAnalysisResponse = PoolGroupModelResult & AnalysisFreshness;

type PoolResponse = PoolSummary & {
  refresh_overdue: boolean;
  game_results_loading: boolean;
  results_may_be_stale: boolean;
  last_refresh_failed_at: string | null;
};

type PoolEntryResponse = PoolEntryProfile & {
  matchups: Array<{ week: number; team: NflTeamCode; matchup: PickMatchup | null }>;
  game_results_loading: boolean;
  results_may_be_stale: boolean;
};

type PoolEntryListResponse = {
  entries: Array<PoolEntryOption>;
  week: number;
  retrieved_at: string;
};
type WeekGamesResponse = { games: Array<GameRecord> };
type PoolPicksResponse = {
  weeks: Array<PoolWeekPickSummary>;
  games_available: boolean;
  forecast_available: boolean;
  data_may_be_stale: boolean;
};
type SensitivityState = {
  key: string;
  report: SensitivityReport | null;
  pending: boolean;
  completed: number;
  total: number | null;
  error: string | null;
};

const teams: Record<NflTeamCode, [string, string]> = {
  ARI: ["Arizona", "Cardinals"],
  ATL: ["Atlanta", "Falcons"],
  BAL: ["Baltimore", "Ravens"],
  BUF: ["Buffalo", "Bills"],
  CAR: ["Carolina", "Panthers"],
  CHI: ["Chicago", "Bears"],
  CIN: ["Cincinnati", "Bengals"],
  CLE: ["Cleveland", "Browns"],
  DAL: ["Dallas", "Cowboys"],
  DEN: ["Denver", "Broncos"],
  DET: ["Detroit", "Lions"],
  GB: ["Green Bay", "Packers"],
  HOU: ["Houston", "Texans"],
  IND: ["Indianapolis", "Colts"],
  JAX: ["Jacksonville", "Jaguars"],
  KC: ["Kansas City", "Chiefs"],
  LAC: ["Los Angeles", "Chargers"],
  LAR: ["Los Angeles", "Rams"],
  LV: ["Las Vegas", "Raiders"],
  MIA: ["Miami", "Dolphins"],
  MIN: ["Minnesota", "Vikings"],
  NE: ["New England", "Patriots"],
  NO: ["New Orleans", "Saints"],
  NYG: ["New York", "Giants"],
  NYJ: ["New York", "Jets"],
  PHI: ["Philadelphia", "Eagles"],
  PIT: ["Pittsburgh", "Steelers"],
  SEA: ["Seattle", "Seahawks"],
  SF: ["San Francisco", "49ers"],
  TB: ["Tampa Bay", "Buccaneers"],
  TEN: ["Tennessee", "Titans"],
  WAS: ["Washington", "Commanders"],
};

const entrySelectionKey = "fabius-entry-selection-2026";
const linkedEntrySelectionKey = "fabius-linked-entry-selection-2026";
const entryOverridesKey = "fabius-entry-overrides-2026";
const knownPicksKey = "fabius-known-picks-2026";
const emptyOverrides: EntryOverrides = {};
type KnownPickState = { week: number; picks: Array<KnownCurrentPick> };
const decisionSources = [
  { key: "forecast", label: "Forecast" },
  { key: "games", label: "Games" },
  { key: "pool", label: "Pool" },
  { key: "historical_odds", label: "Kalshi odds" },
] as const;

function isTeamCode(value: unknown): value is NflTeamCode {
  return typeof value === "string" && NFL_TEAM_CODES.some((code) => code === value);
}

function teamName(code: NflTeamCode): string {
  const parts = teams[code];
  return `${parts[0]} ${parts[1]}`;
}

function choiceName(choice: string): string {
  if (choice === "STOP") {
    return "skipping the buyback";
  }
  return choice
    .split(",")
    .map((team) => (isTeamCode(team) ? teamName(team) : team))
    .join(" + ");
}

function SensitivityNotice({ state }: { state: SensitivityState | null }) {
  if (!state) {
    return null;
  }
  if (state.pending) {
    return (
      <div className="sensitivity-notice sensitivity-pending" role="status">
        <strong>Checking the recommendation</strong>
        <span>
          {state.total
            ? `${state.completed} of ${state.total} stress checks complete`
            : "Testing forecast and rival-pick assumptions in the background"}
        </span>
      </div>
    );
  }
  if (state.error) {
    return (
      <div className="sensitivity-notice sensitivity-unavailable" role="status">
        <strong>Sensitivity check unavailable</strong>
        <span>The main decision is still available.</span>
      </div>
    );
  }
  const report = state.report;
  if (!report) {
    return null;
  }
  const trigger = report.trigger;
  const message =
    report.status === "sensitive" && trigger?.alternative
      ? `${trigger.description} favors ${choiceName(trigger.alternative)}. The pick above remains the baseline recommendation.`
      : report.status === "close" && trigger
        ? `${trigger.description} leaves the leading choices too close to separate reliably.`
        : report.status === "stable"
          ? "The recommendation stayed ahead in the tested assumptions."
          : "The check could not reliably reproduce the original ranking.";
  return (
    <div className={`sensitivity-notice sensitivity-${report.status}`} role="status">
      <strong>
        {report.status === "sensitive"
          ? "Assumption-sensitive pick"
          : report.status === "close"
            ? "Close under stress"
            : report.status === "stable"
              ? "Stable in stress checks"
              : "Sensitivity uncertain"}
      </strong>
      <span>{message}</span>
      {report.candidate_scope === "saved_shortlist" && (
        <small>Checked the {report.choices_checked} refined pick pairs.</small>
      )}
    </div>
  );
}

function teamStyle(code: NflTeamCode): CSSProperties & { "--team-color": string } {
  return { "--team-color": teamColors[code] };
}

function TeamLogo({ code }: { code: NflTeamCode }) {
  return (
    <img
      className="team-logo"
      src={`/team-logos/${code}.png`}
      alt=""
      width="32"
      height="32"
      loading="lazy"
      decoding="async"
    />
  );
}

const availabilityStates = {
  available: { label: "Available", symbol: "✓" },
  used: { label: "Used", symbol: "–" },
  picked: { label: "Pending pick", symbol: "◆" },
};

function availabilityColor(value: number, min: number, max: number): string {
  if (min === max) {
    return "var(--availability-neutral)";
  }
  const position = (value - min) / (max - min);
  const upperHalf = position >= 0.5;
  const start = upperHalf ? "mid" : "low";
  const end = upperHalf ? "high" : "mid";
  const mix = (position - (upperHalf ? 0.5 : 0)) * 200;
  return `color-mix(in srgb, var(--availability-${start}), var(--availability-${end}) ${mix}%)`;
}

function ProjectedSurvivalPath({ plan }: { plan: SurvivorPlan }) {
  const lastWeek = plan.picks.at(-1)?.week;
  return (
    <details className="survival-path" open={plan.picks.length <= 4}>
      <summary>
        <span>Projected path through Week {lastWeek}</span>
        <strong>{percent(plan.survival_probability)} survival</strong>
      </summary>
      <ol className="survival-path-weeks">
        {plan.picks.map((pick) => (
          <li key={pick.week} style={teamStyle(pick.team)}>
            <div className="survival-path-week">
              <span>Week {pick.week}</span>
              <strong>{percent(pick.win_probability)} win</strong>
            </div>
            <div className="survival-path-team">
              <TeamLogo code={pick.team} />
              <div>
                <strong>{teamName(pick.team)}</strong>
                <span>vs. {teamName(pick.opponent)}</span>
              </div>
            </div>
          </li>
        ))}
      </ol>
      <p>Best survival path under current forecasts. Picks are reevaluated each week.</p>
    </details>
  );
}

function TeamAvailability() {
  const [availability, setAvailability] = useState<PoolTeamAvailabilityResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function refresh() {
      let nextRefresh = 60_000;
      try {
        const response = await fetch("/pool/team-availability", { signal: controller.signal });
        if (response.status === 503) {
          nextRefresh = 5000;
        }
        const result = await readJson<PoolTeamAvailabilityResponse>(response);
        if (!controller.signal.aborted) {
          setAvailability(result);
          setError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setError(errorMessage(error));
        }
      }
      if (!controller.signal.aborted) {
        timer = window.setTimeout(() => void refresh(), nextRefresh);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, []);

  if (!availability) {
    return (
      <p className="availability-status" role="status">
        {error ?? "Loading team availability…"}
      </p>
    );
  }

  const projection = availability.values;
  const byTeam = projection?.by_team;
  const teams = NFL_TEAM_CODES.filter((code) =>
    availability.entries.some(({ used_teams }) => !used_teams.includes(code)),
  );
  if (byTeam) {
    teams.sort(
      (a, b) =>
        (byTeam[b]?.win_probability ?? -1) - (byTeam[a]?.win_probability ?? -1) ||
        a.localeCompare(b),
    );
  }
  const gridStyle: CSSProperties & { "--availability-team-count": number } = {
    "--availability-team-count": teams.length,
  };
  const forecastWeeks =
    projection &&
    (projection.from_week === projection.through_week
      ? `Week ${projection.through_week}`
      : `Weeks ${projection.from_week}–${projection.through_week}`);
  const query = filter.trim().toLocaleLowerCase();
  const matching = availability.entries.filter(({ display_name }) =>
    display_name.toLocaleLowerCase().includes(query),
  );
  const teamChances = Object.values(byTeam ?? {}).map((pick) => pick.win_probability);
  const minTeamChance = Math.min(...teamChances);
  const maxTeamChance = Math.max(...teamChances);
  const entryValues = Object.values(projection?.by_entry ?? {}).filter((value) => value !== null);
  const survivalChances = entryValues.map((value) => value.survival_probability);
  const minSurvival = Math.min(...survivalChances);
  const maxSurvival = Math.max(...survivalChances);
  const maxValue = entryValues.reduce(
    (max, entry) => Math.max(max, ...Object.values(entry.team_value)),
    0.01,
  );
  if (projection) {
    matching.sort(
      (a, b) =>
        (projection.by_entry[b.entry_id]?.survival_probability ?? -1) -
          (projection.by_entry[a.entry_id]?.survival_probability ?? -1) ||
        a.display_name.localeCompare(b.display_name),
    );
  }

  return (
    <div className="availability-view">
      <div className="availability-toolbar">
        <div>
          <p className="availability-heading">
            Week {availability.week} · {availability.entries.length} surviving{" "}
            {availability.entries.length === 1 ? "entry" : "entries"}
          </p>
          <p className="availability-description">
            {projection
              ? `Elway forecasts for ${forecastWeeks}. Best survival chance with recorded picks fixed.`
              : "Season availability based on recorded picks."}
          </p>
        </div>
        {availability.entries.length > 0 && (
          <label className="availability-search">
            Filter entries
            <input
              type="search"
              placeholder="Entry name"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </label>
        )}
      </div>
      {(error || availability.data_may_be_stale) && (
        <p className="pool-warning" role="status">
          Showing the last checked availability.
        </p>
      )}
      {projection?.forecast_may_be_stale && (
        <p className="pool-warning" role="status">
          Showing team values from the last checked Elway forecast.
        </p>
      )}
      {!projection && availability.week <= 18 && availability.entries.length > 0 && (
        <p className="availability-description">
          Team values appear when Elway forecasts cover the remaining weeks.
        </p>
      )}
      {availability.uncertain_entries > 0 && (
        <p className="availability-description">
          {availability.uncertain_entries}{" "}
          {availability.uncertain_entries === 1 ? "entry has" : "entries have"} unconfirmed
          participation and {availability.uncertain_entries === 1 ? "is" : "are"} excluded.
        </p>
      )}
      {matching.length > 0 ? (
        <>
          <ul className="availability-legend" aria-label="Team availability legend">
            {byTeam && (
              <li>
                <span className="availability-team-strength">Header %</span>
                Best remaining matchup win chance
              </li>
            )}
            {projection && (
              <>
                <li>Cells · Survival lost without the team (percentage points)</li>
                <li>
                  <span className="availability-value-scale" aria-hidden="true" />
                  Low to high within each score
                </li>
              </>
            )}
            {Object.entries(availabilityStates)
              .filter(([state]) => !projection || state !== "available")
              .map(([state, { label, symbol }]) => (
                <li key={state}>
                  <span className="availability-marker" data-state={state} aria-hidden="true">
                    {symbol}
                  </span>
                  {label}
                </li>
              ))}
          </ul>
          <div
            className="availability-scroll"
            role="region"
            aria-label="Team availability grid"
            tabIndex={0}
          >
            <table
              className="availability-table"
              style={gridStyle}
              aria-label={`Week ${availability.week} surviving entries and team availability`}
            >
              <thead>
                <tr>
                  <th scope="col" aria-sort={projection ? "descending" : undefined}>
                    {projection ? "Entry / survival" : "Entry"}
                  </th>
                  {teams.map((code) => {
                    const name = teamName(code);
                    const best = byTeam?.[code];
                    const chance = best ? `${(100 * best.win_probability).toFixed(0)}%` : null;
                    const label = best
                      ? `${name} · Best matchup: ${chance} win chance in Week ${best.week} against ${teamName(best.opponent)}`
                      : name;
                    return (
                      <th key={code} scope="col" aria-label={label} title={label}>
                        <TeamLogo code={code} />
                        <span>{code}</span>
                        {best && (
                          <span
                            className="availability-team-strength"
                            style={{
                              backgroundColor: availabilityColor(
                                best.win_probability,
                                minTeamChance,
                                maxTeamChance,
                              ),
                            }}
                          >
                            {chance}
                          </span>
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {matching.map((entry) => {
                  const value = projection?.by_entry[entry.entry_id];
                  const used = new Set(entry.used_teams);
                  const available = NFL_TEAM_CODES.filter(
                    (code) => !used.has(code) && entry.current_pick !== code,
                  ).length;
                  return (
                    <tr key={entry.entry_id}>
                      <th scope="row">
                        <strong>{entry.display_name}</strong>
                        {value ? (
                          <span
                            className="availability-survival"
                            style={{
                              backgroundColor: availabilityColor(
                                value.survival_probability,
                                minSurvival,
                                maxSurvival,
                              ),
                            }}
                          >
                            {(100 * value.survival_probability).toFixed(1)}% survival
                          </span>
                        ) : (
                          <span>
                            {projection ? "Survival unavailable" : `${available} available`}
                          </span>
                        )}
                      </th>
                      {teams.map((code) => {
                        const state = used.has(code)
                          ? "used"
                          : entry.current_pick === code
                            ? "picked"
                            : "available";
                        const { label, symbol } = availabilityStates[state];
                        if (value && state === "available") {
                          const teamValue = value.team_value[code] ?? 0;
                          const points = (100 * teamValue).toFixed(1);
                          const description = `${points} percentage points of survival value`;
                          return (
                            <td key={code} title={`${teamName(code)} · ${description}`}>
                              <span
                                className="availability-value"
                                style={
                                  points === "0.0"
                                    ? undefined
                                    : { backgroundColor: availabilityColor(teamValue, 0, maxValue) }
                                }
                                data-zero={points === "0.0" ? "" : undefined}
                                aria-hidden="true"
                              >
                                {points === "0.0" ? "0" : points}
                              </span>
                              <span className="availability-cell-label">{description}</span>
                            </td>
                          );
                        }
                        return (
                          <td key={code} title={`${teamName(code)} · ${label}`}>
                            <span
                              className="availability-marker"
                              data-state={state}
                              aria-hidden="true"
                            >
                              {symbol}
                            </span>
                            <span className="availability-cell-label">{label}</span>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="availability-status" role="status">
          {availability.entries.length
            ? "No entries match your filter."
            : "No surviving entries to show."}
        </p>
      )}
    </div>
  );
}

type PickRowProps = { team: NflTeamCode; matchup: PickMatchup | null } & (
  | { kind: "history"; week: number; status: PoolPickStatus | "current" }
  | {
      kind: "aggregate";
      count: number;
      totalPicks: number;
      maxCount: number;
      status: PoolPickStatus;
      winProbability: number | null;
    }
);

function scoreTone(
  score: NonNullable<PickMatchup["score"]>,
  points: number,
  otherPoints: number,
): string {
  if (score.status !== "final" || points === otherPoints) {
    return "";
  }
  return points > otherPoints ? "is-winner" : "is-loser";
}

function MatchupDetails({ matchup }: { matchup: PickMatchup | null }) {
  if (!matchup) {
    return <span className="matchup-details">Matchup unavailable</span>;
  }
  return (
    <span className="matchup-details">
      <span className="matchup-opponent">
        {matchup.side === "home" ? "Home vs" : "Away at"}
        <TeamLogo code={matchup.opponent} />
        <span>
          {teamName(matchup.opponent)}
          {matchup.score && (
            <>
              {" "}
              <span
                className={`pick-row-points ${scoreTone(matchup.score, matchup.score.opponent, matchup.score.team)}`}
                aria-label={`${matchup.score.opponent} points`}
              >
                {matchup.score.opponent}
              </span>
            </>
          )}
        </span>
        {matchup.neutral_site && <span>· Neutral site</span>}
      </span>
      {matchup.kickoff_at ? (
        <time dateTime={matchup.kickoff_at}>{gameTime(matchup.kickoff_at)}</time>
      ) : (
        <span>Kickoff TBD</span>
      )}
    </span>
  );
}

function PickRow(props: PickRowProps) {
  const { team, matchup } = props;
  const winChance =
    props.kind === "aggregate" && props.status === "scheduled" ? props.winProbability : null;
  const resultLabel =
    props.kind === "history"
      ? props.status === "current"
        ? "Sheet pick"
        : poolPickStatusLabel(props.status)
      : winChance !== null
        ? percent(winChance)
        : poolPickStatusLabel(props.status);
  const resultTone =
    winChance !== null ? `tone-${weeklyTone(winChance)}` : `result-${props.status}`;
  const outcome =
    props.status === "won"
      ? "is-win"
      : props.status === "lost" || props.status === "tied"
        ? "is-loss"
        : "";
  return (
    <div
      className={`pick-row pick-row-${props.kind} ${outcome}`}
      role="listitem"
      style={teamStyle(team)}
    >
      <div className="pick-row-team">
        <TeamLogo code={team} />
        <div>
          {props.kind === "history" && <span className="pick-row-week">Week {props.week}</span>}
          <strong>
            {teamName(team)}
            {matchup?.score && (
              <>
                {" "}
                <span
                  className={`pick-row-points ${scoreTone(matchup.score, matchup.score.team, matchup.score.opponent)}`}
                  aria-label={`${matchup.score.team} points`}
                >
                  {matchup.score.team}
                </span>
              </>
            )}
          </strong>
        </div>
      </div>
      {props.kind === "aggregate" && (
        <div className="pick-row-count">
          <strong>{props.count}</strong>
          <span>{percent(props.count / props.totalPicks, 0)} of picks</span>
        </div>
      )}
      <div className={`pick-row-result ${resultTone}`}>
        <strong>{resultLabel}</strong>
        {winChance !== null && <span>win chance</span>}
      </div>
      <div className="pick-row-details">
        <MatchupDetails matchup={matchup} />
        {props.kind === "aggregate" && (
          <div className="pick-row-bar" aria-hidden="true">
            <span style={{ width: percent(props.count / props.maxCount) }} />
          </div>
        )}
      </div>
    </div>
  );
}

function EntryPickList({ entry }: { entry: PoolEntryResponse }) {
  if (!entry.past_picks.length && !entry.current_pick) {
    return <p className="entry-note">No picks recorded in the pool sheet.</p>;
  }
  return (
    <>
      {entry.current_pick && (
        <div
          className="entry-picks-list"
          role="list"
          aria-label={`${entry.display_name} current week pick`}
        >
          <PickRow
            kind="history"
            week={entry.current_pick.week}
            team={entry.current_pick.team}
            status="current"
            matchup={
              entry.matchups.find(
                (item) =>
                  item.week === entry.current_pick?.week && item.team === entry.current_pick?.team,
              )?.matchup ?? null
            }
          />
        </div>
      )}
      {entry.past_picks.length > 0 && (
        <details className="entry-past-picks" key={entry.entry_id}>
          <summary>
            Previous weeks ·{" "}
            <span>
              {entry.past_picks.length} {entry.past_picks.length === 1 ? "pick" : "picks"}
            </span>
          </summary>
          <div
            className="entry-picks-list"
            role="list"
            aria-label={`${entry.display_name} previous week picks`}
          >
            {entry.past_picks.map((pick) => (
              <PickRow
                key={pick.week}
                kind="history"
                week={pick.week}
                team={pick.team}
                status={pick.result}
                matchup={
                  entry.matchups.find((item) => item.week === pick.week && item.team === pick.team)
                    ?.matchup ?? null
                }
              />
            ))}
          </div>
        </details>
      )}
    </>
  );
}

function sheetPickForWeek(entry: PoolEntryResponse, week: number) {
  if (entry.current_pick?.week === week) {
    return { team: entry.current_pick.team, result: "pending" as const };
  }
  return entry.past_picks.find((pick) => pick.week === week) ?? null;
}

function percent(value: number, digits = 1): string {
  return `${(value * 100).toFixed(digits)}%`;
}

function dollars(value: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);
}

function roundedDollars(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(value);
}

type ProbabilityTone = "good" | "caution" | "poor";

// A single game's odds have an absolute meaning, independent of the current slate.
function weeklyTone(probability: number): ProbabilityTone {
  return probability >= 0.7 ? "good" : probability >= 0.5 ? "caution" : "poor";
}

function equityTone(equity: number, best: number): ProbabilityTone {
  return equity >= best * 0.9 ? "good" : equity >= best * 0.6 ? "caution" : "poor";
}

function gameTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(iso));
}

function refreshTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(iso));
}

function timeAgo(iso: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60_000));
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  return `${Math.floor(hours / 24)}d ago`;
}

function poolPickStatusLabel(status: PoolPickStatus): string {
  switch (status) {
    case "won":
      return "Won";
    case "lost":
      return "Lost";
    case "tied":
      return "Tied · out";
    case "in_progress":
      return "In progress";
    case "scheduled":
      return "Win % unavailable";
    case "pending":
      return "Result pending";
  }
}

function readEntrySelection(): string {
  try {
    return localStorage.getItem(entrySelectionKey) ?? "";
  } catch {
    return "";
  }
}

function readLinkedEntrySelection(): string {
  try {
    return localStorage.getItem(linkedEntrySelectionKey) ?? "";
  } catch {
    return "";
  }
}

type EntryOverridesById = Record<string, EntryOverrides>;

function readEntryOverrides() {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(entryOverridesKey) ?? "{}");
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
      return {};
    }
    const result: Record<string, EntryOverrides> = {};
    for (const [id, raw] of Object.entries(stored)) {
      const value: unknown = raw;
      if (!value || typeof value !== "object") {
        continue;
      }
      const pick = "current_pick" in value ? value.current_pick : null;
      if (!pick || typeof pick !== "object" || !("week" in pick) || !("team" in pick)) {
        result[id] = {};
        continue;
      }
      const { week, team } = pick;
      result[id] =
        typeof week === "number" &&
        Number.isInteger(week) &&
        week >= 1 &&
        week <= 18 &&
        (isTeamCode(team) || team === null)
          ? { current_pick: { week, team } }
          : {};
    }
    return result;
  } catch {
    return {};
  }
}

function readKnownPickState(): KnownPickState {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(knownPicksKey) ?? "null");
    if (!stored || typeof stored !== "object" || !("week" in stored) || !("picks" in stored)) {
      return { week: 0, picks: [] };
    }
    const { week, picks } = stored;
    if (
      typeof week !== "number" ||
      !Number.isInteger(week) ||
      week < 1 ||
      week > 18 ||
      !Array.isArray(picks)
    ) {
      return { week: 0, picks: [] };
    }
    const valid = picks.filter(
      (item: unknown): item is KnownCurrentPick =>
        item !== null &&
        typeof item === "object" &&
        "entry_id" in item &&
        typeof item.entry_id === "string" &&
        "team" in item &&
        isTeamCode(item.team),
    );
    return { week, picks: valid.slice(0, 12) };
  } catch {
    return { week: 0, picks: [] };
  }
}

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json<T & { error?: string }>();
  if (!response.ok) {
    throw new Error(body.error ?? `Request failed (${response.status})`);
  }
  return body;
}

export default function App() {
  const [selectedEntryId, setSelectedEntryId] = useState(readEntrySelection);
  const [linkedEntryId, setLinkedEntryId] = useState(readLinkedEntrySelection);
  const [overridesByEntry, setOverridesByEntry] = useState<EntryOverridesById>(readEntryOverrides);
  const [knownPicks, setKnownPicks] = useState(readKnownPickState);
  const [knownPicksDraft, setKnownPicksDraft] = useState(readKnownPickState);
  const [knownEntryChoice, setKnownEntryChoice] = useState("");
  const [knownTeamChoice, setKnownTeamChoice] = useState("");
  const [knownWeekGames, setKnownWeekGames] = useState<Array<GameRecord>>([]);
  const [knownWeekGamesError, setKnownWeekGamesError] = useState<string | null>(null);
  const [entryOptions, setEntryOptions] = useState<Array<PoolEntryOption>>([]);
  const [entryOptionsWeek, setEntryOptionsWeek] = useState<number | null>(null);
  const [entryProfile, setEntryProfile] = useState<PoolEntryResponse | null>(null);
  const [linkedEntryProfile, setLinkedEntryProfile] = useState<PoolEntryResponse | null>(null);
  const [entryListError, setEntryListError] = useState<string | null>(null);
  const [entryError, setEntryError] = useState<string | null>(null);
  const [linkedEntryError, setLinkedEntryError] = useState<string | null>(null);
  const [showAlternates, setShowAlternates] = useState(false);
  const [pool, setPool] = useState<PoolResponse | null>(null);
  const [poolError, setPoolError] = useState<string | null>(null);
  const [showPoolPicks, setShowPoolPicks] = useState(false);
  const [showTeamAvailability, setShowTeamAvailability] = useState(false);
  const [poolPicks, setPoolPicks] = useState<PoolPicksResponse | null>(null);
  const [poolPicksError, setPoolPicksError] = useState<string | null>(null);
  const [selectedPickWeek, setSelectedPickWeek] = useState<number | null>(null);
  const [poolModel, setPoolModel] = useState<PoolAnalysisResponse | null>(null);
  const [linkedModel, setLinkedModel] = useState<PoolGroupAnalysisResponse | null>(null);
  const [poolModelError, setPoolModelError] = useState<string | null>(null);
  const [poolModelPending, setPoolModelPending] = useState<string | null>(null);
  const [sensitivity, setSensitivity] = useState<SensitivityState | null>(null);
  const [previewPair, setPreviewPair] = useState<string | null>(null);

  const entry = entryProfile?.entry_id === selectedEntryId ? entryProfile : null;
  const linkedEntry = linkedEntryProfile?.entry_id === linkedEntryId ? linkedEntryProfile : null;
  const entryOverrides = overridesByEntry[selectedEntryId] ?? emptyOverrides;
  const currentSheetWeek = pool?.latest_week;

  useEffect(() => {
    const controller = new AbortController();
    let retryTimer: number | undefined;
    let inFlight = false;
    async function loadPool() {
      if (inFlight) {
        return;
      }
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      inFlight = true;
      let responseStatus: number | undefined;
      try {
        const response = await fetch("/pool", { signal: controller.signal });
        responseStatus = response.status;
        if (response.status === 503) {
          const body = await response.json<{ error?: string; retryable?: boolean }>();
          if (!controller.signal.aborted) {
            setPoolError(body.error ?? "Pool data is unavailable");
            if (body.retryable) {
              retryTimer = window.setTimeout(() => {
                void loadPool();
              }, 5000);
            }
          }
          return;
        }
        const body = await readJson<PoolResponse>(response);
        if (!controller.signal.aborted) {
          setPool(body);
          setPoolError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setPoolError(errorMessage(error));
          if (responseStatus === undefined || responseStatus >= 500) {
            retryTimer = window.setTimeout(() => {
              void loadPool();
            }, 5000);
          }
        }
      } finally {
        inFlight = false;
      }
    }
    void loadPool();
    const timer = window.setInterval(() => {
      void loadPool();
    }, 60_000);
    return () => {
      controller.abort();
      window.clearTimeout(retryTimer);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!showPoolPicks) {
      return;
    }
    const controller = new AbortController();
    let retryTimer: number | undefined;
    let inFlight = false;
    async function loadPoolPicks() {
      if (inFlight) {
        return;
      }
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      inFlight = true;
      let responseStatus: number | undefined;
      try {
        const response = await fetch("/pool/picks", { signal: controller.signal });
        responseStatus = response.status;
        if (response.status === 503) {
          const body = await response.json<{ error?: string; retryable?: boolean }>();
          if (!controller.signal.aborted) {
            setPoolPicksError(body.error ?? "Pool picks are unavailable");
            if (body.retryable) {
              retryTimer = window.setTimeout(() => {
                void loadPoolPicks();
              }, 5000);
            }
          }
          return;
        }
        const body = await readJson<PoolPicksResponse>(response);
        if (!controller.signal.aborted) {
          setPoolPicks(body);
          setPoolPicksError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setPoolPicksError(errorMessage(error));
          if (responseStatus === undefined || responseStatus >= 500) {
            retryTimer = window.setTimeout(() => {
              void loadPoolPicks();
            }, 5000);
          }
        }
      } finally {
        inFlight = false;
      }
    }
    void loadPoolPicks();
    const timer = window.setInterval(() => {
      void loadPoolPicks();
    }, 60_000);
    return () => {
      controller.abort();
      window.clearTimeout(retryTimer);
      window.clearInterval(timer);
    };
  }, [showPoolPicks]);

  useEffect(() => {
    const controller = new AbortController();
    let retryTimer: number | undefined;
    async function loadEntries() {
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      let responseStatus: number | undefined;
      try {
        const response = await fetch("/pool/entries", { signal: controller.signal });
        responseStatus = response.status;
        if (response.status === 503) {
          const body = await response.json<{ error?: string; retryable?: boolean }>();
          if (!controller.signal.aborted) {
            setEntryListError(body.error ?? "Pool entries are unavailable");
            if (body.retryable) {
              retryTimer = window.setTimeout(() => {
                void loadEntries();
              }, 5000);
            }
          }
          return;
        }
        const body = await readJson<PoolEntryListResponse>(response);
        if (!controller.signal.aborted) {
          setEntryOptions(body.entries);
          setEntryOptionsWeek(body.week);
          setEntryListError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setEntryListError(errorMessage(error));
          if (responseStatus === undefined || responseStatus >= 500) {
            retryTimer = window.setTimeout(() => {
              void loadEntries();
            }, 5000);
          }
        }
      }
    }
    void loadEntries();
    const timer = window.setInterval(() => {
      void loadEntries();
    }, 60_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.clearTimeout(retryTimer);
    };
  }, []);

  useEffect(() => {
    if (currentSheetWeek === undefined) {
      return;
    }
    const week = currentSheetWeek;
    const controller = new AbortController();
    let retryTimer: number | undefined;
    // oxlint-disable-next-line react/set-state-in-effect -- Clear the previous week's options before polling the new week.
    setKnownWeekGames([]);
    setKnownWeekGamesError(null);
    async function loadWeekGames() {
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      try {
        const response = await fetch(`/games?week=${week}`, {
          signal: controller.signal,
        });
        const body = await readJson<WeekGamesResponse>(response);
        if (!controller.signal.aborted) {
          setKnownWeekGames(body.games);
          setKnownWeekGamesError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setKnownWeekGamesError(errorMessage(error));
          retryTimer = window.setTimeout(() => {
            void loadWeekGames();
          }, 5000);
        }
      }
    }
    void loadWeekGames();
    const timer = window.setInterval(() => {
      void loadWeekGames();
    }, 60_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.clearTimeout(retryTimer);
    };
  }, [currentSheetWeek]);

  useEffect(() => {
    if (currentSheetWeek === undefined) {
      return;
    }
    if (knownPicks.week !== currentSheetWeek) {
      // oxlint-disable-next-line react/set-state-in-effect -- The sheet's week invalidates saved browser picks.
      setKnownPicks({ week: currentSheetWeek, picks: [] });
    }
    if (knownPicksDraft.week !== currentSheetWeek) {
      setKnownPicksDraft({ week: currentSheetWeek, picks: [] });
    }
  }, [currentSheetWeek, knownPicks.week, knownPicksDraft.week]);

  useEffect(() => {
    if (!selectedEntryId) {
      // oxlint-disable-next-line react/set-state-in-effect -- Reset this request when the selected entry changes.
      setEntryProfile(null);
      setEntryError(null);
      return;
    }
    const controller = new AbortController();
    let retryTimer: number | undefined;
    setEntryProfile(null);
    setEntryError(null);
    async function loadEntry() {
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      let responseStatus: number | undefined;
      try {
        const response = await fetch(`/pool/entry?id=${encodeURIComponent(selectedEntryId)}`, {
          signal: controller.signal,
        });
        responseStatus = response.status;
        if (response.status === 503) {
          const body = await response.json<{ error?: string; retryable?: boolean }>();
          if (!controller.signal.aborted) {
            if (body.retryable) {
              retryTimer = window.setTimeout(() => {
                void loadEntry();
              }, 5000);
            } else {
              setEntryError(body.error ?? "Pool entry is unavailable");
            }
          }
          return;
        }
        const body = await readJson<PoolEntryResponse>(response);
        if (!controller.signal.aborted) {
          setEntryProfile(body);
          setEntryError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setEntryError(errorMessage(error));
          if (responseStatus === undefined || responseStatus >= 500) {
            retryTimer = window.setTimeout(() => {
              void loadEntry();
            }, 5000);
          }
        }
      }
    }
    void loadEntry();
    const timer = window.setInterval(() => {
      void loadEntry();
    }, 5 * 60_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.clearTimeout(retryTimer);
    };
  }, [selectedEntryId]);

  useEffect(() => {
    if (!linkedEntryId || linkedEntryId === selectedEntryId) {
      // oxlint-disable-next-line react/set-state-in-effect -- A changed linked entry invalidates its previous request.
      setLinkedEntryProfile(null);
      setLinkedEntryError(null);
      return;
    }
    const controller = new AbortController();
    let retryTimer: number | undefined;
    setLinkedEntryProfile(null);
    setLinkedEntryError(null);
    async function loadLinkedEntry() {
      window.clearTimeout(retryTimer);
      try {
        const response = await fetch(`/pool/entry?id=${encodeURIComponent(linkedEntryId)}`, {
          signal: controller.signal,
        });
        if (response.status === 503) {
          const body = await response.json<{ error?: string; retryable?: boolean }>();
          if (!controller.signal.aborted) {
            setLinkedEntryError(body.error ?? "Linked entry is unavailable");
            if (body.retryable) {
              retryTimer = window.setTimeout(() => {
                void loadLinkedEntry();
              }, 5000);
            }
          }
          return;
        }
        const body = await readJson<PoolEntryResponse>(response);
        if (!controller.signal.aborted) {
          setLinkedEntryProfile(body);
          setLinkedEntryError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setLinkedEntryError(errorMessage(error));
          retryTimer = window.setTimeout(() => {
            void loadLinkedEntry();
          }, 10_000);
        }
      }
    }
    void loadLinkedEntry();
    const timer = window.setInterval(() => {
      void loadLinkedEntry();
    }, 5 * 60_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.clearTimeout(retryTimer);
    };
  }, [linkedEntryId, selectedEntryId]);

  useEffect(() => {
    if (selectedEntryId) {
      localStorage.setItem(entrySelectionKey, selectedEntryId);
    } else {
      localStorage.removeItem(entrySelectionKey);
    }
  }, [selectedEntryId]);

  useEffect(() => {
    if (linkedEntryId) {
      localStorage.setItem(linkedEntrySelectionKey, linkedEntryId);
    } else {
      localStorage.removeItem(linkedEntrySelectionKey);
    }
  }, [linkedEntryId]);

  useEffect(() => {
    localStorage.setItem(entryOverridesKey, JSON.stringify(overridesByEntry));
  }, [overridesByEntry]);

  useEffect(() => {
    localStorage.setItem(knownPicksKey, JSON.stringify(knownPicks));
  }, [knownPicks]);

  const draftKnownPicks = knownPicksDraft.week === currentSheetWeek ? knownPicksDraft.picks : [];
  const savedKnownPicks = knownPicks.week === currentSheetWeek ? knownPicks.picks : [];
  const currentEntryOptions = entryOptionsWeek === currentSheetWeek ? entryOptions : [];
  const applicableKnownPicks = savedKnownPicks.filter((pick) => {
    if (pick.entry_id === selectedEntryId || pick.entry_id === linkedEntryId) {
      return false;
    }
    const option = currentEntryOptions.find((item) => item.entry_id === pick.entry_id);
    return !option || (option.listed_in_latest_week && !option.current_week_pick);
  });
  const knownPicksRequestKey = JSON.stringify(applicableKnownPicks);
  const hasKnownPicks = applicableKnownPicks.length > 0;
  const entryRetrievedAt = entry?.retrieved_at;
  const linkedEntryRetrievedAt = linkedEntry?.retrieved_at;

  useEffect(() => {
    const controller = new AbortController();
    let retryTimer: number | undefined;
    let inFlight = false;
    // oxlint-disable-next-line react/set-state-in-effect -- Clear the old decision before polling for its replacement.
    setPoolModel(null);
    setLinkedModel(null);
    setPoolModelError(null);
    setPoolModelPending(null);
    if (!selectedEntryId || !entryRetrievedAt || (linkedEntryId && !linkedEntryRetrievedAt)) {
      return () => controller.abort();
    }
    const params = new URLSearchParams({ entry: selectedEntryId });
    if (linkedEntryId) {
      params.set("linked", linkedEntryId);
    }
    if (hasKnownPicks && currentSheetWeek) {
      params.set("known_week", String(currentSheetWeek));
      params.set("known_picks", knownPicksRequestKey);
    }
    async function loadAnalysis() {
      if (inFlight) {
        return;
      }
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      inFlight = true;
      let responseStatus: number | undefined;
      try {
        const response = await fetch(`/pool/analysis?${params}`, { signal: controller.signal });
        responseStatus = response.status;
        if (response.status === 202 || response.status === 503) {
          const body = await response.json<{
            error?: string;
            message?: string;
            retryable?: boolean;
            retry_after_ms?: number;
          }>();
          if (!controller.signal.aborted) {
            if (response.status === 503) {
              setPoolModel(null);
              setLinkedModel(null);
              setPoolModelPending(null);
              setPoolModelError(body.error ?? "Required data is unavailable");
              if (body.retryable) {
                retryTimer = window.setTimeout(() => {
                  void loadAnalysis();
                }, body.retry_after_ms ?? 30_000);
              }
            } else if (body.retryable) {
              setPoolModel(null);
              setLinkedModel(null);
              setPoolModelError(null);
              setPoolModelPending(body.message ?? body.error ?? "Preparing decision");
              retryTimer = window.setTimeout(() => {
                void loadAnalysis();
              }, body.retry_after_ms ?? 10_000);
            } else {
              setPoolModelError(body.error ?? "Decision unavailable");
            }
          }
          return;
        }
        const result = await readJson<PoolAnalysisResponse | PoolGroupAnalysisResponse>(response);
        if (!controller.signal.aborted) {
          if ("controlled_entry_ids" in result) {
            setLinkedModel(result);
            setPoolModel(null);
          } else {
            setPoolModel(result);
            setLinkedModel(null);
          }
          setPoolModelPending(null);
          setPoolModelError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setPoolModel(null);
          setLinkedModel(null);
          setPoolModelPending(null);
          const retryable = responseStatus === undefined || responseStatus >= 500;
          setPoolModelError(`${errorMessage(error)}${retryable ? "; retrying shortly" : ""}`);
          if (retryable) {
            retryTimer = window.setTimeout(() => {
              void loadAnalysis();
            }, 10_000);
          }
        }
      } finally {
        inFlight = false;
      }
    }
    void loadAnalysis();
    const refreshTimer = window.setInterval(() => {
      void loadAnalysis();
    }, 60_000);
    return () => {
      controller.abort();
      window.clearTimeout(retryTimer);
      window.clearInterval(refreshTimer);
    };
  }, [
    selectedEntryId,
    linkedEntryId,
    entryRetrievedAt,
    linkedEntryRetrievedAt,
    currentSheetWeek,
    knownPicksRequestKey,
    hasKnownPicks,
  ]);
  const activeModel = linkedEntryId ? linkedModel : poolModel;
  const sensitivityKey = activeModel?.analysis_history_key ?? null;
  const sensitivityState = !activeModel
    ? null
    : sensitivityKey
      ? sensitivity?.key === sensitivityKey
        ? sensitivity
        : {
            key: sensitivityKey,
            report: null,
            pending: true,
            completed: 0,
            total: null,
            error: null,
          }
      : {
          key: "",
          report: null,
          pending: false,
          completed: 0,
          total: null,
          error: "Decision archive unavailable",
        };

  useEffect(() => {
    if (!sensitivityKey) {
      return;
    }
    const controller = new AbortController();
    let retryTimer: number | undefined;
    let inFlight = false;
    const key = sensitivityKey;
    // oxlint-disable-next-line react/set-state-in-effect -- Reset polling progress for a different archived decision.
    setSensitivity({
      key,
      report: null,
      pending: true,
      completed: 0,
      total: null,
      error: null,
    });
    async function loadSensitivity() {
      if (inFlight) {
        return;
      }
      inFlight = true;
      window.clearTimeout(retryTimer);
      let responseStatus: number | undefined;
      try {
        const response = await fetch(`/pool/analysis/sensitivity?key=${encodeURIComponent(key)}`, {
          signal: controller.signal,
        });
        responseStatus = response.status;
        if (response.status === 202) {
          const pending = await response.json<{
            completed: number;
            total: number | null;
            retry_after_ms: number;
          }>();
          if (!controller.signal.aborted) {
            setSensitivity({
              key,
              report: null,
              pending: true,
              completed: pending.completed,
              total: pending.total,
              error: null,
            });
            retryTimer = window.setTimeout(
              () => {
                void loadSensitivity();
              },
              Math.max(5000, Math.min(30_000, pending.retry_after_ms || 10_000)),
            );
          }
          return;
        }
        if (!response.ok) {
          throw new Error("Sensitivity check is unavailable");
        }
        const result = await readJson<{ report: SensitivityReport; computed_at: string }>(response);
        if (!controller.signal.aborted) {
          setSensitivity({
            key,
            report: result.report,
            pending: false,
            completed: result.report.scenarios.length,
            total: result.report.scenarios.length,
            error: null,
          });
        }
      } catch {
        if (!controller.signal.aborted) {
          setSensitivity({
            key,
            report: null,
            pending: false,
            completed: 0,
            total: null,
            error: "Sensitivity check is unavailable",
          });
          if (responseStatus === undefined || responseStatus === 502) {
            retryTimer = window.setTimeout(() => {
              void loadSensitivity();
            }, 10_000);
          }
        }
      } finally {
        inFlight = false;
      }
    }
    void loadSensitivity();
    return () => {
      controller.abort();
      window.clearTimeout(retryTimer);
    };
  }, [sensitivityKey]);
  const linkedTop = linkedModel?.candidates[0];
  const linkedRecommendation =
    linkedModel?.candidates.find(
      (candidate) =>
        candidate.picks.map((pick) => pick.team).join(",") ===
        linkedModel.recommended_picks?.join(","),
    ) ?? linkedTop;
  const linkedPreview =
    linkedModel?.candidates.find(
      (candidate) => candidate.picks.map((pick) => pick.team).join(",") === previewPair,
    ) ?? linkedRecommendation;
  const linkedHasLockedPick = Boolean(linkedModel?.locked_entry_ids.length);
  const linkedSheetPicks =
    linkedModel && entry && linkedEntry
      ? [sheetPickForWeek(entry, linkedModel.week), sheetPickForWeek(linkedEntry, linkedModel.week)]
      : null;
  const week = poolModel?.week;
  const activePickOverride =
    entryOverrides.current_pick?.week === week ? entryOverrides.current_pick : null;
  const preferredPick = preferredEntryPick(
    week,
    entry?.current_pick ?? null,
    entryOverrides.current_pick,
  );
  const pickFromSheet = Boolean(
    selectedEntryId && !activePickOverride && entry?.current_pick?.team === preferredPick,
  );
  const poolTop = poolModel?.candidates[0];
  const poolRecommendation =
    poolModel?.candidates.find((candidate) => candidate.team === poolModel.recommended_team) ??
    poolTop;
  const nearTiedTeams = new Set(poolModel?.near_tied_teams ?? []);
  const bestEquity = Math.max(
    0,
    ...(poolModel?.candidates.map((candidate) => candidate.decision.win_equity) ?? []),
  );
  const chosenCandidate = poolModel?.candidates.find(
    (candidate) => candidate.team === preferredPick,
  );
  const activeCandidate = chosenCandidate ?? poolRecommendation;
  const activeSurvivalPath = activeCandidate
    ? poolModel?.survival_paths?.[activeCandidate.team]
    : undefined;
  const shouldSkipBuyback = Boolean(poolModel?.own_buyback_assumed && !poolModel.recommended_team);
  const shownPickWeek =
    poolPicks?.weeks.find((item) => item.week === selectedPickWeek) ?? poolPicks?.weeks.at(-1);
  const highestPickCount = Math.max(1, ...(shownPickWeek?.teams.map((item) => item.count) ?? []));
  const knownEntryOptions = currentEntryOptions.filter(
    (option) =>
      option.listed_in_latest_week &&
      !option.current_week_pick &&
      option.entry_id !== selectedEntryId &&
      option.entry_id !== linkedEntryId &&
      !draftKnownPicks.some((pick) => pick.entry_id === option.entry_id),
  );
  const knownEntry = knownEntryOptions.find((option) => option.entry_id === knownEntryChoice);
  const knownTeamOptions = [
    ...new Set(knownWeekGames.flatMap((game) => [game.home_team, game.away_team])),
  ]
    .filter((team) => !knownEntry?.used_teams.includes(team))
    .sort((a, b) => teamName(a).localeCompare(teamName(b)));
  const draftIsDifferent = JSON.stringify(draftKnownPicks) !== JSON.stringify(savedKnownPicks);

  function addKnownPick() {
    if (
      !currentSheetWeek ||
      !knownEntry ||
      !isTeamCode(knownTeamChoice) ||
      !knownTeamOptions.includes(knownTeamChoice) ||
      draftKnownPicks.length >= 12
    ) {
      return;
    }
    setKnownPicksDraft({
      week: currentSheetWeek,
      picks: [...draftKnownPicks, { entry_id: knownEntry.entry_id, team: knownTeamChoice }].sort(
        (a, b) => a.entry_id.localeCompare(b.entry_id),
      ),
    });
    setKnownEntryChoice("");
    setKnownTeamChoice("");
  }

  function removeKnownPick(entryId: string) {
    if (!currentSheetWeek) {
      return;
    }
    setKnownPicksDraft({
      week: currentSheetWeek,
      picks: draftKnownPicks.filter((pick) => pick.entry_id !== entryId),
    });
  }

  function applyKnownPicks() {
    if (!currentSheetWeek) {
      return;
    }
    setKnownPicks({
      week: currentSheetWeek,
      picks: draftKnownPicks.filter((pick) => {
        const option = currentEntryOptions.find((item) => item.entry_id === pick.entry_id);
        return (
          option?.listed_in_latest_week &&
          !option.current_week_pick &&
          pick.entry_id !== selectedEntryId &&
          pick.entry_id !== linkedEntryId
        );
      }),
    });
  }

  function choosePick(team: NflTeamCode) {
    if (!selectedEntryId || !poolModel) {
      return;
    }
    const selectedWeek = poolModel.week;
    setOverridesByEntry((current) => {
      const previous = current[selectedEntryId] ?? emptyOverrides;
      const updated: EntryOverrides = { ...previous };
      if (
        (previous.current_pick?.week === selectedWeek && previous.current_pick.team === team) ||
        (entry?.current_pick?.week === selectedWeek && entry.current_pick.team === team)
      ) {
        delete updated.current_pick;
      } else {
        updated.current_pick = { week: selectedWeek, team };
      }
      return { ...current, [selectedEntryId]: updated };
    });
  }

  return (
    <div className="app">
      <header className="app-header">
        <div className="header-inner">
          <span className="mark">F</span>
          <div className="header-title">
            <strong>Fabius</strong>
            <span>Survivor picks</span>
          </div>
          <span className="season-label">2026 regular season</span>
        </div>
      </header>

      <main className="main">
        <div className="page-heading">
          <h1>Pool-aware picks</h1>
          <p>Select your entry to see this week’s best pick against the remaining pool.</p>
        </div>

        {pool && (
          <section className="pool-panel" aria-labelledby="pool-heading">
            <div className="pool-heading">
              <h2 id="pool-heading">Pool snapshot</h2>
              <span>
                Week {pool.latest_week} sheet · checked{" "}
                <time dateTime={pool.retrieved_at}>{refreshTime(pool.retrieved_at)}</time>
              </span>
            </div>
            <div className="pool-stats">
              <div>
                <strong>{pool.entries_listed}</strong>
                <span>entries listed</span>
              </div>
              {pool.buyback_unresolved > 0 && (
                <div>
                  <strong>{pool.buyback_unresolved}</strong>
                  <span>buybacks unresolved</span>
                </div>
              )}
              <div>
                <strong>
                  {pool.picks_recorded}/{pool.entries_listed}
                </strong>
                <span>picks recorded in Week {pool.latest_week}</span>
              </div>
            </div>
            <div className="pool-outcomes">
              <div className="pool-outcomes-heading">
                <strong>Week {pool.latest_week} results</strong>
                <span>
                  {pool.current_week_survived + pool.current_week_eliminated}/{pool.entries_listed}{" "}
                  decided
                </span>
              </div>
              <div
                className="pool-outcomes-bar"
                role="img"
                aria-label={`${pool.current_week_survived} survived, ${pool.current_week_eliminated} eliminated, ${pool.current_week_pending} pending`}
              >
                {pool.current_week_survived > 0 && (
                  <span
                    className="pool-outcomes-survived"
                    style={{ flex: pool.current_week_survived }}
                  />
                )}
                {pool.current_week_eliminated > 0 && (
                  <span
                    className="pool-outcomes-eliminated"
                    style={{ flex: pool.current_week_eliminated }}
                  />
                )}
                {pool.current_week_pending > 0 && (
                  <span
                    className="pool-outcomes-pending"
                    style={{ flex: pool.current_week_pending }}
                  />
                )}
              </div>
              <div className="pool-outcomes-legend">
                <span className="pool-outcomes-survived">
                  Survived <strong>{pool.current_week_survived}</strong>
                </span>
                <span className="pool-outcomes-eliminated">
                  Eliminated <strong>{pool.current_week_eliminated}</strong>
                </span>
                <span className="pool-outcomes-pending">
                  Pending <strong>{pool.current_week_pending}</strong>
                </span>
              </div>
            </div>
            {pool.last_completed_week !== null && (
              <p className="pool-history">
                Week {pool.last_completed_week}: {pool.last_week_wins} survived ·{" "}
                {pool.last_week_losses_or_ties} lost or tied
              </p>
            )}
            {pool.game_results_loading && (
              <p className="pool-warning">Game results are loading; pick outcomes are pending.</p>
            )}
            {pool.results_may_be_stale && (
              <p className="pool-warning">
                Data may be stale: a refresh is overdue or failed. Showing the last checked
                snapshot.
              </p>
            )}
            <details
              className="pool-picks-details"
              onToggle={(event) => setShowTeamAvailability(event.currentTarget.open)}
            >
              <summary>Team availability</summary>
              {showTeamAvailability && <TeamAvailability key={pool.latest_week} />}
            </details>
            <details className="known-picks-details">
              <summary>
                Known Week {pool.latest_week} picks not in the sheet
                {applicableKnownPicks.length ? ` · ${applicableKnownPicks.length} applied` : ""}
              </summary>
              <div className="known-picks-content">
                <p>
                  Assign each pick to its entry so the model can track that entry’s used teams.
                  These are saved in this browser; a recorded sheet pick takes precedence.
                </p>
                {draftKnownPicks.length > 0 && (
                  <div
                    className="known-picks-list"
                    role="list"
                    aria-label="Known picks awaiting sheet updates"
                  >
                    {draftKnownPicks.map((pick) => {
                      const option = currentEntryOptions.find(
                        (item) => item.entry_id === pick.entry_id,
                      );
                      const superseded = Boolean(option?.current_week_pick);
                      const excluded =
                        pick.entry_id === selectedEntryId || pick.entry_id === linkedEntryId;
                      return (
                        <div className="known-pick" role="listitem" key={pick.entry_id}>
                          <span>
                            <TeamLogo code={pick.team} />
                            <strong>{option?.display_name ?? pick.entry_id}</strong> ·{" "}
                            {teamName(pick.team)}
                            {(superseded || excluded) && (
                              <small>
                                {superseded ? "Now in sheet" : "Selected entry; not applied"}
                              </small>
                            )}
                          </span>
                          <button
                            type="button"
                            onClick={() => removeKnownPick(pick.entry_id)}
                            aria-label={`Remove known pick for ${option?.display_name ?? pick.entry_id}`}
                          >
                            Remove
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
                <div className="known-picks-form">
                  <label htmlFor="known-entry">Entry</label>
                  <select
                    id="known-entry"
                    value={knownEntry?.entry_id ?? ""}
                    onChange={(event) => {
                      setKnownEntryChoice(event.target.value);
                      setKnownTeamChoice("");
                    }}
                    disabled={!knownEntryOptions.length || draftKnownPicks.length >= 12}
                  >
                    <option value="">Choose an entry with no recorded pick</option>
                    {knownEntryOptions.map((option) => (
                      <option key={option.entry_id} value={option.entry_id}>
                        {option.display_name}
                      </option>
                    ))}
                  </select>
                  <label htmlFor="known-team">Pick</label>
                  <select
                    id="known-team"
                    value={
                      isTeamCode(knownTeamChoice) && knownTeamOptions.includes(knownTeamChoice)
                        ? knownTeamChoice
                        : ""
                    }
                    onChange={(event) => setKnownTeamChoice(event.target.value)}
                    disabled={!knownEntry || !knownWeekGames.length}
                  >
                    <option value="">Choose a team</option>
                    {knownTeamOptions.map((team) => (
                      <option key={team} value={team}>
                        {teamName(team)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={addKnownPick}
                    disabled={
                      !knownEntry ||
                      !isTeamCode(knownTeamChoice) ||
                      !knownTeamOptions.includes(knownTeamChoice) ||
                      draftKnownPicks.length >= 12
                    }
                  >
                    Add pick
                  </button>
                </div>
                {knownWeekGamesError && (
                  <p className="pool-warning" role="status">
                    Game options unavailable: {knownWeekGamesError}
                  </p>
                )}
                {draftIsDifferent && (
                  <button
                    className="known-picks-apply"
                    type="button"
                    onClick={applyKnownPicks}
                    disabled={entryOptionsWeek !== pool.latest_week}
                  >
                    Apply {draftKnownPicks.length} known{" "}
                    {draftKnownPicks.length === 1 ? "pick" : "picks"} to the model
                  </button>
                )}
              </div>
            </details>
            <details
              className="pool-picks-details"
              onToggle={(event) => setShowPoolPicks(event.currentTarget.open)}
            >
              <summary>Picks by team</summary>
              {poolPicksError && (
                <p className="pool-warning" role="status">
                  Pick breakdown unavailable: {poolPicksError}.
                </p>
              )}
              {!poolPicks && !poolPicksError && (
                <p className="pool-picks-loading">Loading pick breakdown…</p>
              )}
              {poolPicks && (
                <>
                  <div className="pool-picks-heading">
                    <div>
                      <label htmlFor="pool-picks-week">Week</label>
                      <select
                        id="pool-picks-week"
                        value={shownPickWeek?.week ?? ""}
                        onChange={(event) => setSelectedPickWeek(Number(event.target.value))}
                      >
                        {[...poolPicks.weeks].reverse().map((item) => (
                          <option key={item.week} value={item.week}>
                            Week {item.week}
                          </option>
                        ))}
                      </select>
                    </div>
                    {shownPickWeek && (
                      <span>
                        {shownPickWeek.picks_recorded} recorded picks · {shownPickWeek.teams.length}{" "}
                        teams
                      </span>
                    )}
                  </div>
                  {!poolPicks.games_available && (
                    <p className="pool-warning">Game results unavailable; outcomes are pending.</p>
                  )}
                  {!poolPicks.forecast_available && (
                    <p className="pool-warning">Forecast unavailable; win chances are not shown.</p>
                  )}
                  {poolPicks.data_may_be_stale && (
                    <p className="pool-warning">
                      Pick breakdown data may be stale; a refresh is overdue or failed.
                    </p>
                  )}
                  {shownPickWeek?.teams.length ? (
                    <div
                      className="pool-picks-list"
                      role="list"
                      aria-label={`Week ${shownPickWeek.week} picks by team`}
                    >
                      {shownPickWeek.teams.map((item) => (
                        <PickRow
                          key={item.team}
                          kind="aggregate"
                          team={item.team}
                          matchup={item.matchup}
                          count={item.count}
                          totalPicks={shownPickWeek.picks_recorded}
                          maxCount={highestPickCount}
                          status={item.status}
                          winProbability={item.win_probability}
                        />
                      ))}
                    </div>
                  ) : (
                    shownPickWeek && (
                      <p className="pool-picks-loading">
                        No picks recorded for Week {shownPickWeek.week}.
                      </p>
                    )
                  )}
                </>
              )}
            </details>
          </section>
        )}
        {poolError && (
          <p className="pool-warning" role="status">
            Pool snapshot unavailable: {poolError}.
          </p>
        )}

        <div className="columns">
          <section className="used-panel" aria-labelledby="used-heading">
            <div className="panel-title">
              <h2 id="used-heading">Used picks</h2>
              <span>{entry?.past_picks.length ?? 0} used</span>
            </div>
            <label className="search-label" htmlFor="entry-select">
              Pool entry
            </label>
            <select
              id="entry-select"
              className="entry-select"
              value={selectedEntryId}
              onChange={(event) => {
                setSelectedEntryId(event.target.value);
                if (event.target.value === linkedEntryId) {
                  setLinkedEntryId("");
                }
                setPreviewPair(null);
                setShowAlternates(false);
              }}
            >
              <option value="">Select an entry</option>
              {selectedEntryId &&
                !entryOptions.some((option) => option.entry_id === selectedEntryId) && (
                  <option value={selectedEntryId}>
                    {entry?.display_name ?? "Previously selected entry"}
                  </option>
                )}
              {entryOptions.map((option) => (
                <option key={option.entry_id} value={option.entry_id}>
                  {option.display_name}
                  {option.listed_in_latest_week ? "" : " (not listed this week)"}
                </option>
              ))}
            </select>
            {selectedEntryId && (
              <>
                <label className="search-label" htmlFor="linked-entry-select">
                  Combine with another entry
                </label>
                <select
                  id="linked-entry-select"
                  className="entry-select"
                  value={linkedEntryId}
                  onChange={(event) => {
                    setLinkedEntryId(event.target.value);
                    setPreviewPair(null);
                    setShowAlternates(false);
                  }}
                >
                  <option value="">Just this entry</option>
                  {linkedEntryId &&
                    !entryOptions.some((option) => option.entry_id === linkedEntryId) && (
                      <option value={linkedEntryId}>
                        {linkedEntry?.display_name ?? "Previously linked entry"}
                      </option>
                    )}
                  {entryOptions
                    .filter((option) => option.entry_id !== selectedEntryId)
                    .map((option) => (
                      <option key={option.entry_id} value={option.entry_id}>
                        {option.display_name}
                        {option.listed_in_latest_week ? "" : " (not listed this week)"}
                      </option>
                    ))}
                </select>
                {linkedEntryId && !linkedEntry && !linkedEntryError && (
                  <p className="entry-note">Loading linked entry picks…</p>
                )}
                {linkedEntryError && (
                  <p className="entry-error" role="status">
                    Linked entry: {linkedEntryError}.
                  </p>
                )}
                {linkedEntry && (
                  <div className="entry-context">
                    <strong>{linkedEntry.display_name}</strong>
                    <EntryPickList entry={linkedEntry} />
                    {!linkedEntry.listed_in_latest_week && (
                      <p>Not listed in the latest week’s sheet.</p>
                    )}
                  </div>
                )}
              </>
            )}
            {entryListError && !selectedEntryId && (
              <p className="entry-error" role="status">
                Pool entries unavailable: {entryListError}.
              </p>
            )}
            {selectedEntryId && !entry && !entryError && (
              <p className="entry-note">Loading entry picks…</p>
            )}
            {selectedEntryId && entry && (
              <div className="entry-context">
                <EntryPickList entry={entry} />
                {!entry.listed_in_latest_week && <p>Not listed in the latest week’s sheet.</p>}
                {entry.latest_buyback === "uncertain" && (
                  <p>Buyback status is unresolved in the sheet.</p>
                )}
                {entry.game_results_loading && (
                  <p>Game results are loading; saved pick outcomes are pending.</p>
                )}
                {entry.results_may_be_stale && (
                  <p>
                    Data may be stale: a refresh is overdue or failed. Pick outcomes may change.
                  </p>
                )}
              </div>
            )}
            {entryError && selectedEntryId && (
              <p className="entry-error" role="status">
                Couldn’t load this entry: {entryError}.
              </p>
            )}
          </section>

          <section className="plan-panel" aria-labelledby="plan-heading">
            <div className="plan-header">
              <div>
                <h2 id="plan-heading">This week’s decision</h2>
                <p>Ranked by expected remaining prize minus future buybacks.</p>
                {activeModel && (
                  <div className="freshness" aria-label="Decision and data freshness">
                    <div className="freshness-decision">
                      Decision calculated{" "}
                      <time
                        dateTime={activeModel.analysis_calculated_at}
                        title={refreshTime(activeModel.analysis_calculated_at)}
                      >
                        {timeAgo(activeModel.analysis_calculated_at)}
                      </time>
                    </div>
                    <div className="freshness-sources">
                      {decisionSources.map(({ key, label }) => {
                        const source = activeModel.sources[key];
                        if (!source) {
                          return null;
                        }
                        return (
                          <div
                            key={key}
                            className={`freshness-source${source.may_be_stale ? " is-stale" : ""}`}
                          >
                            <div className="freshness-source-heading">
                              <strong>{label}</strong>
                              <span className="freshness-state">
                                {source.last_refresh_failed_at
                                  ? "Refresh failed"
                                  : source.refresh_overdue
                                    ? "Overdue"
                                    : "Current"}
                              </span>
                            </div>
                            <span>
                              Checked{" "}
                              <time
                                dateTime={source.retrieved_at}
                                title={refreshTime(source.retrieved_at)}
                              >
                                {timeAgo(source.retrieved_at)}
                              </time>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                    <details className="freshness-details">
                      <summary>Exact timestamps</summary>
                      <div className="freshness-exact">
                        <div>
                          <strong>Decision</strong> · Calculated{" "}
                          <time dateTime={activeModel.analysis_calculated_at}>
                            {refreshTime(activeModel.analysis_calculated_at)}
                          </time>
                        </div>
                        {decisionSources.map(({ key, label }) => {
                          const source = activeModel.sources[key];
                          if (!source) {
                            return null;
                          }
                          return (
                            <div key={key}>
                              <strong>{label}</strong> · Checked{" "}
                              <time dateTime={source.retrieved_at}>
                                {refreshTime(source.retrieved_at)}
                              </time>
                              {source.last_change_observed_at ? (
                                <>
                                  {" "}
                                  · Changed{" "}
                                  <time dateTime={source.last_change_observed_at}>
                                    {refreshTime(source.last_change_observed_at)}
                                  </time>
                                </>
                              ) : (
                                <>
                                  {" "}
                                  · No change seen since{" "}
                                  <time dateTime={source.tracking_started_at}>
                                    {refreshTime(source.tracking_started_at)}
                                  </time>
                                </>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </details>
                  </div>
                )}
              </div>
            </div>

            {!selectedEntryId && (
              <div className="loading">
                Choose a pool entry to see its recommended pick and alternatives.
              </div>
            )}
            {selectedEntryId && !entry && !entryError && (
              <div className="loading">Loading entry picks…</div>
            )}
            {selectedEntryId && entry && linkedEntryId && !linkedEntry && !linkedEntryError && (
              <div className="loading">Loading linked entry picks…</div>
            )}
            {selectedEntryId &&
              entry &&
              (!linkedEntryId || linkedEntry) &&
              !activeModel &&
              !poolModelError && (
                <div className="loading">
                  {poolModelPending ?? "Comparing picks with the rest of the pool…"}
                </div>
              )}
            {poolModelError && (
              <div className="error" role="alert">
                Pool-aware estimate unavailable: {poolModelError}
              </div>
            )}
            {poolModel && preferredPick && !chosenCandidate && (
              <div className="status-warning" role="status">
                Your selected pick is not available in the remaining games. Showing the best
                eligible option.
              </div>
            )}
            {activeModel &&
              Object.values(activeModel.sources).some((source) => source?.may_be_stale) && (
                <div className="status-warning" role="status">
                  Data may be stale: a refresh is overdue or failed. The affected source is marked
                  above.
                </div>
              )}
            {activeModel && activeModel.known_picks_applied.length > 0 && (
              <div className="known-picks-status" role="status">
                Including {activeModel.known_picks_applied.length} known{" "}
                {activeModel.known_picks_applied.length === 1 ? "rival pick" : "rival picks"} not
                yet in the sheet.
              </div>
            )}
            {activeModel?.rival_pick_model.mode === "baseline" && (
              <div className="status-warning" role="status">
                {activeModel.historical_odds_coverage.eligible_games === 0
                  ? "No games have kicked off yet; rival picks use the baseline strategy."
                  : activeModel.historical_odds_coverage.complete_games === 0
                    ? "Kalshi returned no usable pre-kickoff odds for the kicked-off games; rival picks use the baseline strategy."
                    : "Historical odds have not produced enough complete-week pick observations; rival picks use the baseline strategy."}
              </div>
            )}
            {linkedModel &&
              linkedTop &&
              linkedPreview &&
              linkedRecommendation &&
              entry &&
              linkedEntry && (
                <>
                  <section className="pool-outlook" aria-labelledby="linked-outlook-heading">
                    <div className="pool-outlook-heading">
                      <div>
                        <h3 id="linked-outlook-heading">
                          {linkedPreview === linkedRecommendation
                            ? linkedHasLockedPick
                              ? "Recommended pick for open entry"
                              : "Recommended picks together"
                            : linkedHasLockedPick
                              ? "Preview pick for open entry"
                              : "Preview pair"}
                        </h3>
                        <p>
                          {linkedModel.tie_break_reason
                            ? "Close EV call"
                            : "Highest estimated combined value"}
                        </p>
                      </div>
                      {linkedPreview !== linkedRecommendation && (
                        <button
                          className="recommendation-toggle"
                          type="button"
                          onClick={() => setPreviewPair(null)}
                        >
                          Show recommendation
                        </button>
                      )}
                    </div>
                    <div className="linked-picks">
                      {linkedPreview.picks.map((pick, index) => {
                        const result = linkedSheetPicks?.[index]?.result;
                        const finalResult = result && result !== "pending" ? result : null;
                        return (
                          <div
                            className="decision-pick"
                            key={linkedModel.controlled_entry_ids[index]}
                            style={teamStyle(pick.team)}
                          >
                            <div className="decision-team">
                              <TeamLogo code={pick.team} />
                              <div>
                                <span className="decision-kicker">
                                  {index === 0 ? entry.display_name : linkedEntry.display_name} ·
                                  Week {linkedModel.week}
                                  {linkedModel.locked_entry_ids.includes(
                                    linkedModel.controlled_entry_ids[index],
                                  )
                                    ? " · Locked pick"
                                    : ""}
                                </span>
                                <strong>{teamName(pick.team)}</strong>
                                <MatchupDetails
                                  matchup={linkedModel.current_week_matchups[pick.team] ?? null}
                                />
                              </div>
                            </div>
                            <div className={`linked-win tone-${weeklyTone(pick.win_probability)}`}>
                              <strong>
                                {finalResult
                                  ? poolPickStatusLabel(finalResult)
                                  : percent(pick.win_probability)}
                              </strong>
                              <span>{finalResult ? "final result" : "win this week"}</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <div className="linked-metrics">
                      <div
                        className={`tone-${linkedPreview.decision.expected_net_from_now >= 0 ? "good" : "poor"}`}
                      >
                        <strong>
                          {roundedDollars(linkedPreview.decision.expected_net_from_now)}
                        </strong>
                        <span>combined pool EV</span>
                      </div>
                      <div
                        className={`tone-${weeklyTone(linkedPreview.decision.at_least_one_survives_current_week ?? 0)}`}
                      >
                        <strong>
                          {percent(linkedPreview.decision.at_least_one_survives_current_week ?? 0)}
                        </strong>
                        <span>at least one survives this week</span>
                      </div>
                      <div
                        className={`tone-${equityTone(
                          linkedPreview.decision.win_equity,
                          Math.max(
                            0,
                            ...linkedModel.candidates.map(
                              (candidate) => candidate.decision.win_equity,
                            ),
                          ),
                        )}`}
                      >
                        <strong>{percent(linkedPreview.decision.win_equity, 2)}</strong>
                        <span>combined pool win equity</span>
                      </div>
                    </div>
                    <p className="pool-outlook-note">
                      {linkedModel.entries_considered} entries modeled ·{" "}
                      {linkedModel.unsubmitted_current_picks} other picks not recorded ·{" "}
                      {linkedModel.candidate_scope === "refined"
                        ? `${linkedModel.screened_candidates} pick ${linkedModel.screened_candidates === 1 ? "combination" : "combinations"} screened; ${linkedModel.candidates.length} rerun with ${linkedModel.samples_per_scenario.toLocaleString()} samples each`
                        : `${linkedModel.samples_per_scenario.toLocaleString()} samples per pick combination`}
                    </p>
                    {linkedModel.refinement_truncated && (
                      <p className="pool-outlook-note">
                        More pairs were statistically plausible than the refinement limit; this
                        ranking is incomplete.
                      </p>
                    )}
                    {linkedPreview === linkedRecommendation && linkedModel.tie_break_reason && (
                      <p className="pool-outlook-note">
                        {linkedModel.tie_break_reason}. {linkedModel.near_tied_pairs.length} pick
                        pairs have roughly equal estimated EV.
                      </p>
                    )}
                    <SensitivityNotice state={sensitivityState} />
                    {linkedPreview.picks[0].game_id === linkedPreview.picks[1].game_id &&
                      linkedPreview.picks[0].team !== linkedPreview.picks[1].team && (
                        <p className="pool-outlook-note">
                          These picks cover opposite sides of one game. Exactly one entry survives
                          unless the game ties.
                        </p>
                      )}
                    {linkedSheetPicks?.some(Boolean) && (
                      <p className="pool-outlook-note">
                        Sheet picks:{" "}
                        {linkedSheetPicks
                          .map((pick) => (pick ? teamName(pick.team) : "not recorded"))
                          .join(" · ")}
                        .
                      </p>
                    )}
                    <details className="pool-outlook-details">
                      <summary>How is this estimated?</summary>
                      <p>
                        Both picks share the same simulated game results and remaining field. Each
                        entry keeps its own used teams. Combined EV is expected household prize
                        minus future buybacks; estimated simulation error for this pair is about ±
                        {dollars(linkedPreview.decision.net_ev_standard_error)}.
                      </p>
                      <p>
                        Future weeks use a joint pick policy while both entries remain alive, then
                        the single-entry policy if one remains. After Week 18, multiple survivors
                        receive equal projected pot value; actual play can continue through the
                        playoffs.
                      </p>
                    </details>
                  </section>
                  <div className="alternates-panel">
                    <div className="alternates-heading">
                      <strong>
                        {linkedModel.candidate_scope === "refined"
                          ? "Refined contenders"
                          : linkedHasLockedPick
                            ? "Other picks for open entry"
                            : "Other pick pairs"}
                      </strong>
                      <span>Ranked by combined EV</span>
                    </div>
                    <div
                      className="alternates-list"
                      role="group"
                      aria-label={
                        linkedHasLockedPick ? "Open entry pick options" : "Linked entry pick pairs"
                      }
                    >
                      {linkedModel.candidates
                        .filter(
                          (candidate, rank) => rank < 12 || candidate === linkedRecommendation,
                        )
                        .map((candidate) => {
                          const key = candidate.picks.map((pick) => pick.team).join(",");
                          return (
                            <button
                              key={key}
                              className="linked-alternate"
                              type="button"
                              aria-pressed={candidate === linkedPreview}
                              onClick={() => setPreviewPair(key)}
                            >
                              <span className="alternate-rank">
                                {linkedModel.candidates.indexOf(candidate) + 1}
                              </span>
                              <span className="linked-alternate-picks">
                                {candidate.picks.map((pick) => (
                                  <span
                                    className="linked-alternate-pick"
                                    key={pick.team}
                                    style={teamStyle(pick.team)}
                                  >
                                    <TeamLogo code={pick.team} />
                                    <span className="linked-alternate-team">
                                      <strong>{teamName(pick.team)}</strong>
                                      <MatchupDetails
                                        matchup={
                                          linkedModel.current_week_matchups[pick.team] ?? null
                                        }
                                      />
                                    </span>
                                    <small className={`tone-${weeklyTone(pick.win_probability)}`}>
                                      {percent(pick.win_probability, 0)}
                                    </small>
                                  </span>
                                ))}
                              </span>
                              <span
                                className={`linked-alternate-survival tone-${weeklyTone(candidate.decision.at_least_one_survives_current_week ?? 0)}`}
                              >
                                {percent(
                                  candidate.decision.at_least_one_survives_current_week ?? 0,
                                  0,
                                )}{" "}
                                survive
                              </span>
                              <strong
                                className={`tone-${candidate.decision.expected_net_from_now >= 0 ? "good" : "poor"}`}
                              >
                                {roundedDollars(candidate.decision.expected_net_from_now)} EV
                              </strong>
                            </button>
                          );
                        })}
                    </div>
                  </div>
                  <p className="current-week-note">
                    The recommendation is recalculated when source data changes. Future picks will
                    be revisited each week.
                  </p>
                </>
              )}
            {poolModel && activeCandidate && poolTop && poolRecommendation && (
              <>
                <section className="pool-outlook" aria-labelledby="pool-outlook-heading">
                  <div className="pool-outlook-heading">
                    <div>
                      <h3 id="pool-outlook-heading">
                        {shouldSkipBuyback
                          ? "Recommended: skip buyback"
                          : activeCandidate.team === poolRecommendation.team
                            ? "Recommended pick"
                            : pickFromSheet
                              ? "Your sheet pick"
                              : "Preview pick"}
                      </h3>
                      <p>
                        {shouldSkipBuyback
                          ? "$0 remaining value if you stop now"
                          : activeCandidate.team !== poolRecommendation.team
                            ? `Model recommends ${teamName(poolRecommendation.team)}`
                            : poolModel.tie_break_reason
                              ? "Close EV call"
                              : "Highest estimated remaining value"}
                      </p>
                    </div>
                    {activeCandidate.team !== poolRecommendation.team && (
                      <button
                        className="recommendation-toggle"
                        type="button"
                        onClick={() => choosePick(poolRecommendation.team)}
                      >
                        {shouldSkipBuyback ? "Preview best buyback pick" : "Preview recommendation"}
                      </button>
                    )}
                  </div>
                  <div className="decision-pick" style={teamStyle(activeCandidate.team)}>
                    <div className="decision-team">
                      <TeamLogo code={activeCandidate.team} />
                      <div>
                        <span className="decision-kicker">
                          Week {poolModel.week}
                          {shouldSkipBuyback
                            ? " · If buying back"
                            : chosenCandidate
                              ? pickFromSheet
                                ? " · Sheet pick"
                                : " · Preview pick"
                              : ""}
                        </span>
                        <strong>{teamName(activeCandidate.team)}</strong>
                        <MatchupDetails
                          matchup={poolModel.current_week_matchups[activeCandidate.team] ?? null}
                        />
                      </div>
                    </div>
                    <div className="decision-metrics">
                      <div
                        className={`decision-metric tone-${activeCandidate.decision.expected_net_from_now >= 0 ? "good" : "poor"}`}
                      >
                        <strong>
                          {roundedDollars(activeCandidate.decision.expected_net_from_now)}
                        </strong>
                        <span>pool EV</span>
                      </div>
                      <div
                        className={`decision-metric tone-${weeklyTone(activeCandidate.win_probability)}`}
                      >
                        <strong>{percent(activeCandidate.win_probability)}</strong>
                        <span>win this week</span>
                      </div>
                    </div>
                  </div>
                  {shouldSkipBuyback && (
                    <p className="pool-outlook-error">
                      Every pick has nonpositive estimated value after the{" "}
                      {dollars(poolModel.buyback_cost)} buyback. Pick values here assume you buy
                      back.
                    </p>
                  )}
                  <p className="decision-reason">
                    {percent(activeCandidate.decision.win_equity, 2)} estimated pool win equity.
                    {activeCandidate.team === poolRecommendation.team
                      ? poolModel.tie_break_reason
                        ? ` ${poolModel.tie_break_reason}.`
                        : " Highest estimated value among eligible picks."
                      : nearTiedTeams.has(activeCandidate.team)
                        ? ` Roughly equal EV to ${teamName(poolRecommendation.team)}.`
                        : ` ${teamName(poolTop.team)} has a higher EV estimate by ${dollars(poolTop.decision.expected_net_from_now - activeCandidate.decision.expected_net_from_now)}.`}
                  </p>
                  {poolModel.near_tied_teams.length > 1 && (
                    <p className="pool-outlook-note">
                      Roughly equal EV:{" "}
                      {poolModel.near_tied_teams.slice(0, 4).map(teamName).join(", ")}
                      {poolModel.near_tied_teams.length > 4
                        ? `, and ${poolModel.near_tied_teams.length - 4} more`
                        : ""}
                      .
                    </p>
                  )}
                  {activeSurvivalPath && <ProjectedSurvivalPath plan={activeSurvivalPath} />}
                  <SensitivityNotice state={sensitivityState} />
                  <p className="pool-outlook-note">
                    {poolModel.entries_considered} entries modeled ·{" "}
                    {poolModel.unsubmitted_current_picks} picks not recorded ·{" "}
                    {poolModel.uncertain_participation} entries with uncertain status
                  </p>
                  <button
                    className="alternates-toggle"
                    type="button"
                    aria-expanded={showAlternates}
                    aria-controls="current-week-options"
                    onClick={() => setShowAlternates((open) => !open)}
                  >
                    {showAlternates ? "Hide alternatives" : "Compare alternatives"}
                  </button>
                  <details className="pool-outlook-details">
                    <summary>How is EV estimated?</summary>
                    <p>
                      For {activeCandidate.team}: expected prize{" "}
                      {dollars(activeCandidate.decision.expected_prize)} minus{" "}
                      {dollars(activeCandidate.decision.expected_rebuy_cost)} in expected remaining
                      buybacks = {dollars(activeCandidate.decision.expected_net_from_now)} EV.
                      Estimated pool win equity is {percent(activeCandidate.decision.win_equity, 2)}
                      . Based on {poolModel.samples_per_scenario.toLocaleString()} simulation
                      samples per pick; simulation error for EV is about ±
                      {dollars(activeCandidate.decision.net_ev_standard_error)} (one standard
                      error).
                    </p>
                    <p>
                      The pot starts at{" "}
                      {dollars(poolModel.starting_pot_from_entries_and_confirmed_buybacks)} from{" "}
                      {dollars(poolModel.entry_fee)} entries and confirmed buybacks. Rival buybacks
                      use a {percent(poolModel.estimated_optional_buyback_rate, 0)} estimated rate.
                      Future picks are planned under current forecasts and reconsidered as each week
                      arrives. Multiple survivors after Week 18 receive equal projected pot value in
                      the estimate; actual play continues through the playoffs.
                    </p>
                    {(poolModel.missing_historical_picks > 0 ||
                      poolModel.historical_conflicts > 0) && (
                      <p>
                        {poolModel.missing_historical_picks} missing historical picks and{" "}
                        {poolModel.historical_conflicts} conflicting historical records add
                        uncertainty.
                      </p>
                    )}
                  </details>
                </section>
                {showAlternates && (
                  <div className="alternates-panel" id="current-week-options">
                    <div className="alternates-heading">
                      <strong>Week {poolModel.week} options</strong>
                      <span>Ranked by estimated remaining EV</span>
                    </div>
                    <div
                      className="alternates-list"
                      role="group"
                      aria-label={`Week ${poolModel.week} pick options`}
                    >
                      {poolModel.candidates.map((candidate, rank) => (
                        <button
                          key={candidate.team}
                          type="button"
                          className="alternate-option"
                          style={teamStyle(candidate.team)}
                          aria-pressed={candidate.team === activeCandidate.team}
                          onClick={() => choosePick(candidate.team)}
                        >
                          <span className="alternate-rank">{rank + 1}</span>
                          <TeamLogo code={candidate.team} />
                          <span className="alternate-name">
                            <strong>{teamName(candidate.team)}</strong>
                            <MatchupDetails
                              matchup={poolModel.current_week_matchups[candidate.team] ?? null}
                            />
                            <span className="alternate-flags">
                              {candidate.team === poolRecommendation.team && (
                                <small>Recommended</small>
                              )}
                              {candidate.team !== poolRecommendation.team &&
                                nearTiedTeams.has(candidate.team) && <small>Close EV</small>}
                              {candidate.team === poolTop.team &&
                                candidate.team !== poolRecommendation.team && (
                                  <small>Highest EV</small>
                                )}
                              {candidate.team === preferredPick && (
                                <small>{pickFromSheet ? "Sheet pick" : "Preview"}</small>
                              )}
                            </span>
                          </span>
                          <span
                            className={`alternate-week tone-${weeklyTone(candidate.win_probability)}`}
                          >
                            <strong>{percent(candidate.win_probability)}</strong>
                            <small>win this week</small>
                            <small
                              className={`alternate-equity tone-${equityTone(candidate.decision.win_equity, bestEquity)}`}
                            >
                              {percent(candidate.decision.win_equity, 2)} pool equity
                            </small>
                          </span>
                          <span
                            className={`alternate-season tone-${candidate.decision.expected_net_from_now >= 0 ? "good" : "poor"}`}
                          >
                            <strong>
                              {roundedDollars(candidate.decision.expected_net_from_now)} EV
                            </strong>
                            <small>
                              {candidate.team === poolTop.team
                                ? "highest EV estimate"
                                : `${dollars(candidate.decision.expected_net_from_now - poolTop.decision.expected_net_from_now)} vs highest`}
                            </small>
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <p className="current-week-note">
                  Future weeks will be evaluated as the pool and game forecasts change.
                </p>
              </>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}

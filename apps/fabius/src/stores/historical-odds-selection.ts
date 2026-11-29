type OddsGame = { game_id: string; kickoff_at: string };

function gameKey(game: OddsGame): string {
  return `${game.kickoff_at}:${game.game_id}`;
}

/** Rotate through missing games so games without Kalshi markets cannot starve later weeks. */
export function nextHistoricalOddsBatch<T extends OddsGame>(
  games: ReadonlyArray<T>,
  after: string | null,
  limit: number,
) {
  if (!games.length) {
    return { games: [], cursor: after };
  }
  const sorted = [...games].sort((left, right) => gameKey(left).localeCompare(gameKey(right)));
  const next = after === null ? 0 : sorted.findIndex((game) => gameKey(game) > after);
  const start = next < 0 ? 0 : next;
  const selected = Array.from(
    { length: Math.min(limit, sorted.length) },
    (_, index) => sorted[(start + index) % sorted.length],
  );
  const last = selected.at(-1);
  return { games: selected, cursor: last ? gameKey(last) : after };
}

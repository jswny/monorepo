const MIN_ALARM_DELAY_MS = 1000;

export function refreshInterval(raw: string | undefined, fallbackMs: number): number {
  const configured = Number(raw);
  return Number.isFinite(configured) && configured >= MIN_ALARM_DELAY_MS ? configured : fallbackMs;
}

/** Resume the interval from the last fetch, or the retry from the last failure. */
export function nextRefreshAt(
  retrievedAt: string,
  lastFailure: string | null,
  refreshMs: number,
  retryMs: number,
  now = Date.now(),
): number {
  const due = lastFailure ? Date.parse(lastFailure) + retryMs : Date.parse(retrievedAt) + refreshMs;
  return Number.isFinite(due) ? Math.max(now + MIN_ALARM_DELAY_MS, due) : now + MIN_ALARM_DELAY_MS;
}

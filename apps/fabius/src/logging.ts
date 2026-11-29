export function logInfo(message: string, context: Record<string, string | number | boolean>) {
  // oxlint-disable-next-line eslint/no-console -- Workers Logs collects structured analysis events.
  console.info(message, context);
}

export function logError(message: string, error?: unknown) {
  // oxlint-disable-next-line eslint/no-console -- Workers Logs records failed background work and requests.
  console.error(message, error ?? "");
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

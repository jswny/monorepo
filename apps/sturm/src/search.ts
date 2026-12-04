import { Clock, Effect, Result, Schema } from "effect";
import { logInfo, logWarn } from "./logging";
import { requestProviderJson } from "./provider-http";

export type SearchEnv = {
  EXA_API_KEY?: string;
  KAGI_API_KEY?: string;
};

export type SearchResult = {
  title: string;
  url: string;
  highlights: Array<string>;
  published_at_utc?: string;
};

export type SearchResponse = {
  query: string;
  results: Array<SearchResult>;
  retrieved_at_utc: string;
  notices?: Array<string>;
  error?: string;
};

export type UrlSummaryResponse = {
  url: string;
  summary?: string;
  error?: string;
};

const kagiSummaryResponse = Schema.Struct({
  data: Schema.optionalKey(Schema.Struct({ output: Schema.optionalKey(Schema.String) })),
});

const EXA_SEARCH_URL = "https://api.exa.ai/search";
const KAGI_SUMMARIZE_URL = "https://kagi.com/api/v0/summarize";
const SEARCH_RESULT_COUNT = 6;
const SEARCH_HIGHLIGHT_MAX_CHARACTERS = 20_000;
const requestBudget = { timeoutMs: 30_000, maxBytes: 2 * 1024 * 1024 };

const exaResult = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  highlights: Schema.optionalKey(Schema.Unknown),
  publishedDate: Schema.optionalKey(Schema.Unknown),
});
const exaSearchResponse = Schema.Struct({
  results: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  requestId: Schema.optionalKey(Schema.String),
  costDollars: Schema.optionalKey(Schema.Struct({ total: Schema.optionalKey(Schema.Finite) })),
  notices: Schema.optionalKey(
    Schema.Array(Schema.NullOr(Schema.Struct({ message: Schema.optionalKey(Schema.String) }))),
  ),
});
type ExaSearchResponse = typeof exaSearchResponse.Type;

function normalizePublishedDate(value: unknown) {
  if (typeof value !== "string") {
    return undefined;
  }

  const timestamp = new Date(value);

  return Number.isNaN(timestamp.getTime()) ? undefined : timestamp.toISOString();
}

function normalizeSearchResults(results: ExaSearchResponse["results"]) {
  let remainingCharacters = SEARCH_HIGHLIGHT_MAX_CHARACTERS;

  return (results ?? []).slice(0, SEARCH_RESULT_COUNT).flatMap((value) => {
    const parsed = Schema.decodeUnknownResult(exaResult)(value);
    if (Result.isFailure(parsed)) {
      return [];
    }
    const item = parsed.success;

    const highlights: Array<string> = [];

    if (Array.isArray(item.highlights)) {
      for (const value of item.highlights) {
        if (typeof value !== "string") {
          continue;
        }

        const highlight = value.trim();

        if (!highlight || highlight.length > remainingCharacters) {
          continue;
        }

        highlights.push(highlight);
        remainingCharacters -= highlight.length;
      }
    }

    return [
      {
        title: item.title,
        url: item.url,
        highlights,
        published_at_utc: normalizePublishedDate(item.publishedDate),
      },
    ];
  });
}

export const searchWeb = Effect.fn("searchWeb")(function* (
  env: SearchEnv,
  query: string,
  domains?: ReadonlyArray<string>,
): Effect.fn.Return<SearchResponse> {
  const retrieved_at_utc = new Date(yield* Clock.currentTimeMillis).toISOString();
  const failure = (error: string): SearchResponse => ({
    query,
    results: [],
    retrieved_at_utc,
    error,
  });
  const apiKey = env.EXA_API_KEY?.trim();
  const context = { provider: "exa", endpoint: "search" };

  if (!apiKey) {
    logWarn("Exa search skipped because API key is not configured", context);
    return failure("EXA_API_KEY is not configured.");
  }

  const request = {
    query,
    type: "auto",
    numResults: SEARCH_RESULT_COUNT,
    contents: { highlights: true },
  };
  const result = yield* Effect.result(
    requestProviderJson(
      EXA_SEARCH_URL,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "x-api-key": apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(domains?.length ? { ...request, includeDomains: domains } : request),
      },
      exaSearchResponse,
      requestBudget,
    ),
  );

  if (Result.isFailure(result)) {
    const error = result.failure;
    logWarn("Exa search failed", {
      ...context,
      errorType: error._tag,
      status: error._tag === "ProviderStatusError" ? error.status : undefined,
    });
    switch (error._tag) {
      case "ProviderStatusError":
        return failure(`Exa search failed with ${error.status} ${error.statusText}.`);
      case "ProviderResponseError":
        return failure("Exa search returned an invalid response.");
      case "TimeoutError":
        return failure("Exa search timed out.");
      case "ProviderTransportError":
        return failure("Exa search request failed.");
    }
  }

  const payload = result.success;
  if (!payload.results) {
    logWarn("Exa search returned no results array", { ...context, requestId: payload.requestId });
    return failure("Exa search returned an unexpected response.");
  }
  const results = normalizeSearchResults(payload.results);
  logInfo("Exa search completed", {
    ...context,
    requestId: payload.requestId,
    resultCount: results.length,
    costDollars: payload.costDollars?.total,
  });
  return {
    query,
    results,
    retrieved_at_utc,
    notices: payload.notices?.flatMap((notice) =>
      notice?.message === undefined ? [] : [notice.message],
    ),
  };
});

export const summarizeUrl = Effect.fn("summarizeUrl")(function* (
  env: SearchEnv,
  url: string,
): Effect.fn.Return<UrlSummaryResponse> {
  const apiKey = env.KAGI_API_KEY?.trim();
  const context = { provider: "kagi", endpoint: "summarize" };

  if (!apiKey) {
    logWarn("Kagi summarize skipped because API key is not configured", context);
    return { url, error: "KAGI_API_KEY is not configured." };
  }

  const result = yield* Effect.result(
    requestProviderJson(
      KAGI_SUMMARIZE_URL,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bot ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url }),
      },
      kagiSummaryResponse,
      requestBudget,
    ),
  );

  if (Result.isFailure(result)) {
    const error = result.failure;
    logWarn("Kagi summarize failed", {
      ...context,
      errorType: error._tag,
      status: error._tag === "ProviderStatusError" ? error.status : undefined,
    });
    switch (error._tag) {
      case "ProviderStatusError":
        return { url, error: `Kagi summarize failed with ${error.status} ${error.statusText}.` };
      case "ProviderResponseError":
        return { url, error: "Kagi summarize returned an invalid response." };
      case "TimeoutError":
        return { url, error: "Kagi summarize timed out." };
      case "ProviderTransportError":
        return { url, error: "Kagi summarize request failed." };
    }
  }

  return { url, summary: result.success.data?.output };
});

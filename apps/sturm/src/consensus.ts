import { Clock, Effect, Result, Schema } from "effect";
import { logInfo, logWarn } from "./logging";
import { requestProviderJson } from "./provider-http";

export const CONSENSUS_QUERY_MAX_LENGTH = 500;
export const CONSENSUS_RESULT_COUNT = 5;

export type ConsensusEnv = Partial<Pick<Env, "CONSENSUS_API_KEY">>;

export type ConsensusSearchResponse = {
  ok: boolean;
  query: string;
  retrieved_at_utc: string;
  results: Array<{
    title: string;
    url: string;
    author?: string;
    year?: number;
    journal?: string;
    takeaway?: string;
    abstract?: string;
  }>;
  notices?: Array<string>;
  retryAfterSeconds?: number;
  error?: string;
};

const providerResponseSchema = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      url: Schema.String.check(
        Schema.makeFilter((value) => URL.canParse(value) || "Expected a valid URL"),
      ),
      authors: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
      publish_year: Schema.optionalKey(Schema.NullOr(Schema.Int)),
      journal_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
      takeaway: Schema.optionalKey(Schema.NullOr(Schema.String)),
      abstract: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});

const CONSENSUS_SEARCH_URL = "https://api.consensus.app/v1/search";
const REQUEST_TIMEOUT_MS = 30_000;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const EVIDENCE_MAX_CHARACTERS = 40_000;

export const searchConsensus = Effect.fn("searchConsensus")(function* (
  env: ConsensusEnv,
  query: string,
): Effect.fn.Return<ConsensusSearchResponse> {
  const now = yield* Clock.currentTimeMillis;
  const retrieved_at_utc = new Date(now).toISOString();

  const failure = (error: string): ConsensusSearchResponse => ({
    ok: false,
    query,
    retrieved_at_utc,
    results: [],
    error,
  });

  const apiKey = env.CONSENSUS_API_KEY?.trim();

  if (!apiKey) {
    return failure("CONSENSUS_API_KEY is not configured.");
  }

  const url = new URL(CONSENSUS_SEARCH_URL);
  url.searchParams.set("query", query);
  url.searchParams.set("page", "0");
  url.searchParams.set("page_size", String(CONSENSUS_RESULT_COUNT));
  url.searchParams.set("exclude_preprints", "true");
  url.searchParams.set("include_full_text_chunks", "false");

  const result = yield* Effect.result(
    requestProviderJson(
      url,
      { headers: { Accept: "application/json", "x-api-key": apiKey } },
      providerResponseSchema,
      { timeoutMs: REQUEST_TIMEOUT_MS, maxBytes: RESPONSE_MAX_BYTES },
    ),
  );

  if (Result.isFailure(result)) {
    const error = result.failure;
    logWarn("Consensus search failed", {
      provider: "consensus",
      endpoint: "search",
      errorType: error._tag,
      status: error._tag === "ProviderStatusError" ? error.status : undefined,
    });
    switch (error._tag) {
      case "ProviderStatusError":
        return {
          ...failure(describeSearchError(error.status)),
          retryAfterSeconds: parseRetryAfter(error.retryAfter, now),
        };
      case "ProviderResponseError":
        return failure("Consensus search returned an unexpected response.");
      case "TimeoutError":
        return failure("Consensus search timed out.");
      case "ProviderTransportError":
        return failure("Consensus search could not complete. Try again later.");
    }
  }

  let remainingCharacters = EVIDENCE_MAX_CHARACTERS;
  let evidenceTruncated = false;

  const boundEvidence = (text: string | null | undefined) => {
    if (!text) {
      return undefined;
    }

    const excerpt = text.slice(0, remainingCharacters);
    remainingCharacters -= excerpt.length;

    if (excerpt.length < text.length) {
      evidenceTruncated = true;
    }

    return excerpt || undefined;
  };

  const results = result.success.results.slice(0, CONSENSUS_RESULT_COUNT).map((paper) => ({
    title: paper.title,
    url: paper.url,
    author: paper.authors?.[0],
    year: paper.publish_year ?? undefined,
    journal: paper.journal_name ?? undefined,
    takeaway: boundEvidence(paper.takeaway),
    abstract: boundEvidence(paper.abstract),
  }));

  logInfo("Consensus search completed", {
    provider: "consensus",
    endpoint: "search",
    resultCount: results.length,
  });

  return {
    ok: true,
    query,
    retrieved_at_utc,
    results,
    notices: evidenceTruncated
      ? [
          "Paper evidence was truncated to fit the response budget. Narrow the query for more detail.",
        ]
      : undefined,
  };
});

function describeSearchError(status: number) {
  switch (status) {
    case 401:
      return "Consensus rejected the API key. Check CONSENSUS_API_KEY.";
    case 402:
      return "Consensus billing needs attention before searches can continue.";
    case 403:
      return "Consensus denied this search. Check the account's API access and plan permissions.";
    case 429:
      return "Consensus search is rate limited or the account's monthly allowance is exhausted. Respect retryAfterSeconds when present; do not repeatedly retry an exhausted allowance.";
    default:
      return `Consensus search failed with HTTP ${status}.`;
  }
}

function parseRetryAfter(value: string | null, now: number) {
  if (!value) {
    return undefined;
  }
  const seconds = Number(value);

  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds;
  }
  const timestamp = Date.parse(value);

  return Number.isNaN(timestamp) ? undefined : Math.max(0, Math.ceil((timestamp - now) / 1000));
}

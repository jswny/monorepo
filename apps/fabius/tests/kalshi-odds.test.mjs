import assert from "node:assert/strict";
import test from "node:test";
import { constants, generateKeyPairSync, verify } from "node:crypto";
import { kalshiSigner } from "../src/data/kalshi-auth.ts";
import {
  fetchHistoricalOdds,
  matchesKalshiGame,
  streamHistoricalOdds,
} from "../src/data/kalshi-odds.ts";

const malformedHistoricalFetch = async (url) => {
  if (url.includes("/events?")) {
    return json({ events: [{ event_ticker: eventTicker, markets: [] }], cursor: "" });
  }
  if (url.includes("/historical/markets?")) {
    return json({
      markets: tickers.map((ticker) => ({ ticker })),
      cursor: "",
    });
  }
  if (url.includes(`${tickers[0]}/candlesticks?`)) {
    return json({}, { status: 404 });
  }
  if (url.includes(`${tickers[1]}/candlesticks?`)) {
    return json({ candlesticks: [archivedCandle(kickoff - 60, "0.28", "0.30")] });
  }
  throw new Error(`Unexpected URL ${url}`);
};

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const credentials = {
  apiKeyId: "test-key-id",
  privateKeyPem: privateKey
    .export({
      type: "pkcs1",
      format: "pem",
    })
    .toString(),
};

const game = {
  game_id: "2026_01_CAR_JAX",
  espn_id: "one",
  week: 1,
  kickoff_at: "2026-09-11T00:20:00.000Z",
  kickoff_confirmed: true,
  home_team: "JAX",
  away_team: "CAR",
  neutral_site: false,
  status: "final",
  outcome: "home",
};
const eventTicker = "KXNFLGAME-26SEP10JACCAR";
const tickers = [`${eventTicker}-JAC`, `${eventTicker}-CAR`];
const candle = (end, bid, ask) => ({
  end_period_ts: end,
  yes_bid: { close_dollars: bid },
  yes_ask: { close_dollars: ask },
});
const archivedCandle = (end, bid, ask) => ({
  end_period_ts: end,
  yes_bid: { close: bid },
  yes_ask: { close: ask },
});
const kickoff = Date.parse(game.kickoff_at) / 1000;
const json = (value, init) => Response.json(value, init);

void test("Kalshi event matching converts source codes and uses the New York kickoff date", () => {
  assert.equal(matchesKalshiGame(eventTicker, game), true);
  assert.equal(matchesKalshiGame("KXNFLGAME-26SEP11JACCAR", game), false);
  assert.equal(matchesKalshiGame("KXNFLGAME-26SEP10JACNYG", game), false);
});

void test("Kalshi requests require credentials and sign the path without query parameters", async () => {
  await assert.rejects(
    fetchHistoricalOdds([game], 2026, { apiKeyId: "", privateKeyPem: "" }, async () => {
      throw new Error("Should not make an unauthenticated request");
    }),
    /Kalshi API key ID and private key are required/,
  );
  const headers = await (
    await kalshiSigner(credentials)
  )("/trade-api/v2/events?series_ticker=KXNFLGAME");
  assert.equal(headers.get("KALSHI-ACCESS-KEY"), credentials.apiKeyId);
  const message = Buffer.from(`${headers.get("KALSHI-ACCESS-TIMESTAMP")}GET/trade-api/v2/events`);
  assert.equal(
    verify(
      "sha256",
      message,
      {
        key: publicKey,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
      },
      Buffer.from(headers.get("KALSHI-ACCESS-SIGNATURE"), "base64"),
    ),
    true,
  );
});

void test("live candles save the final pre-kickoff bid and ask for both team markets", async () => {
  const requests = [];
  const fakeFetch = async (url, init) => {
    requests.push({ url: new URL(url), at: Date.now(), headers: init.headers });
    if (url.includes("/events?")) {
      return json({
        events: [{ event_ticker: eventTicker, markets: tickers.map((ticker) => ({ ticker })) }],
        cursor: "",
      });
    }
    if (url.includes("/markets/candlesticks?")) {
      return json({
        markets: [
          {
            market_ticker: tickers[0],
            candlesticks: [
              candle(kickoff - 60, "0.70", "0.72"),
              candle(kickoff + 60, "0.99", "1.00"),
            ],
          },
          { market_ticker: tickers[1], candlesticks: [candle(kickoff - 60, "0.28", "0.30")] },
        ],
      });
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  const quotes = await fetchHistoricalOdds([game], 2026, credentials, fakeFetch);
  assert.equal(requests.length, 2);
  assert.ok(requests[1].at - requests[0].at >= 225);
  assert.equal(requests[1].url.searchParams.get("end_ts"), String(kickoff - 1));
  for (const request of requests) {
    const headers = request.headers;
    assert.equal(headers.get("KALSHI-ACCESS-KEY"), credentials.apiKeyId);
    const message = Buffer.from(
      `${headers.get("KALSHI-ACCESS-TIMESTAMP")}GET${request.url.pathname}`,
    );
    assert.equal(
      verify(
        "sha256",
        message,
        {
          key: publicKey,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        },
        Buffer.from(headers.get("KALSHI-ACCESS-SIGNATURE"), "base64"),
      ),
      true,
    );
  }
  assert.deepEqual(
    quotes.map((quote) => [quote.team, quote.bid, quote.ask]),
    [
      ["JAX", 0.7, 0.72],
      ["CAR", 0.28, 0.3],
    ],
  );
  assert.ok(Math.abs(quotes[0].midpoint - 0.71) < 1e-12);
  assert.ok(Math.abs(quotes[1].midpoint - 0.29) < 1e-12);
  assert.equal(quotes[0].quoted_at, "2026-09-11T00:19:00.000Z");
});

void test("Kalshi 429 responses are retried with backoff", async () => {
  let eventAttempts = 0;
  const fakeFetch = async (url) => {
    if (url.includes("/events?")) {
      eventAttempts++;
      if (eventAttempts === 1) {
        return json({ error: "too many requests" }, { status: 429 });
      }
      return json({
        events: [{ event_ticker: eventTicker, markets: tickers.map((ticker) => ({ ticker })) }],
        cursor: "",
      });
    }
    if (url.includes("/markets/candlesticks?")) {
      return json({
        markets: tickers.map((ticker) => ({
          market_ticker: ticker,
          candlesticks: [candle(kickoff - 60, "0.40", "0.42")],
        })),
      });
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  const quotes = await fetchHistoricalOdds([game], 2026, credentials, fakeFetch);
  assert.equal(eventAttempts, 2);
  assert.equal(quotes.length, 2);
});

void test("a successful Kalshi lookup with no NFL game market returns no quotes", async () => {
  let requests = 0;
  const quotes = await fetchHistoricalOdds([game], 2026, credentials, async (url) => {
    assert.match(url, /\/events\?/);
    requests++;
    return json({ events: [], cursor: "" });
  });
  assert.deepEqual(quotes, []);
  assert.equal(requests, 1);
});

void test("completed quotes can be checkpointed before a later Kalshi request fails", async () => {
  const laterGame = {
    ...game,
    game_id: "2026_02_CAR_JAX",
    week: 2,
    kickoff_at: "2026-09-18T00:20:00.000Z",
  };
  const laterTicker = "KXNFLGAME-26SEP17JACCAR";
  const fakeFetch = async (url) => {
    if (url.includes("/events?")) {
      return json({
        events: [eventTicker, laterTicker].map((ticker) => ({
          event_ticker: ticker,
          markets: [`${ticker}-JAC`, `${ticker}-CAR`].map((market) => ({ ticker: market })),
        })),
        cursor: "",
      });
    }
    if (url.includes("/markets/candlesticks?")) {
      const request = new URL(url);
      if (request.searchParams.get("end_ts") === String(kickoff - 1)) {
        return json({
          markets: tickers.map((ticker) => ({
            market_ticker: ticker,
            candlesticks: [candle(kickoff - 60, "0.40", "0.42")],
          })),
        });
      }
      return json({ error: "too many requests" }, { status: 429 });
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  const checkpointed = [];
  await assert.rejects(async () => {
    for await (const batch of streamHistoricalOdds(
      [game, laterGame],
      2026,
      credentials,
      fakeFetch,
    )) {
      checkpointed.push(...batch);
    }
  }, /Kalshi \/markets\/candlesticks returned 429/);
  assert.deepEqual(
    checkpointed.map((quote) => quote.game_id),
    [game.game_id, game.game_id],
  );
});

void test("archived markets use the historical candle endpoint when event nesting is empty", async () => {
  const requests = [];
  const fakeFetch = async (url) => {
    requests.push(new URL(url).pathname);
    if (url.includes("/events?")) {
      return json({ events: [{ event_ticker: eventTicker, markets: [] }], cursor: "" });
    }
    if (url.includes("/historical/markets?")) {
      return json({
        markets: tickers.map((ticker) => ({ ticker })),
        cursor: "",
      });
    }
    if (url.includes("/historical/markets/") && url.includes("/candlesticks?")) {
      return json({ candlesticks: [archivedCandle(kickoff - 60, "0.40", "0.42")] });
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  const quotes = await fetchHistoricalOdds([game], 2026, credentials, fakeFetch);
  assert.deepEqual(
    quotes.map((quote) => [quote.team, quote.bid, quote.ask]),
    [
      ["JAX", 0.4, 0.42],
      ["CAR", 0.4, 0.42],
    ],
  );
  assert.equal(
    requests.filter(
      (path) => path.includes("/historical/markets/") && path.endsWith("/candlesticks"),
    ).length,
    2,
  );
});

void test("one archived market failure does not discard the other team quote", async () => {
  const checkpointed = [];
  await assert.rejects(async () => {
    for await (const batch of streamHistoricalOdds(
      [game],
      2026,
      credentials,
      malformedHistoricalFetch,
    )) {
      checkpointed.push(...batch);
    }
  }, /returned 404/);
  assert.deepEqual(
    checkpointed.map((quote) => quote.team),
    ["CAR"],
  );
});

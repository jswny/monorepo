import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { platform } from "../src/platform";
import { ProviderFetch, requestProviderJson } from "../src/provider-http";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { searchWeb } from "../src/search";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("web search", () => {
  it("returns Exa source excerpts for the model without generating an answer", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({
        requestId: "exa-request-1",
        results: Array.from({ length: 7 }, (_, index) => ({
          title: `Source ${index + 1}`,
          url: `https://example.com/${index + 1}`,
          highlights: [`Relevant passage ${index + 1}`],
          publishedDate: "2026-10-20T12:00:00Z",
        })),
        notices: [{ message: "A source filter was relaxed." }],
        costDollars: { total: 0.007 },
      }),
    );

    vi.stubGlobal("fetch", fetchMock);

    const output = await Effect.runPromise(
      searchWeb({ EXA_API_KEY: "test-key" }, "Cloudflare Workers release", [
        "developers.cloudflare.com",
      ]),
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.exa.ai/search");
    expect(init?.headers).toMatchObject({ "x-api-key": "test-key" });
    expect(JSON.parse(String(init?.body))).toEqual({
      query: "Cloudflare Workers release",
      type: "auto",
      numResults: 6,
      contents: { highlights: true },
      includeDomains: ["developers.cloudflare.com"],
    });
    expect(output.results).toHaveLength(6);
    expect(output.results[0]).toEqual({
      title: "Source 1",
      url: "https://example.com/1",
      highlights: ["Relevant passage 1"],
      published_at_utc: "2026-10-20T12:00:00.000Z",
    });
    expect(output.notices).toEqual(["A source filter was relaxed."]);
    expect(output).not.toHaveProperty("answer");
    expect(output.retrieved_at_utc).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  });

  it("reports a missing Exa key without calling search", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const output = await Effect.runPromise(searchWeb({}, "example"));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(output).toMatchObject({
      query: "example",
      results: [],
      error: "EXA_API_KEY is not configured.",
    });
  });
});

describe("provider HTTP requests", () => {
  const request = requestProviderJson(
    "https://example.com",
    {},
    Schema.Struct({
      value: Schema.String,
    }),
    { timeoutMs: 100, maxBytes: 1024 },
  );

  it("interrupts and cancels an in-progress response body at the request deadline", async () => {
    const reading = Promise.withResolvers<void>();
    const cancel = vi.fn();
    const mockFetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull() {
              reading.resolve();
            },
            cancel,
          },
          { highWaterMark: 0 },
        ),
      );

    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* request.pipe(
          Effect.flip,
          Effect.provideService(ProviderFetch, mockFetch),
          Effect.forkChild,
        );
        yield* platform(() => reading.promise);
        yield* TestClock.adjust(100);
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(failure).toMatchObject({ _tag: "TimeoutError" });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("forwards caller cancellation while waiting for response headers", async () => {
    const started = Promise.withResolvers<void>();
    const canceled = Promise.withResolvers<void>();
    const mockFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener(
          "abort",
          () => {
            canceled.resolve();
            reject(new Error("Request canceled"));
          },
          { once: true },
        );
        started.resolve();
      });
    const controller = new AbortController();
    const result = Effect.runPromiseExit(
      request.pipe(Effect.provideService(ProviderFetch, mockFetch)),
      { signal: controller.signal },
    );
    await started.promise;
    controller.abort();

    await canceled.promise;
    expect(await result).toMatchObject({ _tag: "Failure" });
  });

  it("retains Retry-After without reading an unsuccessful response body", async () => {
    const cancel = vi.fn();
    const mockFetch = async () =>
      new Response(new ReadableStream({ cancel }), {
        status: 429,
        headers: { "retry-after": "12" },
      });

    const failure = await Effect.runPromise(
      request.pipe(Effect.provideService(ProviderFetch, mockFetch), Effect.flip),
    );

    expect(failure).toMatchObject({ _tag: "ProviderStatusError", status: 429, retryAfter: "12" });
    expect(cancel).toHaveBeenCalledOnce();
  });
});

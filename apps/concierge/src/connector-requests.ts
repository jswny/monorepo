import type { ConnectorImage } from "./connector-images";
import { z } from "zod";
import { apiScalarSchema } from "./connector-inputs";
import type { HttpMethod, QueryValue } from "./connector-inputs";
import { parseJson } from "./json";
import type { JsonValue } from "./json";
import {
  RESPONSE_TYPES,
  parseMediaType,
  responseAccept,
  responseTypeFor,
  supportedResponseTypes,
} from "./response-formats";
import type { ResponseFormat, JsonResponseFormat } from "./response-formats";

export type { QueryValue } from "./connector-inputs";

export type ApiPayload = JsonValue | ConnectorImage;

type ErrorCategory =
  | "authentication"
  | "permission"
  | "configuration"
  | "rate_limited"
  | "http"
  | "network"
  | "timeout"
  | "invalid_response"
  | "unsupported_response"
  | "response_too_large"
  | "busy";

type Outcome = "not_started" | "rejected" | "unknown" | "succeeded";

type FailureDetails = {
  category: ErrorCategory;
  message: string;
  retryable?: boolean;
  safeToReplay?: boolean;
  status?: number;
  code?: string;
  requestId?: string;
  retryAfterMs?: number;
  outcome?: Outcome;
  retryHandled?: boolean;
};

export class ConnectorError extends Error {
  constructor(readonly details: FailureDetails) {
    super(details.message);
    this.name = "ConnectorError";
  }
}

type Operation = {
  connector: string;
  operation: string;
  readOnly: boolean;
  safeToReplay?: boolean;
  timeoutMs?: number;
};

export type Attempt = {
  signal: AbortSignal;
  remainingMs(): number;
  dispatch(): void;
  succeeded(): void;
};

export type ApiFailure = {
  category?: ErrorCategory;
  message?: string;
  code?: string;
  requestId?: string;
  retryable?: boolean;
  safeToReplay?: boolean;
  outcome?: Outcome;
};

type ResponseOptions = {
  format?: ResponseFormat;
  sensitive?: boolean;
  sensitiveValues?: ReadonlyArray<string>;
  classifyError?: (status: number, payload: JsonValue | undefined) => ApiFailure;
};

export type RequestAuthentication = {
  headers: HeadersInit;
  sensitiveValues: ReadonlyArray<string>;
};

type HttpRequest = Operation &
  Omit<ResponseOptions, "sensitiveValues"> & {
    url: URL;
    method?: HttpMethod;
    body?: BodyInit | (() => Promise<BodyInit>);
    headers?: HeadersInit;
    authenticate?: () => RequestAuthentication | Promise<RequestAuthentication>;
    onResponse?: (response: Response, headers: Headers) => void;
  };

type Limits = {
  timeoutMs: number;
  maxRetries: number;
  concurrency: number;
  maxQueued: number;
  maxResponseBytes: number;
  backoffMs: number;
  maxRetryDelayMs: number;
};

const DEFAULTS: Limits = {
  timeoutMs: 30_000,
  maxRetries: 2,
  concurrency: 4,
  maxQueued: 32,
  maxResponseBytes: 4 * 1024 * 1024,
  backoffMs: 250,
  maxRetryDelayMs: 5000,
};

const requestFactorySchema = z.function();

/** One instance per Concierge Durable Object; coordinates all calls to each provider. */
export class ConnectorRequests {
  private readonly limits: Limits;
  private readonly gates = new Map<string, Gate>();
  private readonly cooldowns = new Map<string, number>();

  constructor(limits: Partial<Limits> = {}) {
    this.limits = { ...DEFAULTS, ...limits };
  }

  async run<T>(operation: Operation, execute: (attempt: Attempt) => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    const deadline = startedAt + (operation.timeoutMs ?? this.limits.timeoutMs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
    let attempts = 0;
    let outcome: Outcome = "not_started";
    let uncertainWrite = false;
    let release: (() => void) | undefined;
    let pending: Promise<T> | undefined;
    let failure: ConnectorError | undefined;

    try {
      let gate = this.gates.get(operation.connector);

      if (!gate) {
        gate = new Gate(this.limits.concurrency, this.limits.maxQueued);
        this.gates.set(operation.connector, gate);
      }

      release = await gate.acquire(controller.signal);

      for (;;) {
        let cooldown;

        while ((cooldown = (this.cooldowns.get(operation.connector) ?? 0) - Date.now()) > 0) {
          if (cooldown > this.limits.maxRetryDelayMs || cooldown >= deadline - Date.now()) {
            throw new ConnectorError({
              category: "rate_limited",
              message: "Provider cooldown is too long to wait automatically.",
              retryable: true,
              retryAfterMs: cooldown,
              outcome,
            });
          }
          await wait(cooldown, controller.signal);
        }

        controller.signal.throwIfAborted();
        attempts++;
        outcome = "not_started";

        try {
          pending = execute({
            signal: controller.signal,
            remainingMs: () => Math.max(0, deadline - Date.now()),
            dispatch: () => {
              outcome = "unknown";
            },
            succeeded: () => {
              outcome = "succeeded";
            },
          });
          const result = await abortable(pending, controller.signal);
          failure = undefined;

          return result;
        } catch (error) {
          failure = normalizeError(error, controller.signal);

          if (outcome !== "not_started") {
            outcome = failure.details.outcome ?? outcome;
          }

          if (!operation.readOnly && outcome === "unknown") {
            uncertainWrite = true;
          }
          const retryAfterMs = failure.details.retryAfterMs;

          if (failure.details.category === "rate_limited" && retryAfterMs !== undefined) {
            this.cooldowns.set(
              operation.connector,
              Math.max(this.cooldowns.get(operation.connector) ?? 0, Date.now() + retryAfterMs),
            );
          }

          if (
            controller.signal.aborted ||
            failure.details.retryHandled ||
            !failure.details.retryable ||
            attempts > this.limits.maxRetries ||
            (!operation.readOnly && !operation.safeToReplay && !failure.details.safeToReplay)
          ) {
            throw failure;
          }

          const delay = Math.max(
            retryAfterMs ?? 0,
            Math.min(
              this.limits.maxRetryDelayMs,
              this.limits.backoffMs * 2 ** (attempts - 1) * (0.5 + Math.random()),
            ),
          );

          if (delay > this.limits.maxRetryDelayMs || delay >= deadline - Date.now()) {
            throw failure;
          }
          await wait(delay, controller.signal);
        }
      }
    } catch (error) {
      failure = normalizeError(error, controller.signal);

      if (!operation.readOnly && uncertainWrite && outcome !== "succeeded") {
        outcome = "unknown";
      }
      const details = { ...failure.details, outcome, retryHandled: true };
      const context = [details.category, `attempts=${attempts}`];
      context.push(
        `retryable=${!!details.retryable}`,
        `safe_to_replay=${operation.readOnly || !!operation.safeToReplay || !!details.safeToReplay || outcome === "not_started"}`,
      );

      if (details.code) {
        context.push(`code=${details.code}`);
      }

      if (details.requestId) {
        context.push(`request_id=${details.requestId}`);
      }

      if (!operation.readOnly) {
        context.push(`outcome=${details.outcome}`);
      }
      const message = `${operation.connector} ${operation.operation}: ${details.message}${details.retryAfterMs !== undefined ? ` Retry-After: ${Math.ceil(details.retryAfterMs / 1000)}s.` : ""} [${context.join("; ")}]${!operation.readOnly && details.outcome === "unknown" ? " Write outcome is unknown; verify external state before retrying." : ""}`;
      throw new ConnectorError({ ...details, message });
    } finally {
      clearTimeout(timer);

      // A binding may not support cancellation. Keep its permit until it actually settles.
      if (controller.signal.aborted && pending) {
        void pending.then(release, release);
      } else {
        release?.();
      }

      try {
        // oxlint-disable-next-line eslint/no-console -- Workers Logs collects this structured operational metadata.
        console.log(
          JSON.stringify({
            event: "connector_request",
            connector: operation.connector,
            operation: operation.operation,
            durationMs: Date.now() - startedAt,
            attempts,
            category: failure?.details.category ?? "success",
            status: failure?.details.status,
            outcome: operation.readOnly ? undefined : outcome,
          }),
        );
      } catch {
        // Logging failures must leave the request outcome intact.
      }
    }
  }

  request(options: HttpRequest & { format?: JsonResponseFormat }): Promise<JsonValue>;
  request(options: HttpRequest): Promise<ApiPayload>;
  async request(options: HttpRequest): Promise<ApiPayload> {
    let errorPath = options.url.pathname;

    try {
      return await this.run(options, async (attempt) => {
        const authentication = await options.authenticate?.();
        const headers = new Headers(options.headers);

        for (const secret of authentication?.sensitiveValues ?? []) {
          errorPath = errorPath
            .replaceAll(secret, "[redacted]")
            .replaceAll(encodeURIComponent(secret), "[redacted]");
        }

        for (const [name, value] of new Headers(authentication?.headers)) {
          headers.set(name, value);
        }

        const body = isRequestFactory(options.body) ? await options.body() : options.body;
        headers.set("Accept", responseAccept(options.format));

        if (options.body !== undefined && !headers.has("Content-Type")) {
          headers.set("Content-Type", RESPONSE_TYPES.json.mimeType);
        }
        attempt.signal.throwIfAborted();
        attempt.dispatch();

        const response = await fetch(options.url, {
          method: options.method ?? "GET",
          headers,
          body,
          redirect: "manual",
          signal: attempt.signal,
        });

        options.onResponse?.(response, headers);

        return this.responsePayload(response, attempt, {
          ...options,
          sensitiveValues: authentication?.sensitiveValues,
        });
      });
    } catch (error) {
      if (!(error instanceof ConnectorError) || options.sensitive) {
        throw error;
      }

      throw new ConnectorError({
        ...error.details,
        message: `${options.method ?? "GET"} ${sanitize(errorPath, [])}: ${error.message}`,
      });
    }
  }

  responsePayload(
    response: Response,
    attempt: Attempt,
    options?: ResponseOptions & { format?: JsonResponseFormat },
  ): Promise<JsonValue>;
  responsePayload(
    response: Response,
    attempt: Attempt,
    options: ResponseOptions,
  ): Promise<ApiPayload>;
  async responsePayload(
    response: Response,
    attempt: Attempt,
    options: ResponseOptions = {},
  ): Promise<ApiPayload> {
    if (response.ok) {
      attempt.succeeded();

      return this.readPayload(response, attempt.signal, options.format);
    }

    if (response.status === 401 || options.sensitive) {
      await response.body?.cancel();
      throw this.httpError(response, undefined, options);
    }

    let payload: JsonValue | undefined;

    try {
      payload = await this.readPayload(response, attempt.signal, "json-or-text", 8192);
    } catch (error) {
      if (attempt.signal.aborted) {
        throw error;
      }
      // Non-JSON or oversized error bodies must not obscure the HTTP failure.
      payload = undefined;
    }

    throw this.httpError(response, payload, options);
  }

  readPayload(
    response: Response,
    signal: AbortSignal,
    format?: JsonResponseFormat,
    maxBytes?: number,
  ): Promise<JsonValue>;
  readPayload(
    response: Response,
    signal: AbortSignal,
    format: ResponseFormat | undefined,
    maxBytes?: number,
  ): Promise<ApiPayload>;
  async readPayload(
    response: Response,
    signal: AbortSignal,
    format: ResponseFormat = "json",
    maxBytes = this.limits.maxResponseBytes,
  ): Promise<ApiPayload> {
    if (!response.body) {
      return null;
    }
    const contentType = response.headers.get("Content-Type");
    const mediaType = parseMediaType(contentType);
    const responseType = responseTypeFor(mediaType, format);
    const unsupported = format !== "json-or-text" && contentType !== null && !responseType;
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- Fetch response bodies yield Uint8Array chunks; the generated Workers type omits the chunk type.
    const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
    const chunks: Array<Uint8Array> = [];
    let size = 0;

    try {
      for (;;) {
        const { value, done } = await abortable(reader.read(), signal);

        if (done) {
          break;
        }

        // Wait for actual bytes so empty successes still return null, regardless of headers.
        if (value.byteLength && unsupported) {
          throw new ConnectorError({
            category: "unsupported_response",
            message: `Upstream returned an unsupported response format${mediaType ? ` (${mediaType})` : ""}; this connector accepts ${supportedResponseTypes(format)}.`,
          });
        }
        size += value.byteLength;

        if (size > maxBytes) {
          throw new ConnectorError({
            category: "response_too_large",
            message: `Response exceeds ${maxBytes} bytes; request a smaller result.`,
          });
        }
        chunks.push(value);
      }
    } catch (error) {
      void reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }

    const bytes = new Uint8Array(size);
    let offset = 0;

    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    if (responseType?.kind === "image") {
      if (!responseType.validate(bytes)) {
        throw new ConnectorError({
          category: "invalid_response",
          message: `Upstream returned invalid ${responseType.label}.`,
        });
      }

      return {
        type: "image",
        mimeType: responseType.mimeType,
        data: bytes,
      } satisfies ConnectorImage;
    }

    const text = new TextDecoder().decode(bytes);

    if (!text) {
      return null;
    }

    try {
      return parseJson(text);
    } catch {
      if (format === "json-or-text") {
        return text;
      }
      throw new ConnectorError({
        category: "invalid_response",
        message: `Upstream returned invalid ${RESPONSE_TYPES.json.label}.`,
      });
    }
  }

  httpError(
    response: Response,
    payload: JsonValue | undefined,
    options: Omit<ResponseOptions, "format"> = {},
  ): ConnectorError {
    const status = response.status;

    const custom =
      options.sensitive || status === 401 ? {} : (options.classifyError?.(status, payload) ?? {});

    const category =
      custom.category ??
      (status === 401
        ? "authentication"
        : status === 403
          ? "permission"
          : status === 429
            ? "rate_limited"
            : "http");

    const secrets = options.sensitiveValues ?? [];

    const message =
      category === "authentication" || category === "permission" || options.sensitive
        ? ""
        : sanitize(custom.message, secrets);

    return new ConnectorError({
      category,
      message: `API returned HTTP ${status}.${message ? ` ${message}` : ""}`,
      status,
      code: sanitize(custom.code, secrets),
      requestId: sanitize(
        custom.requestId ??
          response.headers.get("X-Request-Id") ??
          response.headers.get("X-Goog-Request-Id") ??
          response.headers.get("CF-Ray") ??
          undefined,
        secrets,
      ),
      retryable: custom.retryable ?? (status === 429 || [500, 502, 503, 504].includes(status)),
      safeToReplay: custom.safeToReplay ?? false,
      retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")),
      outcome: custom.outcome ?? (status >= 500 || status < 400 ? "unknown" : "rejected"),
    });
  }
}

class Gate {
  private active = 0;
  private readonly queued: Array<{ enter(): void; reject(cause: unknown): void }> = [];
  constructor(
    private readonly capacity: number,
    private readonly maxQueued: number,
  ) {}
  acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();

    return new Promise((resolve, reject) => {
      const entry = {
        enter: () => {
          signal.removeEventListener("abort", cancel);
          this.active++;
          let released = false;
          resolve(() => {
            if (!released) {
              released = true;
              this.active--;
              this.queued.shift()?.enter();
            }
          });
        },
        reject,
      };

      const cancel = () => {
        const index = this.queued.indexOf(entry);

        if (index !== -1) {
          this.queued.splice(index, 1);
        }
        reject(signal.reason);
      };

      if (this.active < this.capacity) {
        entry.enter();
      } else if (this.queued.length >= this.maxQueued) {
        reject(
          new ConnectorError({
            category: "busy",
            message: "Too many queued requests; use smaller batches.",
            retryable: true,
          }),
        );
      } else {
        this.queued.push(entry);
        signal.addEventListener("abort", cancel, { once: true });
      }
    });
  }
}

export function createApiUrl(
  origin: string,
  prefix: string,
  path: string,
  query: Record<string, QueryValue> = {},
): URL {
  const url = new URL(path, origin);

  if (
    !path.startsWith(prefix) ||
    url.origin !== origin ||
    !url.pathname.startsWith(prefix) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    /[\\\s]|%(?:2f|5c|2e)/i.test(path)
  ) {
    throw new Error(
      `API paths must stay under ${origin}${prefix} and put query parameters in query.`,
    );
  }

  for (const [key, value] of Object.entries(query)) {
    if (["access_token", "oauth_token", "key", "token", "api_key"].includes(key.toLowerCase())) {
      throw new Error("API credentials are managed server-side.");
    }

    for (const item of Array.isArray(value) ? value : [value]) {
      if (!isScalar(item)) {
        throw new Error("Expected scalar query parameters or arrays of scalar values.");
      }
      url.searchParams.append(key, String(item));
    }
  }

  return url;
}

export function isScalar(value: unknown): value is boolean | number | string {
  return apiScalarSchema.safeParse(value).success;
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value?.trim()) {
    return undefined;
  }

  if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
    const ms = Number(value) * 1000;

    return Number.isFinite(ms) ? ms : undefined;
  }

  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value.trim())) {
    return undefined;
  }
  const timestamp = Date.parse(value);

  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : undefined;
}

function sanitize(
  value: string | null | undefined,
  secrets: ReadonlyArray<string>,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  let text = value;

  for (const secret of secrets) {
    text = text.replaceAll(secret, "[redacted]");
  }

  // oxlint-disable-next-line eslint/no-control-regex -- Strip ASCII control characters from provider messages before presenting them.
  return text.replaceAll(/[\u0000-\u001f\u007f]/g, " ").slice(0, 1000) || undefined;
}

function normalizeError(cause: unknown, signal: AbortSignal): ConnectorError {
  if (signal.aborted) {
    return new ConnectorError({
      category: "timeout",
      message: "Operation deadline exceeded.",
      retryable: true,
    });
  }

  if (cause instanceof ConnectorError) {
    return cause;
  }

  return new ConnectorError({
    category: "network",
    message: "Upstream request failed.",
    retryable: true,
  });
}

function isRequestFactory<T>(value: T | (() => Promise<T>)): value is () => Promise<T> {
  return requestFactorySchema.safeParse(value).success;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }

  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();

    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);

    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };

    signal.addEventListener("abort", cancel, { once: true });
  });
}

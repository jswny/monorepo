import { Clock, Effect, Result, Semaphore } from "effect";
import { platform } from "../platform";
import { fetchResponse } from "../provider-http";
import { getDiscordErrorCode } from "./rest-rate-limits";
import { DurableObject } from "cloudflare:workers";
import { readResponseTextWithLimit } from "../http";
import { logError, logWarn } from "../logging";
import { pruneDurableStorageRecords } from "../storage-prune";
import { DiscordGuildMemberCacheStore } from "./rest-member-cache";
import type { DiscordRestCacheMode } from "./rest-member-cache";
import { DiscordGuildRolesCacheStore } from "./rest-guild-roles-cache";
import {
  canWaitForDiscordRestRetry,
  getDiscordRestNetworkBackoffMs,
  getDiscordRestRateLimitBody,
  getDiscordRestResetAfterMs,
  getDiscordRestRetryAfterMs,
} from "./rest-rate-limits";
import {
  getDiscordGuildMemberTarget,
  getDiscordGuildRolesGuildId,
  getDiscordRestBucketRateLimitKey,
  getDiscordRestMajorResourceKey,
  getDiscordRestRouteKey,
} from "./rest-routes";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_REST_OBJECT_NAME = "bot-rest";
const DEFAULT_MAX_WAIT_MS = 5000;
const MAX_ATTEMPTS = 3;
const JOB_TTL_MS = 10 * 60 * 1000;
const BUCKET_ALIAS_TTL_MS = 24 * 60 * 60 * 1000;
const GUILD_MEMBER_CACHE_TTL_MS = 5 * 60 * 1000;
const GUILD_ROLES_CACHE_TTL_MS = 5 * 60 * 1000;
const DISCORD_REST_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;

type DiscordRestEnv = Env & {
  DISCORD_TOKEN?: string;
};

export type DiscordRestRequest = {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
  fields?: Array<DiscordRestFormField>;
  files?: Array<DiscordRestFile>;
  maxWaitMs?: number;
  cache?: DiscordRestCacheMode;
  retryAmbiguous?: boolean;
  successBodyOptional?: boolean;
};

export type DiscordRestFormField = {
  name: string;
  value: string;
};

export type DiscordRestFile = {
  fieldName: string;
  filename: string;
  mimeType: string;
  base64: string;
};

export type DiscordRestResult =
  | {
      ok: true;
      status: number;
      body: string;
    }
  | {
      ok: false;
      retryable: boolean;
      status?: number;
      body?: string;
      code?: number;
      retryAfterMs?: number;
      error: string;
    };

type DiscordRestJob = {
  id: string;
  method: string;
  path: string;
  routeKey: string;
  majorResourceKey: string;
  status: "active" | "completed" | "failed" | "retryable";
  attempts: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
};

type RateLimitState = {
  resetAt: number;
  updatedAt: number;
};

type BucketAliasState = {
  rateLimitKey: string;
  updatedAt: number;
  expiresAt: number;
};

type RateLimitCheck = { ok: true } | { ok: false; retryAfterMs: number; error: string };

export class DiscordRestDispatcher extends DurableObject<DiscordRestEnv> {
  private readonly routeQueues = new Map<
    string,
    { semaphore: Semaphore.Semaphore; pending: number }
  >();
  private readonly alarmUpdates = Semaphore.makeUnsafe(1);

  request(input: DiscordRestRequest): Promise<DiscordRestResult> {
    return Effect.runPromise(this.dispatch(input));
  }

  private dispatch = Effect.fn("dispatchDiscordRestRequest")(function* (
    this: DiscordRestDispatcher,
    input: DiscordRestRequest,
  ): Effect.fn.Return<DiscordRestResult, Error> {
    const method = (input.method ?? "GET").toUpperCase();
    const cacheTarget = getDiscordGuildMemberTarget(method, input.path);

    const guildRolesCacheTarget = getDiscordGuildRolesGuildId(method, input.path);

    if (
      method === "GET" &&
      (cacheTarget || guildRolesCacheTarget) &&
      input.cache !== "reload" &&
      input.cache !== "no-store"
    ) {
      const cached = cacheTarget
        ? yield* this.memberCache.get(cacheTarget)
        : guildRolesCacheTarget
          ? yield* this.guildRolesCache.get(guildRolesCacheTarget)
          : undefined;

      if (cached && this.env.DISCORD_TOKEN?.trim()) {
        return {
          ok: true,
          status: 200,
          body: cached.body,
        };
      }
    }

    const routeKey = getDiscordRestRouteKey(method, input.path);
    const majorResourceKey = getDiscordRestMajorResourceKey(input.path);
    const now = yield* Clock.currentTimeMillis;

    const job = {
      id: crypto.randomUUID(),
      method,
      path: input.path,
      routeKey,
      majorResourceKey,
      status: "active",
      attempts: 0,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + JOB_TTL_MS,
    } satisfies DiscordRestJob;

    yield* platform(() => this.ctx.storage.put(getJobKey(job.id), job));
    yield* this.scheduleCleanupAlarm(job.expiresAt);

    const queueKey = yield* this.getQueueKey(job.routeKey);

    return yield* this.enqueueJob(queueKey, this.processJob(job, input));
  });

  override alarm() {
    return Effect.runPromise(this.runAlarm());
  }

  private runAlarm = Effect.fn("runDiscordRestAlarm")(function* (this: DiscordRestDispatcher) {
    yield* Effect.gen({ self: this }, function* () {
      yield* this.pruneExpiredJobs();
      yield* this.pruneExpiredRateLimits();
      yield* this.pruneExpiredBucketAliases();
      yield* this.pruneExpiredGuildMemberCacheEntries();
      yield* this.pruneExpiredGuildRolesCacheEntries();
      yield* this.scheduleNextAlarm();
    }).pipe(
      Effect.catch((error) =>
        Effect.gen({ self: this }, function* () {
          logError("Discord REST maintenance alarm failed", error);
          const retryAt = (yield* Clock.currentTimeMillis) + 60_000;
          yield* platform(() => this.ctx.storage.setAlarm(retryAt));
        }),
      ),
    );
  });

  private get memberCache() {
    return new DiscordGuildMemberCacheStore(this.ctx.storage, GUILD_MEMBER_CACHE_TTL_MS);
  }

  private get guildRolesCache() {
    return new DiscordGuildRolesCacheStore(this.ctx.storage, GUILD_ROLES_CACHE_TTL_MS);
  }

  private processJob = Effect.fn("processDiscordRestJob")(function* (
    this: DiscordRestDispatcher,
    job: DiscordRestJob,
    input: DiscordRestRequest,
  ): Effect.fn.Return<DiscordRestResult, Error> {
    const token = this.env.DISCORD_TOKEN?.trim();

    if (!token) {
      return yield* this.finishJob(job, {
        ok: false,
        retryable: false,
        status: 500,
        error: "DISCORD_TOKEN is not configured.",
      });
    }

    const maxWaitMs = input.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    const retryAmbiguous =
      job.method === "GET" || job.method === "HEAD" || input.retryAmbiguous === true;
    const deadline = (yield* Clock.currentTimeMillis) + maxWaitMs;
    let attempts = 0;

    while (attempts < MAX_ATTEMPTS) {
      attempts += 1;
      job = yield* this.updateJobAttempts(job, attempts);

      const keys = yield* this.getRateLimitKeys(job.routeKey);
      const routeCheck = yield* this.waitForStoredRateLimit(keys, deadline);

      if (!routeCheck.ok) {
        return yield* this.finishJob(job, {
          ok: false,
          retryable: true,
          retryAfterMs: routeCheck.retryAfterMs,
          error: routeCheck.error,
        });
      }

      const globalCheck = yield* this.waitForStoredRateLimit(["global"], deadline);

      if (!globalCheck.ok) {
        return yield* this.finishJob(job, {
          ok: false,
          retryable: true,
          retryAfterMs: globalCheck.retryAfterMs,
          error: globalCheck.error,
        });
      }

      const attempted = yield* Effect.result(
        sendDiscordRestRequest(job.method, input, token, deadline),
      );
      if (Result.isFailure(attempted)) {
        const error = attempted.failure;
        if (!retryAmbiguous) {
          return yield* this.finishJob(job, {
            ok: false,
            retryable: false,
            error:
              "Discord may have accepted the write. The outcome is uncertain. Do not repeat it.",
          });
        }
        const retryAfterMs = getDiscordRestNetworkBackoffMs(attempts);

        if (!canWaitForDiscordRestRetry(deadline, retryAfterMs) || attempts >= MAX_ATTEMPTS) {
          logWarn("Discord REST network request failed", {
            method: job.method,
            routeKey: job.routeKey,
            attempts,
            error: error instanceof Error ? error.message : String(error),
          });

          return yield* this.finishJob(job, {
            ok: false,
            retryable: true,
            retryAfterMs,
            error: "Discord REST request failed before a response was received.",
          });
        }

        yield* Effect.sleep(retryAfterMs);
        continue;
      }

      const { response, body } = attempted.success;
      yield* this.storeRateLimitHeaders(job, response, body);

      if (response.status === 429) {
        const retryAfterMs = getDiscordRestRetryAfterMs(response, body);

        if (
          retryAfterMs !== undefined &&
          canWaitForDiscordRestRetry(deadline, retryAfterMs) &&
          attempts < MAX_ATTEMPTS
        ) {
          yield* Effect.sleep(retryAfterMs);
          continue;
        }

        return yield* this.finishJob(job, {
          ok: false,
          retryable: true,
          status: response.status,
          body,
          code: getDiscordErrorCode(body),
          retryAfterMs,
          error: "Discord rate limited this request. It was not completed.",
        });
      }

      if (response.status >= 500 && response.status < 600) {
        const retryAfterMs = getDiscordRestNetworkBackoffMs(attempts);

        if (!retryAmbiguous) {
          return yield* this.finishJob(job, {
            ok: false,
            retryable: false,
            status: response.status,
            error:
              "Discord may have accepted the write. The outcome is uncertain. Do not repeat it.",
          });
        }
        if (canWaitForDiscordRestRetry(deadline, retryAfterMs) && attempts < MAX_ATTEMPTS) {
          yield* Effect.sleep(retryAfterMs);
          continue;
        }
      }

      if (!response.ok) {
        return yield* this.finishJob(job, {
          ok: false,
          retryable: false,
          status: response.status,
          body,
          code: getDiscordErrorCode(body),
          error: `Discord API request failed: ${response.status} ${body}`,
        });
      }

      yield* this.updateDiscordRestCaches(job, body, input.cache ?? "default");

      return yield* this.finishJob(job, {
        ok: true,
        status: response.status,
        body,
      });
    }

    return yield* this.finishJob(job, {
      ok: false,
      retryable: true,
      retryAfterMs: getDiscordRestNetworkBackoffMs(attempts),
      error: "Discord REST request did not complete within retry limits.",
    });
  });

  private enqueueJob(queueKey: string, task: Effect.Effect<DiscordRestResult, Error>) {
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const queue = this.routeQueues.get(queueKey) ?? {
          semaphore: Semaphore.makeUnsafe(1),
          pending: 0,
        };
        queue.pending++;
        this.routeQueues.set(queueKey, queue);
        return queue;
      }),
      (queue) => queue.semaphore.withPermit(task),
      (queue) =>
        Effect.sync(() => {
          queue.pending--;
          if (queue.pending === 0) {
            this.routeQueues.delete(queueKey);
          }
        }),
    );
  }

  private updateJobAttempts = Effect.fn("updateJobAttempts")(function* (
    this: DiscordRestDispatcher,
    job: DiscordRestJob,
    attempts: number,
  ) {
    const updated = {
      ...job,
      attempts,
      updatedAt: yield* Clock.currentTimeMillis,
    } satisfies DiscordRestJob;

    yield* platform(() => this.ctx.storage.put(getJobKey(job.id), updated));

    return updated;
  });

  private finishJob = Effect.fn("finishDiscordRestJob")(function* (
    this: DiscordRestDispatcher,
    job: DiscordRestJob,
    result: DiscordRestResult,
  ): Effect.fn.Return<DiscordRestResult, Error> {
    const now = yield* Clock.currentTimeMillis;

    const updated = {
      ...job,
      status: result.ok ? "completed" : result.retryable ? "retryable" : "failed",
      updatedAt: now,
      expiresAt: now + JOB_TTL_MS,
    } satisfies DiscordRestJob;

    yield* platform(() => this.ctx.storage.put(getJobKey(job.id), updated));
    yield* this.scheduleCleanupAlarm(updated.expiresAt);
    return result;
  });

  private waitForStoredRateLimit = Effect.fn("waitForDiscordRateLimit")(function* (
    this: DiscordRestDispatcher,
    keys: Array<string>,
    deadline: number,
  ): Effect.fn.Return<RateLimitCheck, Error> {
    for (const key of keys) {
      const state = yield* platform(() =>
        this.ctx.storage.get<RateLimitState>(getRateLimitKey(key)),
      );

      if (!state) {
        continue;
      }

      const retryAfterMs = state.resetAt - (yield* Clock.currentTimeMillis);

      if (retryAfterMs <= 0) {
        yield* platform(() => this.ctx.storage.delete(getRateLimitKey(key)));
        continue;
      }

      if (!canWaitForDiscordRestRetry(deadline, retryAfterMs)) {
        return {
          ok: false,
          retryAfterMs,
          error: "Discord rate limited this route. It was not completed.",
        };
      }

      yield* Effect.sleep(retryAfterMs);
    }

    return { ok: true };
  });

  private storeRateLimitHeaders = Effect.fn("storeRateLimitHeaders")(function* (
    this: DiscordRestDispatcher,
    job: DiscordRestJob,
    response: Response,
    body: string,
  ) {
    const rateLimitKey = yield* this.getResponseRateLimitKey(job, response);
    const retryAfterMs = getDiscordRestRetryAfterMs(response, body);
    const remaining = Number(response.headers.get("x-ratelimit-remaining"));
    const resetAfterMs = getDiscordRestResetAfterMs(response);

    const isGlobal =
      response.headers.get("x-ratelimit-global") === "true" ||
      getDiscordRestRateLimitBody(body)?.global === true;

    if (response.status === 429 && retryAfterMs !== undefined) {
      yield* this.storeRateLimit(
        isGlobal ? "global" : rateLimitKey,
        (yield* Clock.currentTimeMillis) + retryAfterMs,
      );

      return;
    }

    if (Number.isFinite(remaining) && remaining <= 0 && resetAfterMs) {
      yield* this.storeRateLimit(rateLimitKey, (yield* Clock.currentTimeMillis) + resetAfterMs);
    }
  });

  private getRateLimitKeys = Effect.fn("getRateLimitKeys")(function* (
    this: DiscordRestDispatcher,
    routeKey: string,
  ) {
    const aliasKey = getBucketAliasKey(routeKey);
    const alias = yield* platform(() => this.ctx.storage.get<BucketAliasState>(aliasKey));

    if (!alias) {
      return [routeKey];
    }

    if (alias.expiresAt <= (yield* Clock.currentTimeMillis)) {
      yield* platform(() => this.ctx.storage.delete(aliasKey));

      return [routeKey];
    }

    return alias.rateLimitKey === routeKey ? [routeKey] : [alias.rateLimitKey, routeKey];
  });

  private getQueueKey = Effect.fn("getQueueKey")(function* (
    this: DiscordRestDispatcher,
    routeKey: string,
  ) {
    return (yield* this.getRateLimitKeys(routeKey))[0] ?? routeKey;
  });

  private getResponseRateLimitKey = Effect.fn("getResponseRateLimitKey")(function* (
    this: DiscordRestDispatcher,
    job: DiscordRestJob,
    response: Response,
  ) {
    const bucket = response.headers.get("x-ratelimit-bucket");

    if (!bucket) {
      return job.routeKey;
    }

    const rateLimitKey = getDiscordRestBucketRateLimitKey(job.majorResourceKey, bucket);

    yield* this.storeBucketAlias(job.routeKey, rateLimitKey);

    return rateLimitKey;
  });

  private storeBucketAlias = Effect.fn("storeBucketAlias")(function* (
    this: DiscordRestDispatcher,
    routeKey: string,
    rateLimitKey: string,
  ) {
    const now = yield* Clock.currentTimeMillis;

    const alias = {
      rateLimitKey,
      updatedAt: now,
      expiresAt: now + BUCKET_ALIAS_TTL_MS,
    } satisfies BucketAliasState;

    yield* platform(() => this.ctx.storage.put(getBucketAliasKey(routeKey), alias));
    yield* this.scheduleCleanupAlarm(alias.expiresAt);
  });

  private storeRateLimit = Effect.fn("storeRateLimit")(function* (
    this: DiscordRestDispatcher,
    key: string,
    resetAt: number,
  ) {
    const state = { resetAt, updatedAt: yield* Clock.currentTimeMillis } satisfies RateLimitState;
    yield* platform(() => this.ctx.storage.put(getRateLimitKey(key), state));
    yield* this.scheduleCleanupAlarm(resetAt);
  });

  private updateDiscordRestCaches = Effect.fn("updateDiscordRestCaches")(function* (
    this: DiscordRestDispatcher,
    job: DiscordRestJob,
    body: string,
    cacheMode: DiscordRestCacheMode,
  ) {
    const expiresAts = yield* Effect.all(
      [
        this.memberCache.updateFromRestResponse(job.method, job.path, body, cacheMode),
        this.guildRolesCache.updateFromRestResponse(job.method, job.path, body, cacheMode),
      ],
      { concurrency: "unbounded" },
    );

    const nextExpiry = expiresAts.reduce<number | undefined>(
      (next, expiresAt) => (expiresAt === undefined ? next : minTimestamp(next, expiresAt)),
      undefined,
    );

    if (nextExpiry) {
      yield* this.scheduleCleanupAlarm(nextExpiry);
    }
  });

  private pruneExpiredJobs = Effect.fn("pruneExpiredJobs")(function* (this: DiscordRestDispatcher) {
    const now = yield* Clock.currentTimeMillis;
    yield* pruneDurableStorageRecords<DiscordRestJob>(this.ctx.storage, {
      prefix: "job:",
      shouldPrune: (job) => job.expiresAt <= now,
    });
  });

  private pruneExpiredRateLimits = Effect.fn("pruneExpiredRateLimits")(function* (
    this: DiscordRestDispatcher,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* pruneDurableStorageRecords<RateLimitState>(this.ctx.storage, {
      prefix: "rate:",
      shouldPrune: (state) => state.resetAt <= now,
    });
  });

  private pruneExpiredBucketAliases = Effect.fn("pruneExpiredBucketAliases")(function* (
    this: DiscordRestDispatcher,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* pruneDurableStorageRecords<BucketAliasState>(this.ctx.storage, {
      prefix: "bucket-alias:",
      shouldPrune: (state) => state.expiresAt <= now,
    });
  });

  private pruneExpiredGuildMemberCacheEntries = Effect.fn("pruneExpiredGuildMemberCacheEntries")(
    function* (this: DiscordRestDispatcher) {
      yield* this.memberCache.pruneExpired();
    },
  );

  private pruneExpiredGuildRolesCacheEntries = Effect.fn("pruneExpiredGuildRolesCacheEntries")(
    function* (this: DiscordRestDispatcher) {
      yield* this.guildRolesCache.pruneExpired();
    },
  );

  private scheduleCleanupAlarm = Effect.fn("scheduleCleanupAlarm")(function* (
    this: DiscordRestDispatcher,
    timestamp: number,
  ) {
    yield* this.alarmUpdates.withPermit(
      Effect.gen({ self: this }, function* () {
        const current = yield* platform(() => this.ctx.storage.getAlarm());

        if (!current || timestamp < current) {
          yield* platform(() => this.ctx.storage.setAlarm(timestamp));
        }
      }),
    );
  });

  private scheduleNextAlarm = Effect.fn("scheduleNextAlarm")(function* (
    this: DiscordRestDispatcher,
  ) {
    yield* this.alarmUpdates.withPermit(
      Effect.gen({ self: this }, function* () {
        const now = yield* Clock.currentTimeMillis;
        let next: number | undefined;

        const jobs = yield* platform(() =>
          this.ctx.storage.list<DiscordRestJob>({
            prefix: "job:",
          }),
        );

        for (const job of jobs.values()) {
          if (job.expiresAt > now) {
            next = minTimestamp(next, job.expiresAt);
          }
        }

        const limits = yield* platform(() =>
          this.ctx.storage.list<RateLimitState>({
            prefix: "rate:",
          }),
        );

        for (const state of limits.values()) {
          if (state.resetAt > now) {
            next = minTimestamp(next, state.resetAt);
          }
        }

        const aliases = yield* platform(() =>
          this.ctx.storage.list<BucketAliasState>({
            prefix: "bucket-alias:",
          }),
        );

        for (const alias of aliases.values()) {
          if (alias.expiresAt > now) {
            next = minTimestamp(next, alias.expiresAt);
          }
        }

        const memberCacheExpiry = yield* this.memberCache.getNextExpiry(now);

        if (memberCacheExpiry) {
          next = minTimestamp(next, memberCacheExpiry);
        }

        const guildRolesCacheExpiry = yield* this.guildRolesCache.getNextExpiry(now);

        if (guildRolesCacheExpiry) {
          next = minTimestamp(next, guildRolesCacheExpiry);
        }

        if (next) {
          yield* platform(() => this.ctx.storage.setAlarm(next));
        } else {
          yield* platform(() => this.ctx.storage.deleteAlarm());
        }
      }),
    );
  });
}

export function getDiscordRestDispatcher(namespace: DurableObjectNamespace<DiscordRestDispatcher>) {
  return namespace.get(namespace.idFromName(DISCORD_REST_OBJECT_NAME));
}

function getJobKey(id: string) {
  return `job:${id}`;
}

function getRateLimitKey(key: string) {
  return `rate:${key}`;
}

function getBucketAliasKey(routeKey: string) {
  return `bucket-alias:${routeKey}`;
}

function createDiscordRestBody(input: DiscordRestRequest) {
  if (!input.files?.length && !input.fields?.length) {
    return input.body;
  }

  const form = new FormData();

  if (input.body !== undefined) {
    form.append("payload_json", input.body);
  }

  for (const field of input.fields ?? []) {
    form.append(field.name, field.value);
  }

  for (const file of input.files ?? []) {
    form.append(
      file.fieldName,
      new File([base64ToBytes(file.base64)], file.filename, {
        type: file.mimeType,
      }),
    );
  }

  return form;
}

function base64ToBytes(base64: string) {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

const sendDiscordRestRequest = Effect.fn("sendDiscordRestRequest")(function* (
  method: string,
  input: DiscordRestRequest,
  token: string,
  deadline: number,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const init = yield* Effect.try({
        try: () => {
          const headers = new Headers(input.headers);
          headers.set("authorization", `Bot ${token}`);
          const body = createDiscordRestBody(input);
          if (body && typeof body !== "string") {
            headers.delete("content-type");
          }
          return { method, headers, body };
        },
        catch: String,
      });
      const requestBudgetMs = Math.max(1, deadline - (yield* Clock.currentTimeMillis));
      const response = yield* fetchResponse(`${DISCORD_API_BASE}${input.path}`, init).pipe(
        Effect.timeout(requestBudgetMs),
      );
      const bodyBudgetMs = Math.max(1, deadline - (yield* Clock.currentTimeMillis));
      const readBody = readResponseTextWithLimit(response, DISCORD_REST_RESPONSE_MAX_BYTES).pipe(
        Effect.timeout(bodyBudgetMs),
      );
      const body = yield* response.ok && input.successBodyOptional
        ? readBody.pipe(Effect.orElseSucceed(() => ""))
        : readBody;
      return { response, body };
    }),
  );
});

function minTimestamp(current: number | undefined, next: number) {
  return current === undefined ? next : Math.min(current, next);
}

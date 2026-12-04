import { platform } from "../platform";
import { Effect } from "effect";
import { pruneDurableStorageRecords } from "../storage-prune";
import type { DiscordRestCacheMode } from "./rest-member-cache";
import { getDiscordGuildRolesGuildId } from "./rest-routes";

type DiscordGuildRolesCacheState = {
  body: string;
  updatedAt: number;
  expiresAt: number;
};

const DISCORD_GUILD_ROLES_CACHE_PREFIX = "guild-roles:";

export class DiscordGuildRolesCacheStore {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly ttlMs: number,
  ) {}

  get = Effect.fn("get")(function* (this: DiscordGuildRolesCacheStore, guildId: string) {
    const key = getGuildRolesCacheKey(guildId);
    const cached = yield* platform(() => this.storage.get<DiscordGuildRolesCacheState>(key));

    if (!cached) {
      return undefined;
    }

    if (cached.expiresAt <= Date.now()) {
      yield* platform(() => this.storage.delete(key));

      return undefined;
    }

    return cached;
  });

  updateFromRestResponse = Effect.fn("updateFromRestResponse")(function* (
    this: DiscordGuildRolesCacheStore,
    method: string,
    path: string,
    body: string,
    cacheMode: DiscordRestCacheMode,
  ) {
    if (cacheMode === "no-store") {
      return undefined;
    }

    const guildId = getDiscordGuildRolesGuildId(method, path);

    if (!guildId || !isDiscordGuildRolesResponse(body)) {
      return undefined;
    }

    const now = Date.now();

    const entry = {
      body,
      updatedAt: now,
      expiresAt: now + this.ttlMs,
    } satisfies DiscordGuildRolesCacheState;

    yield* platform(() => this.storage.put(getGuildRolesCacheKey(guildId), entry));

    return entry.expiresAt;
  });

  pruneExpired = Effect.fn("pruneExpired")(function* (
    this: DiscordGuildRolesCacheStore,
    now: number = Date.now(),
  ) {
    yield* pruneDurableStorageRecords<DiscordGuildRolesCacheState>(this.storage, {
      prefix: DISCORD_GUILD_ROLES_CACHE_PREFIX,
      shouldPrune: (state) => state.expiresAt <= now,
    });
  });

  getNextExpiry = Effect.fn("getNextExpiry")(function* (
    this: DiscordGuildRolesCacheStore,
    now: number = Date.now(),
  ) {
    const entries = yield* platform(() =>
      this.storage.list<DiscordGuildRolesCacheState>({
        prefix: DISCORD_GUILD_ROLES_CACHE_PREFIX,
      }),
    );

    let next: number | undefined;

    for (const entry of entries.values()) {
      if (entry.expiresAt > now) {
        next = next === undefined ? entry.expiresAt : Math.min(next, entry.expiresAt);
      }
    }

    return next;
  });
}

function getGuildRolesCacheKey(guildId: string) {
  return `${DISCORD_GUILD_ROLES_CACHE_PREFIX}${guildId}`;
}

function isDiscordGuildRolesResponse(body: string) {
  try {
    const roles = JSON.parse(body) as unknown;

    if (!Array.isArray(roles)) {
      return false;
    }

    return roles.every(
      (role: unknown) =>
        role !== null &&
        typeof role === "object" &&
        "id" in role &&
        typeof role.id === "string" &&
        "name" in role &&
        typeof role.name === "string" &&
        "position" in role &&
        typeof role.position === "number",
    );
  } catch {
    return false;
  }
}

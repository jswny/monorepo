import { Clock, Data, Effect } from "effect";
import { durableTransaction, platform } from "./platform";
import { WORKSPACE_ROOT } from "@cloudflare/computer";
import type { Workspace } from "@cloudflare/computer";
import { posix } from "node:path";
import { BodyTooLargeError, readResponseBytesWithLimit } from "./http";

const MANAGED_OBJECTS = "sturm-artifacts/v1/";
const GENERATION_KEY = "artifacts:generation";
const RETIRED_PREFIX = "artifacts:retired:";
const CATALOG_PREFIX = "artifacts:catalog:";
const COMPACTION_KEY = "artifacts:compaction";
const CLEANUP_PAGE_SIZE = 100;
// Keep sweeping a retired generation past any in-flight R2 write from before reset.
const RETIRE_GRACE_MS = 5 * 60 * 1000;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export type ResponseArtifactSource = keyof ResponseArtifactMetadataBySource;

export type ImageGenerationArtifactMetadata = {
  prompt: string;
  model: string;
  width?: number;
  height?: number;
  aspectRatio?: string;
  outputFormat?: string;
  resolution?: string;
};

export type WorkspaceExportArtifactMetadata = {
  workspacePath: string;
};

export type DiscordAttachmentArtifactMetadata = {
  guildId?: string;
  channelId?: string;
  correlationId: string;
  discordInteractionId?: string;
  discordAttachmentId: string;
  discordMessageId?: string;
  sourceUrl: string;
  width?: number;
  height?: number;
};

export type ResponseArtifactMetadataBySource = {
  discord_attachment: DiscordAttachmentArtifactMetadata;
  image_generation: ImageGenerationArtifactMetadata;
  browser_screenshot: { correlationId: string };
  workspace_export: WorkspaceExportArtifactMetadata;
};

type StoredResponseArtifactBase = {
  id: string;
  filename: string;
  mimeType: string;
  artifactKey: string;
  sha256: string;
  sizeBytes: number;
  description?: string;
  visualSummary?: string;
};

export type StoredResponseArtifact<Source extends ResponseArtifactSource = ResponseArtifactSource> =
  Source extends ResponseArtifactSource
    ? StoredResponseArtifactBase & {
        source: Source;
        metadata: ResponseArtifactMetadataBySource[Source];
      }
    : never;

export type ResponseArtifact<Source extends ResponseArtifactSource = ResponseArtifactSource> =
  Source extends ResponseArtifactSource
    ? StoredResponseArtifact<Source> & {
        base64: string;
      }
    : never;

export type ArtifactResolver = (
  artifactId: string,
) => Effect.Effect<StoredResponseArtifact | undefined, Error>;

export class AttachmentSelectionError extends Data.TaggedError("AttachmentSelectionError")<{
  message: string;
}> {}
class ArtifactStorageError extends Data.TaggedError("ArtifactStorageError")<{ message: string }> {}

type StoreArtifactInput<Source extends ResponseArtifactSource = ResponseArtifactSource> =
  Source extends ResponseArtifactSource
    ? Omit<StoredResponseArtifact<Source>, "id" | "artifactKey" | "sha256" | "sizeBytes"> & {
        bytes: Uint8Array;
      }
    : never;

type OpenArtifact = {
  body: ReadableStream;
  size: number;
  mimeType?: string;
};

export class ArtifactFiles {
  constructor(
    private workspace: Workspace["fs"],
    private bucket: R2Bucket,
    private storage: DurableObjectStorage,
    private channel: string,
  ) {}

  generation() {
    return platform(() => this.storage.get<number>(GENERATION_KEY)).pipe(
      Effect.map((generation) => generation ?? 0),
    );
  }

  save<Input extends StoreArtifactInput>(
    input: Input,
    options?: { generation?: number },
  ): Effect.Effect<StoredResponseArtifact<Input["source"]>, Error>;
  save(input: StoreArtifactInput, options: { generation?: number } = {}) {
    return this.saveSnapshot(input, options.generation);
  }

  private saveSnapshot = Effect.fn("saveArtifactSnapshot")(function* (
    this: ArtifactFiles,
    input: StoreArtifactInput,
    requestedGeneration?: number,
  ) {
    const generation = requestedGeneration ?? (yield* this.generation());
    const hash = yield* hashSha256(input.bytes);
    return yield* this.writeSnapshot(input, hash, generation);
  });

  private writeSnapshot = Effect.fn("writeSnapshotArtifact")(function* (
    this: ArtifactFiles,
    { bytes, ...metadata }: StoreArtifactInput,
    sha256: string,
    generation: number,
  ) {
    const id = `${yield* Clock.currentTimeMillis}-${crypto.randomUUID()}`;
    const artifactKey = `${this.objectPrefix(generation)}${id}`;
    const artifact = {
      ...metadata,
      id,
      filename: sanitizeArtifactFilename(metadata.filename, "file.bin"),
      artifactKey,
      sha256,
      sizeBytes: bytes.byteLength,
    };

    if (generation !== (yield* this.generation())) {
      return yield* new AttachmentSelectionError({
        message: "This channel was reset while saving the file.",
      });
    }

    // Content and storage identity stay fixed. Names and MIME types live in the catalog.
    const written = yield* platform(() =>
      this.bucket.put(artifactKey, bytes, {
        onlyIf: { etagDoesNotMatch: "*" },
      }),
    );
    if (!written) {
      return yield* new ArtifactStorageError({ message: "Snapshot object already exists." });
    }
    const accepted = yield* durableTransaction(this.storage, (txn) =>
      Effect.gen(function* () {
        const current = yield* platform(() => txn.get<number>(GENERATION_KEY));
        if (generation !== (current ?? 0)) {
          const retiredUntil = (yield* Clock.currentTimeMillis) + RETIRE_GRACE_MS;
          yield* platform(() => txn.put(`${RETIRED_PREFIX}${generation}`, retiredUntil));
          return false;
        }
        yield* platform(() => txn.put(`${catalogPrefix(generation)}${artifact.id}`, artifact));
        return true;
      }),
    );
    if (!accepted) {
      return yield* new AttachmentSelectionError({
        message: "This channel was reset while saving the file.",
      });
    }
    return artifact;
  });

  find = Effect.fn("findArtifact")(function* (this: ArtifactFiles, id: string) {
    const generation = yield* this.generation();
    const artifact = yield* platform(() =>
      this.storage.get<StoredResponseArtifact>(`${catalogPrefix(generation)}${id}`),
    );
    return generation === (yield* this.generation()) ? artifact : undefined;
  });

  pruneCompacted = Effect.fn("pruneCompactedArtifact")(function* (
    this: ArtifactFiles,
    head: number,
    retainedIds: ReadonlySet<string>,
  ) {
    const generation = yield* this.generation();
    const prefix = catalogPrefix(generation);
    const progress = yield* platform(() =>
      this.storage.get<{ generation: number; head: number; cursor?: string }>(COMPACTION_KEY),
    );
    const sameCompaction = progress?.generation === generation && progress.head === head;
    if (sameCompaction && progress.cursor === undefined) {
      return false;
    }
    const entries = yield* platform(() =>
      this.storage.list<StoredResponseArtifact>({
        prefix,
        startAfter: sameCompaction ? progress.cursor : undefined,
        limit: CLEANUP_PAGE_SIZE,
      }),
    );
    const removed = [...entries].filter(([, artifact]) => !retainedIds.has(artifact.id));
    if (removed.length) {
      // Earlier snapshots can share a content-keyed object. Protect any key
      // that the current context can still reach, even outside this page.
      const retainedKeys = new Set<string>();
      const catalogKeys = [...retainedIds].map((id) => `${prefix}${id}`);
      for (let index = 0; index < catalogKeys.length; index += CLEANUP_PAGE_SIZE) {
        const retained = yield* platform(() =>
          this.storage.get<StoredResponseArtifact>(
            catalogKeys.slice(index, index + CLEANUP_PAGE_SIZE),
          ),
        );
        for (const artifact of retained.values()) {
          retainedKeys.add(artifact.artifactKey);
        }
      }
      const objects = new Set<string>();
      for (const [, { artifactKey }] of removed) {
        if (!retainedKeys.has(artifactKey)) {
          objects.add(artifactKey);
        }
      }
      if (objects.size) {
        yield* platform(() => this.bucket.delete([...objects]));
      }
      yield* platform(() => this.storage.delete(removed.map(([key]) => key)));
    }
    const cursor = entries.size === CLEANUP_PAGE_SIZE ? [...entries.keys()].at(-1) : undefined;
    yield* platform(() => this.storage.put(COMPACTION_KEY, { generation, head, cursor }));
    return cursor !== undefined;
  });

  retire = Effect.fn("retireArtifact")(function* (this: ArtifactFiles, resetSequence: number) {
    yield* durableTransaction(this.storage, (txn) =>
      Effect.gen(function* () {
        const generation = (yield* platform(() => txn.get<number>(GENERATION_KEY))) ?? 0;
        if (resetSequence <= generation) {
          return;
        }
        const retiredUntil = (yield* Clock.currentTimeMillis) + RETIRE_GRACE_MS;
        yield* platform(() => txn.put(GENERATION_KEY, resetSequence));
        yield* platform(() => txn.put(`${RETIRED_PREFIX}${generation}`, retiredUntil));
      }),
    );
  });

  pruneRetired = Effect.fn("pruneRetiredArtifact")(function* (this: ArtifactFiles) {
    // Limit cleanup per alarm. A marker survives failed or partial cleanup.
    const retired = yield* platform(() =>
      this.storage.list<number>({ prefix: RETIRED_PREFIX, limit: 8 }),
    );
    for (const [key, completeAfter] of retired) {
      const generation = Number(key.slice(RETIRED_PREFIX.length));
      const catalog = yield* platform(() =>
        this.storage.list({
          prefix: catalogPrefix(generation),
          limit: CLEANUP_PAGE_SIZE,
        }),
      );
      const objects = yield* platform(() =>
        this.bucket.list({
          prefix: this.objectPrefix(generation),
          limit: CLEANUP_PAGE_SIZE,
        }),
      );
      if (objects.objects.length) {
        yield* platform(() => this.bucket.delete(objects.objects.map((object) => object.key)));
      }
      if (catalog.size) {
        yield* platform(() => this.storage.delete([...catalog.keys()]));
      }
      if (!objects.truncated && catalog.size < CLEANUP_PAGE_SIZE && completeAfter <= Date.now()) {
        yield* durableTransaction(this.storage, (txn) =>
          Effect.gen(function* () {
            const retirement = yield* platform(() => txn.get<number>(key));
            if (retirement === completeAfter) {
              yield* platform(() => txn.delete(key));
            }
          }),
        );
      }
    }
    return (
      (yield* platform(() => this.storage.list({ prefix: RETIRED_PREFIX, limit: 1 }))).size > 0
    );
  });

  snapshot = Effect.fn("snapshotArtifact")(function* (
    this: ArtifactFiles,
    inputPath: string,
    { queued }: { queued?: ReadonlyArray<StoredResponseArtifact> },
  ) {
    const generation = yield* this.generation();
    const path = resolveWorkspaceFilePath(inputPath);
    if (!path) {
      return yield* new AttachmentSelectionError({
        message: "Choose a file path under /workspace.",
      });
    }
    const opened = yield* this.openWorkspace(path);
    if (!opened) {
      return yield* new AttachmentSelectionError({ message: "Workspace file was not found." });
    }
    const { body, size } = opened;
    if (size > MAX_ATTACHMENT_BYTES) {
      yield* platform(() => body.cancel());
      return yield* new AttachmentSelectionError({
        message: "The file exceeds the 20 MiB attachment limit.",
      });
    }
    const bytes = yield* readResponseBytesWithLimit(new Response(body), MAX_ATTACHMENT_BYTES).pipe(
      Effect.mapError((error) =>
        error instanceof BodyTooLargeError
          ? new AttachmentSelectionError({
              message: "The file exceeds the 20 MiB attachment limit.",
            })
          : error,
      ),
    );

    const sha256 = yield* hashSha256(bytes);
    const matchingVersion = queued?.find(
      (artifact) =>
        artifact.source === "workspace_export" &&
        artifact.metadata.workspacePath === path &&
        artifact.sha256 === sha256,
    );
    if (matchingVersion) {
      const original = yield* this.find(matchingVersion.id);
      if (original) {
        return original;
      }
    }

    const filename = posix.basename(path);
    return yield* this.writeSnapshot(
      {
        source: "workspace_export",
        filename,
        mimeType: inferMimeType(filename) ?? "application/octet-stream",
        bytes,
        metadata: { workspacePath: path },
      },
      sha256,
      generation,
    );
  });

  copyToWorkspace = Effect.fn("copyToWorkspaceArtifact")(function* (
    this: ArtifactFiles,
    artifact: StoredResponseArtifact,
    inputPath: string,
  ) {
    const path = resolveWorkspaceFilePath(inputPath);
    if (!path) {
      return yield* new AttachmentSelectionError({
        message: "Choose a file path under /workspace.",
      });
    }
    const opened = yield* this.open(artifact);
    if (!opened) {
      return yield* new AttachmentSelectionError({ message: "This artifact is unavailable." });
    }
    yield* platform((signal) =>
      this.workspace.writeFile(path, opened.body.pipeThrough(new TransformStream(), { signal }), {
        exclusive: true,
      }),
    ).pipe(
      Effect.mapError((error) =>
        hasFileErrorCode(error, "EEXIST")
          ? new AttachmentSelectionError({
              message: "That file already exists. Choose another path.",
            })
          : error,
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (!opened.body.locked) {
            void opened.body.cancel().catch(() => undefined);
          }
        }),
      ),
    );
    return path;
  });

  attachmentSize = Effect.fn("attachmentSizeArtifact")(function* (
    this: ArtifactFiles,
    artifact: StoredResponseArtifact,
  ) {
    if (!(yield* this.canRead(artifact.artifactKey))) {
      return undefined;
    }
    return artifact.sizeBytes;
  });

  open = Effect.fn("openArtifact")(function* (
    this: ArtifactFiles,
    artifact: Pick<StoredResponseArtifact, "artifactKey">,
  ): Effect.fn.Return<OpenArtifact | undefined, Error> {
    if (!(yield* this.canRead(artifact.artifactKey))) {
      return undefined;
    }
    const object = yield* platform(() => this.bucket.get(artifact.artifactKey));
    if (object) {
      return { body: object.body, size: object.size, mimeType: object.httpMetadata?.contentType };
    }
  });

  private canRead = Effect.fn("canReadArtifact")(function* (this: ArtifactFiles, key: string) {
    return key.startsWith(this.objectPrefix(yield* this.generation()));
  });

  private objectPrefix(generation: number) {
    return `${MANAGED_OBJECTS}${this.channel}/${generation}/`;
  }

  private openWorkspace = Effect.fn("openWorkspaceArtifact")(function* (
    this: ArtifactFiles,
    path: string,
  ): Effect.fn.Return<OpenArtifact | undefined, Error> {
    return yield* Effect.gen({ self: this }, function* () {
      const stat = yield* platform(() => this.workspace.stat(path));
      if (!stat.isFile) {
        return undefined;
      }
      const body = yield* platform(() => this.workspace.readFile(path));
      return { body, size: stat.size };
    }).pipe(
      Effect.catchIf(
        (error) => hasFileErrorCode(error, "ENOENT"),
        () => Effect.undefined,
      ),
    );
  });
}

export function resolveWorkspaceFilePath(value: string) {
  const path = posix.resolve(WORKSPACE_ROOT, value);
  return path.startsWith(`${WORKSPACE_ROOT}/`) ? path : undefined;
}

function catalogPrefix(generation: number) {
  return `${CATALOG_PREFIX}${generation}:`;
}

function hasFileErrorCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

export const hydrateStoredArtifacts = Effect.fn("hydrateStoredArtifacts")(function* (
  files: ArtifactFiles,
  storedArtifacts: Array<StoredResponseArtifact>,
  limits: { maxArtifacts: number; maxTotalBytes: number },
): Effect.fn.Return<Array<ResponseArtifact>, Error> {
  if (storedArtifacts.length > limits.maxArtifacts) {
    return yield* new ArtifactStorageError({
      message: `Response has ${storedArtifacts.length} artifacts; the limit is ${limits.maxArtifacts}.`,
    });
  }

  const artifacts: Array<ResponseArtifact> = [];
  let remaining = limits.maxTotalBytes;

  for (const stored of storedArtifacts) {
    const object = yield* files.open(stored);

    if (!object) {
      return yield* new ArtifactStorageError({
        message: `Missing response file ${stored.filename}.`,
      });
    }
    if (object.size > remaining) {
      yield* platform(() => object.body.cancel());
      return yield* new ArtifactStorageError({
        message: `Response artifacts exceed the ${limits.maxTotalBytes} byte limit.`,
      });
    }

    const bytes = yield* readResponseBytesWithLimit(new Response(object.body), remaining);
    remaining -= bytes.byteLength;
    artifacts.push({ ...stored, base64: bytesToBase64(bytes) });
  }

  return artifacts;
});

export function sanitizeArtifactFilename(filename: string, fallback: string) {
  const basename = getBasename(filename.trim()) || fallback;

  const sanitized = basename
    .replaceAll(/[^\w.()+@ -]/g, "_")
    .replaceAll(/\s+/g, "-")
    .slice(0, 120)
    .replace(/^\.+$/, "");

  return sanitized || fallback;
}

export function getBasename(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

export function bytesToBase64(bytes: Uint8Array) {
  let binary = "";
  const chunkSize = 0x80_00;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }

  return btoa(binary);
}

export function base64ToBytes(base64: string) {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

export const hashSha256 = Effect.fn("hashArtifactSha256")(function* (bytes: Uint8Array) {
  const digestInput = Uint8Array.from(bytes);

  const digest = yield* platform(() => crypto.subtle.digest("SHA-256", digestInput.buffer));

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
});

function inferMimeType(filename: string) {
  switch (filename.toLowerCase().split(".").at(-1)) {
    case "css":
      return "text/css";
    case "csv":
      return "text/csv";
    case "html":
    case "htm":
      return "text/html";
    case "json":
      return "application/json";
    case "md":
      return "text/markdown";
    case "pdf":
      return "application/pdf";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "svg":
      return "image/svg+xml";
    case "txt":
      return "text/plain";
    case "xml":
      return "application/xml";
    case "zip":
      return "application/zip";
    default:
      return undefined;
  }
}

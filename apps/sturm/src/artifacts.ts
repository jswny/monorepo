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

export type ArtifactResolver = (artifactId: string) => Promise<StoredResponseArtifact | undefined>;

export class AttachmentSelectionError extends Error {}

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

  async generation() {
    return (await this.storage.get<number>(GENERATION_KEY)) ?? 0;
  }

  save<Input extends StoreArtifactInput>(
    input: Input,
    options?: { generation?: number; signal?: AbortSignal },
  ): Promise<StoredResponseArtifact<Input["source"]>>;
  async save(
    input: StoreArtifactInput,
    options: { generation?: number; signal?: AbortSignal } = {},
  ) {
    const generation = options.generation ?? (await this.generation());
    return this.writeSnapshot(input, await hashSha256(input.bytes), generation, options.signal);
  }

  private async writeSnapshot(
    { bytes, ...metadata }: StoreArtifactInput,
    sha256: string,
    generation: number,
    signal?: AbortSignal,
  ) {
    const id = `${Date.now()}-${crypto.randomUUID()}`;
    const artifactKey = `${this.objectPrefix(generation)}${id}`;
    const artifact = {
      ...metadata,
      id,
      filename: sanitizeArtifactFilename(metadata.filename, "file.bin"),
      artifactKey,
      sha256,
      sizeBytes: bytes.byteLength,
    };

    signal?.throwIfAborted();
    if (generation !== (await this.generation())) {
      throw new AttachmentSelectionError("This channel was reset while saving the file.");
    }

    // Content and storage identity stay fixed. Names and MIME types live in the catalog.
    const written = await this.bucket.put(artifactKey, bytes, {
      onlyIf: { etagDoesNotMatch: "*" },
    });
    if (!written) {
      throw new Error("Snapshot object already exists.");
    }
    const accepted = await this.storage.transaction(async (txn) => {
      if (generation !== ((await txn.get<number>(GENERATION_KEY)) ?? 0)) {
        await txn.put(`${RETIRED_PREFIX}${generation}`, Date.now() + RETIRE_GRACE_MS);
        return false;
      }
      if (signal?.aborted) {
        return false;
      }
      await txn.put(`${catalogPrefix(generation)}${artifact.id}`, artifact);
      return true;
    });
    if (!accepted) {
      signal?.throwIfAborted();
      throw new AttachmentSelectionError("This channel was reset while saving the file.");
    }
    return artifact;
  }

  async find(id: string) {
    const generation = await this.generation();
    const artifact = await this.storage.get<StoredResponseArtifact>(
      `${catalogPrefix(generation)}${id}`,
    );
    return generation === (await this.generation()) ? artifact : undefined;
  }

  async pruneCompacted(head: number, retainedIds: ReadonlySet<string>) {
    const generation = await this.generation();
    const prefix = catalogPrefix(generation);
    const progress = await this.storage.get<{ generation: number; head: number; cursor?: string }>(
      COMPACTION_KEY,
    );
    const sameCompaction = progress?.generation === generation && progress.head === head;
    if (sameCompaction && progress.cursor === undefined) {
      return false;
    }
    const entries = await this.storage.list<StoredResponseArtifact>({
      prefix,
      startAfter: sameCompaction ? progress.cursor : undefined,
      limit: CLEANUP_PAGE_SIZE,
    });
    const removed = [...entries].filter(([, artifact]) => !retainedIds.has(artifact.id));
    if (removed.length) {
      // Earlier snapshots can share a content-keyed object. Protect any key
      // that the current context can still reach, even outside this page.
      const retainedKeys = new Set<string>();
      const catalogKeys = [...retainedIds].map((id) => `${prefix}${id}`);
      for (let index = 0; index < catalogKeys.length; index += CLEANUP_PAGE_SIZE) {
        const retained = await this.storage.get<StoredResponseArtifact>(
          catalogKeys.slice(index, index + CLEANUP_PAGE_SIZE),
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
        await this.bucket.delete([...objects]);
      }
      await this.storage.delete(removed.map(([key]) => key));
    }
    const cursor = entries.size === CLEANUP_PAGE_SIZE ? [...entries.keys()].at(-1) : undefined;
    await this.storage.put(COMPACTION_KEY, { generation, head, cursor });
    return cursor !== undefined;
  }

  async retire(resetSequence: number) {
    await this.storage.transaction(async (txn) => {
      const generation = (await txn.get<number>(GENERATION_KEY)) ?? 0;
      if (resetSequence <= generation) {
        return;
      }
      await txn.put(GENERATION_KEY, resetSequence);
      await txn.put(`${RETIRED_PREFIX}${generation}`, Date.now() + RETIRE_GRACE_MS);
    });
  }

  async pruneRetired() {
    // Limit cleanup per alarm. A marker survives failed or partial cleanup.
    const retired = await this.storage.list<number>({ prefix: RETIRED_PREFIX, limit: 8 });
    for (const [key, completeAfter] of retired) {
      const generation = Number(key.slice(RETIRED_PREFIX.length));
      const catalog = await this.storage.list({
        prefix: catalogPrefix(generation),
        limit: CLEANUP_PAGE_SIZE,
      });
      const objects = await this.bucket.list({
        prefix: this.objectPrefix(generation),
        limit: CLEANUP_PAGE_SIZE,
      });
      if (objects.objects.length) {
        await this.bucket.delete(objects.objects.map((object) => object.key));
      }
      if (catalog.size) {
        await this.storage.delete([...catalog.keys()]);
      }
      if (!objects.truncated && catalog.size < CLEANUP_PAGE_SIZE && completeAfter <= Date.now()) {
        await this.storage.transaction(async (txn) => {
          if ((await txn.get<number>(key)) === completeAfter) {
            await txn.delete(key);
          }
        });
      }
    }
    return (await this.storage.list({ prefix: RETIRED_PREFIX, limit: 1 })).size > 0;
  }

  async snapshot(
    inputPath: string,
    { signal, queued }: { signal?: AbortSignal; queued?: ReadonlyArray<StoredResponseArtifact> },
  ) {
    const generation = await this.generation();
    const path = resolveWorkspaceFilePath(inputPath);
    if (!path) {
      throw new AttachmentSelectionError("Choose a file path under /workspace.");
    }
    const opened = await this.openWorkspace(path);
    if (!opened) {
      throw new AttachmentSelectionError("Workspace file was not found.");
    }
    const { body, size } = opened;
    if (size > MAX_ATTACHMENT_BYTES) {
      await body.cancel();
      throw new AttachmentSelectionError("The file exceeds the 20 MiB attachment limit.");
    }
    let bytes: Uint8Array;
    try {
      bytes = await readResponseBytesWithLimit(new Response(body), MAX_ATTACHMENT_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        throw new AttachmentSelectionError("The file exceeds the 20 MiB attachment limit.");
      }
      throw error;
    }

    const sha256 = await hashSha256(bytes);
    const matchingVersion = queued?.find(
      (artifact) =>
        artifact.source === "workspace_export" &&
        artifact.metadata.workspacePath === path &&
        artifact.sha256 === sha256,
    );
    if (matchingVersion) {
      const original = await this.find(matchingVersion.id);
      if (original) {
        return original;
      }
    }

    const filename = posix.basename(path);
    return this.writeSnapshot(
      {
        source: "workspace_export",
        filename,
        mimeType: inferMimeType(filename) ?? "application/octet-stream",
        bytes,
        metadata: { workspacePath: path },
      },
      sha256,
      generation,
      signal,
    );
  }

  async copyToWorkspace(artifact: StoredResponseArtifact, inputPath: string, signal?: AbortSignal) {
    const path = resolveWorkspaceFilePath(inputPath);
    if (!path) {
      throw new AttachmentSelectionError("Choose a file path under /workspace.");
    }
    const opened = await this.open(artifact);
    if (!opened) {
      throw new AttachmentSelectionError("This artifact is unavailable.");
    }
    try {
      signal?.throwIfAborted();
      const bytes = signal
        ? opened.body.pipeThrough(new TransformStream(), { signal })
        : opened.body;
      await this.workspace.writeFile(path, bytes, { exclusive: true });
    } catch (error) {
      if (!opened.body.locked) {
        await opened.body.cancel().catch(() => undefined);
      }
      if (hasFileErrorCode(error, "EEXIST")) {
        throw new AttachmentSelectionError("That file already exists. Choose another path.");
      }
      throw error;
    }
    return path;
  }

  async attachmentSize(artifact: StoredResponseArtifact) {
    if (!(await this.canRead(artifact.artifactKey))) {
      return undefined;
    }
    return artifact.sizeBytes;
  }

  async open(
    artifact: Pick<StoredResponseArtifact, "artifactKey">,
  ): Promise<OpenArtifact | undefined> {
    if (!(await this.canRead(artifact.artifactKey))) {
      return undefined;
    }
    const object = await this.bucket.get(artifact.artifactKey);
    if (object) {
      return { body: object.body, size: object.size, mimeType: object.httpMetadata?.contentType };
    }
  }

  private async canRead(key: string) {
    return key.startsWith(this.objectPrefix(await this.generation()));
  }

  private objectPrefix(generation: number) {
    return `${MANAGED_OBJECTS}${this.channel}/${generation}/`;
  }

  private async openWorkspace(path: string): Promise<OpenArtifact | undefined> {
    try {
      const stat = await this.workspace.stat(path);
      if (!stat.isFile) {
        return undefined;
      }
      return { body: await this.workspace.readFile(path), size: stat.size };
    } catch (error) {
      if (!hasFileErrorCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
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

export async function hydrateStoredArtifacts(
  files: ArtifactFiles,
  storedArtifacts: Array<StoredResponseArtifact>,
  limits: { maxArtifacts: number; maxTotalBytes: number },
): Promise<Array<ResponseArtifact>> {
  if (storedArtifacts.length > limits.maxArtifacts) {
    throw new Error(
      `Response has ${storedArtifacts.length} artifacts; the limit is ${limits.maxArtifacts}.`,
    );
  }

  const artifacts: Array<ResponseArtifact> = [];
  let remaining = limits.maxTotalBytes;

  for (const stored of storedArtifacts) {
    const object = await files.open(stored);

    if (!object) {
      throw new Error(`Missing response file ${stored.filename}.`);
    }
    if (object.size > remaining) {
      await object.body.cancel();
      throw new Error(`Response artifacts exceed the ${limits.maxTotalBytes} byte limit.`);
    }

    const bytes = await readResponseBytesWithLimit(new Response(object.body), remaining);
    remaining -= bytes.byteLength;
    artifacts.push({ ...stored, base64: bytesToBase64(bytes) });
  }

  return artifacts;
}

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

export async function hashSha256(bytes: Uint8Array) {
  const digestInput = Uint8Array.from(bytes);

  const digest = await crypto.subtle.digest("SHA-256", digestInput.buffer);

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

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

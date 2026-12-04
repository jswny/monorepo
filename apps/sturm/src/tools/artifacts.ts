import { defineDiscordTool } from "./definition";
import { Effect, Schema } from "effect";
import {
  AttachmentSelectionError,
  MAX_ATTACHMENT_BYTES,
  sanitizeArtifactFilename,
} from "../artifacts";
import type { ArtifactFiles, ArtifactResolver, StoredResponseArtifact } from "../artifacts";
import { getErrorMessage, logWarn } from "../logging";

const artifactId = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const workspacePath = Schema.Trim.check(Schema.isMinLength(1));

export type ArtifactToolOptions = {
  resolveArtifact?: ArtifactResolver;
  getQueuedAttachments?: () => Effect.Effect<
    ReadonlyArray<StoredResponseArtifact> | undefined,
    Error
  >;
  queueAttachment?: (
    artifact: StoredResponseArtifact,
  ) => Effect.Effect<StoredResponseArtifact, Error>;
};

export function createArtifactTools(files: ArtifactFiles, options: ArtifactToolOptions) {
  return {
    attachFile: defineDiscordTool({
      recovery: "effect",
      description:
        "Queue a file for the final Discord reply. Use source.artifactId to send a frozen upload, generated image, or screenshot directly. Use source.path to send the current version of a workspace file.",
      input: Schema.Struct({
        source: Schema.Union([
          Schema.Struct({
            artifactId: artifactId.annotate({ description: "ID of a saved artifact." }),
          }),
          Schema.Struct({
            path: workspacePath.annotate({
              description: "Absolute or workspace-relative file path.",
            }),
          }),
        ]),
        filename: Schema.optionalKey(
          Schema.String.check(Schema.isMinLength(1)).annotate({
            description: "Optional Discord attachment filename.",
          }),
        ),
        description: Schema.optionalKey(
          Schema.String.check(Schema.isMinLength(1)).annotate({
            description: "Optional Discord attachment description.",
          }),
        ),
      }),
      execute: ({ source, filename, description }) =>
        Effect.gen(function* () {
          const { queueAttachment, resolveArtifact, getQueuedAttachments } = options;
          if (!queueAttachment) {
            return { success: false, error: "File attachments are unavailable for this turn." };
          }
          let artifact;
          if ("artifactId" in source) {
            const id = source.artifactId;
            artifact = resolveArtifact ? yield* resolveArtifact(id) : undefined;
          } else {
            const path = source.path;
            const queued = getQueuedAttachments ? yield* getQueuedAttachments() : undefined;
            artifact = yield* files.snapshot(path, { queued });
          }
          if (!artifact) {
            return {
              success: false,
              error: "This artifact is unavailable in the current channel.",
            };
          }
          const selected = artifact;
          const sizeBytes = yield* files.attachmentSize(selected);
          if (sizeBytes === undefined) {
            return { success: false, error: "This artifact is unavailable." };
          }
          if (sizeBytes > MAX_ATTACHMENT_BYTES) {
            return { success: false, error: "The file exceeds the 20 MiB attachment limit." };
          }
          const queued = yield* queueAttachment({
            ...selected,
            filename: filename
              ? sanitizeArtifactFilename(filename, selected.filename)
              : selected.filename,
            description: description ?? selected.description,
            sizeBytes,
          });
          return {
            success: true,
            queued: true,
            artifactId: queued.id,
            filename: queued.filename,
          };
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              if (error instanceof AttachmentSelectionError) {
                return { success: false, error: error.message };
              }
              logWarn("Discord file could not be queued", { error: getErrorMessage(error) });
              return { success: false, error: "The file could not be queued for this reply." };
            }),
          ),
        ),
    }),
    saveArtifact: defineDiscordTool({
      recovery: "effect",
      description:
        "Copy a frozen artifact into a new editable file under /workspace. Use this to work on the file in the workspace. Use attachFile directly with the artifact ID when sending the original.",
      input: Schema.Struct({ artifactId, path: workspacePath }),
      execute: ({ artifactId: id, path }) =>
        Effect.gen(function* () {
          const { resolveArtifact } = options;
          const artifact = resolveArtifact ? yield* resolveArtifact(id) : undefined;
          if (!artifact) {
            return {
              success: false,
              error: "This artifact is unavailable in the current channel.",
            };
          }
          const savedPath = yield* files.copyToWorkspace(artifact, path);
          return { success: true, path: savedPath };
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              if (error instanceof AttachmentSelectionError) {
                return { success: false, error: error.message };
              }
              logWarn("Artifact could not be saved to workspace", {
                error: getErrorMessage(error),
              });
              return { success: false, error: "The artifact could not be saved to the workspace." };
            }),
          ),
        ),
    }),
  };
}

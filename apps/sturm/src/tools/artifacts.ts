import { tool } from "ai";
import { z } from "zod";
import {
  AttachmentSelectionError,
  MAX_ATTACHMENT_BYTES,
  sanitizeArtifactFilename,
} from "../artifacts";
import type { ArtifactFiles, ArtifactResolver, StoredResponseArtifact } from "../artifacts";
import { getErrorMessage, logWarn } from "../logging";

const artifactId = z.string().trim().min(1).max(256);
const workspacePath = z.string().trim().min(1);

export type ArtifactToolOptions = {
  resolveArtifact?: ArtifactResolver;
  getQueuedAttachments?: () => Promise<ReadonlyArray<StoredResponseArtifact> | undefined>;
  queueAttachment?: (artifact: StoredResponseArtifact) => Promise<StoredResponseArtifact>;
};

export function createArtifactTools(files: ArtifactFiles, options: ArtifactToolOptions) {
  return {
    attachFile: tool({
      description:
        "Queue a file for the final Discord reply. Use source.artifactId to send a frozen upload, generated image, or screenshot directly. Use source.path to send the current version of a workspace file.",
      inputSchema: z.object({
        source: z.union([
          z.strictObject({ artifactId: artifactId.describe("ID of a saved artifact.") }),
          z.strictObject({
            path: workspacePath.describe("Absolute or workspace-relative file path."),
          }),
        ]),
        filename: z.string().min(1).optional().describe("Optional Discord attachment filename."),
        description: z
          .string()
          .min(1)
          .optional()
          .describe("Optional Discord attachment description."),
      }),
      execute: async ({ source, filename, description }, { abortSignal }) => {
        if (!options.queueAttachment) {
          return { success: false, error: "File attachments are unavailable for this turn." };
        }
        try {
          const artifact =
            "artifactId" in source
              ? await options.resolveArtifact?.(source.artifactId)
              : await files.snapshot(source.path, {
                  signal: abortSignal,
                  queued: await options.getQueuedAttachments?.(),
                });
          if (!artifact) {
            return {
              success: false,
              error: "This artifact is unavailable in the current channel.",
            };
          }
          const sizeBytes = await files.attachmentSize(artifact);
          if (sizeBytes === undefined) {
            return { success: false, error: "This artifact is unavailable." };
          }
          if (sizeBytes > MAX_ATTACHMENT_BYTES) {
            return { success: false, error: "The file exceeds the 20 MiB attachment limit." };
          }
          abortSignal?.throwIfAborted();
          const queued = await options.queueAttachment({
            ...artifact,
            filename: filename
              ? sanitizeArtifactFilename(filename, artifact.filename)
              : artifact.filename,
            description: description ?? artifact.description,
            sizeBytes,
          });
          return { success: true, queued: true, artifactId: queued.id, filename: queued.filename };
        } catch (error) {
          if (error instanceof AttachmentSelectionError) {
            return { success: false, error: error.message };
          }
          logWarn("Discord file could not be queued", { error: getErrorMessage(error) });
          return { success: false, error: "The file could not be queued for this reply." };
        }
      },
    }),
    saveArtifact: tool({
      description:
        "Copy a frozen artifact into a new editable file under /workspace. Use this to work on the file in the workspace. Use attachFile directly with the artifact ID when sending the original.",
      inputSchema: z.object({ artifactId, path: workspacePath }),
      execute: async ({ artifactId: id, path }, { abortSignal }) => {
        try {
          const artifact = await options.resolveArtifact?.(id);
          if (!artifact) {
            return {
              success: false,
              error: "This artifact is unavailable in the current channel.",
            };
          }
          const savedPath = await files.copyToWorkspace(artifact, path, abortSignal);
          return { success: true, path: savedPath };
        } catch (error) {
          if (error instanceof AttachmentSelectionError) {
            return { success: false, error: error.message };
          }
          logWarn("Artifact could not be saved to workspace", { error: getErrorMessage(error) });
          return { success: false, error: "The artifact could not be saved to the workspace." };
        }
      },
    }),
    listArtifacts: tool({
      description: "Find frozen files from the current channel session, newest first.",
      inputSchema: z.object({
        before: artifactId.optional().describe("Cursor from the previous page."),
      }),
      execute: async ({ before }) => {
        if (!options.resolveArtifact) {
          return { artifacts: [] };
        }
        const { artifacts, nextCursor } = await files.list(before);
        return {
          artifacts: artifacts.map(({ id, filename, mimeType, source, sizeBytes }) => ({
            artifactId: id,
            filename,
            mimeType,
            source,
            sizeBytes,
          })),
          nextCursor,
        };
      },
    }),
  };
}

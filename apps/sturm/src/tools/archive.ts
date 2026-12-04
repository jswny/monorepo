import { defineDiscordTool } from "./definition";
import { Effect, Schema } from "effect";
import { archiveUrl } from "../archive";

const archiveUrlResponseSchema = Schema.Struct({
  originalUrl: Schema.String.annotate({ description: "The URL requested for archiving" }),
  preparedUrl: Schema.optionalKey(
    Schema.String.annotate({ description: "The URL after optional query parameter stripping" }),
  ),
  archiveUrl: Schema.optionalKey(
    Schema.String.annotate({ description: "The archive.today latest URL for the prepared URL" }),
  ),
  queryParamsPreserved: Schema.Boolean.annotate({
    description: "Whether query parameters were preserved",
  }),
  error: Schema.optionalKey(
    Schema.String.annotate({ description: "Error message when archiving failed" }),
  ),
});

type ArchiveUrlToolResponse = typeof archiveUrlResponseSchema.Type;

export function createArchiveTools() {
  return {
    archiveUrl: defineDiscordTool({
      recovery: "effect",
      description:
        "Create an archive.today latest URL for a web page. Use when the user asks to archive, preserve, or create an archive link for a URL. By default, strips query parameters to avoid tracking links unless the user explicitly asks to preserve them.",
      input: Schema.Struct({
        url: Schema.toEncoded(Schema.URLFromString)
          .check(Schema.makeFilter((value) => URL.canParse(value) || "Expected a valid URL"))
          .annotate({ description: "The complete URL to archive" }),
        preserveQueryParams: Schema.Boolean.annotate({
          description:
            "Whether to preserve query parameters. Default false unless the user asks to keep query params.",
        }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      }),
      execute: ({ url, preserveQueryParams }) =>
        Effect.sync(() => archiveUrl(url, preserveQueryParams)),
      format: formatArchiveUrlOutput,
    }),
  };
}

function formatArchiveUrlOutput(output: ArchiveUrlToolResponse) {
  if (output.error) {
    return [
      "Archive link creation failed.",
      `originalUrl: ${output.originalUrl}`,
      `error: ${output.error}`,
    ].join("\n");
  }

  return [
    "Archive link created.",
    `originalUrl: ${output.originalUrl}`,
    output.preparedUrl ? `preparedUrl: ${output.preparedUrl}` : undefined,
    output.archiveUrl ? `archiveUrl: ${output.archiveUrl}` : undefined,
    `queryParamsPreserved: ${output.queryParamsPreserved ? "yes" : "no"}`,
    "Final response guidance: give the archiveUrl to the user. Mention query stripping only if relevant.",
  ]
    .filter(Boolean)
    .join("\n");
}

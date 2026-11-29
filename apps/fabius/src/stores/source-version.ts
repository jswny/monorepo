export type ChangeMetadata = {
  content_version: string;
  tracking_started_at: string;
  last_change_observed_at: string | null;
};

export type VersionContent =
  | string
  | number
  | boolean
  | null
  | undefined
  | ReadonlyArray<VersionContent>
  | { [field: string]: VersionContent };

function canonical(value: VersionContent): VersionContent {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

/** Hash normalized source content without retrieval timestamps. */
export async function contentVersion(content: VersionContent): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(content)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function nextChangeMetadata(
  previous: ChangeMetadata | null,
  previousVersion: string | null,
  previousRetrievedAt: string | null,
  nextVersion: string,
  checkedAt: string,
): ChangeMetadata {
  return {
    content_version: nextVersion,
    tracking_started_at: previous?.tracking_started_at ?? previousRetrievedAt ?? checkedAt,
    last_change_observed_at:
      previousVersion !== null && previousVersion !== nextVersion
        ? checkedAt
        : (previous?.last_change_observed_at ?? null),
  };
}

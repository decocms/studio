import type { SchemaProperty } from "../resolve-schema";

/**
 * The `image-uri` poster sibling of a video field, by name: the only one, or
 * the one sharing the video's suffix (`videoDesktop` → `posterDesktop`).
 */
export function posterSiblingKey(
  videoKey: string,
  properties: Record<string, SchemaProperty>,
): string | null {
  const posters = Object.keys(properties).filter(
    (key) => properties[key]?.format === "image-uri" && /poster/i.test(key),
  );
  if (posters.length === 1) return posters[0]!;
  const suffix = videoKey.replace(/video/i, "").toLowerCase();
  return (
    posters.find(
      (key) => key.replace(/poster/i, "").toLowerCase() === suffix,
    ) ?? null
  );
}

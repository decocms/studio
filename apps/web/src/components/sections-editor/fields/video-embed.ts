/**
 * The player URL for a YouTube or Vimeo link a video field holds, so the
 * editor previews it in an iframe (a `<video>` cannot play those pages). Null
 * for anything else, which previews as a file.
 */
export function videoEmbedUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.replace(/^(www\.|m\.)/, "");
  const segments = url.pathname.split("/").filter(Boolean);
  const youtubeId =
    host === "youtu.be"
      ? segments[0]
      : host === "youtube.com" || host === "youtube-nocookie.com"
        ? segments[0] === "watch"
          ? url.searchParams.get("v")
          : ["embed", "shorts", "live"].includes(segments[0] ?? "")
            ? segments[1]
            : null
        : null;
  if (youtubeId && /^[\w-]{6,20}$/.test(youtubeId)) {
    return `https://www.youtube-nocookie.com/embed/${youtubeId}`;
  }
  const vimeoId =
    host === "vimeo.com"
      ? segments.find((s) => /^\d+$/.test(s))
      : host === "player.vimeo.com" && segments[0] === "video"
        ? segments[1]
        : null;
  return vimeoId && /^\d+$/.test(vimeoId)
    ? `https://player.vimeo.com/video/${vimeoId}`
    : null;
}

// Links and downloads an MCP App asks the host to perform. The app runs
// untrusted markup, so everything it names is checked before the host acts.

/** Whether `url` is an absolute http(s) address. */
export function isHttpUrl(url: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

type DownloadItem =
  | {
      type: "resource";
      resource: { uri: string; mimeType?: string } & (
        | { blob: string }
        | { text?: string }
      );
    }
  | { type: "resource_link"; uri: string };

/** Save the files an app asks the host to download. */
export function downloadFiles(contents: readonly DownloadItem[]): void {
  for (const item of contents) {
    if (item.type === "resource") {
      const res = item.resource;
      const blob =
        "blob" in res
          ? new Blob(
              [Uint8Array.from(atob(res.blob), (c) => c.charCodeAt(0))],
              {
                type: res.mimeType,
              },
            )
          : new Blob([res.text ?? ""], { type: res.mimeType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = res.uri.split("/").pop() ?? "download";
      link.click();
      URL.revokeObjectURL(url);
    } else if (item.type === "resource_link") {
      // The link comes from the app's own page: only a web address may be
      // opened, never a script, data or file URL that would run as Studio.
      if (isHttpUrl(item.uri)) {
        window.open(item.uri, "_blank", "noopener,noreferrer");
      }
    }
  }
}

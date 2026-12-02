/** https on a named, public host: Studio's server never calls inside the network. */
export function isPublicHttps(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return (
    url.protocol === "https:" &&
    host.includes(".") &&
    !/^[\d.]+$/.test(host) &&
    !host.startsWith("[") &&
    !/(^|\.)(localhost|local|internal|svc|cluster\.local)$/.test(host)
  );
}

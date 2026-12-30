/**
 * OneDollarStats, the legacy platform's tracker, indexes custom domains by their
 * `www.` hostname while the warehouse stores the bare domain; `.deco.site`
 * subdomains are used as-is, and a host already carrying `www.` is left alone.
 */
export function toOneDollarHostname(host: string): string {
  if (host.endsWith(".deco.site") || host.startsWith("www.")) return host;
  return `www.${host}`;
}

import type { BetterAuthOptions } from "better-auth";

type IpAddressOptions = NonNullable<
  NonNullable<BetterAuthOptions["advanced"]>["ipAddress"]
>;

/**
 * Where Better Auth reads the client IP from. It keys rate limits by this IP
 * and records it on new sessions (`session.ipAddress`).
 *
 * Since 1.7, Better Auth skips an IP header holding more than one address
 * unless `trustedProxies` is set (1.4 took the leftmost). Behind Cloudflare
 * plus the image's nginx, `x-forwarded-for` always carries at least two
 * (`<client>, <previous hop>`), so no IP resolved and every user shared one
 * rate-limit bucket per path on each pod.
 *
 * - `cf-connecting-ip`: set by Cloudflare to the address that connected to it,
 *   replacing any value the client sent. Same header org-fs prefers.
 * - `x-forwarded-for`: fallback for deployments without Cloudflare. Accepted
 *   only when it holds one address, which is the case when the bundled nginx
 *   is the first proxy (it appends `$remote_addr` to an empty header).
 *
 * `x-real-ip` is left out: the bundled nginx sets it to `$remote_addr`, the hop
 * right before it (a load balancer in most deployments), never the client
 * behind it. `trustedProxies` is left unset: the hops before nginx differ per
 * deployment, and trusting a broad private range would also trust clients.
 */
export const AUTH_IP_ADDRESS_OPTIONS = {
  ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"],
} satisfies IpAddressOptions;

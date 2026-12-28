import { describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getIP } from "better-auth/api";
import { AUTH_IP_ADDRESS_OPTIONS } from "./client-ip";

// Documentation ranges (RFC 5737 / RFC 3849), never real clients.
const CLIENT_A = "203.0.113.10";
const CLIENT_B = "198.51.100.20";
const PROXY_HOP = "10.0.12.34";

const options = { advanced: { ipAddress: AUTH_IP_ADDRESS_OPTIONS } };

/** Headers as the API sees them behind Cloudflare and the bundled nginx. */
function behindCloudflare(client: string, spoofedXff?: string): Headers {
  const xff = [spoofedXff, client, PROXY_HOP].filter(Boolean).join(", ");
  return new Headers({ "cf-connecting-ip": client, "x-forwarded-for": xff });
}

describe("AUTH_IP_ADDRESS_OPTIONS client IP", () => {
  it("uses cf-connecting-ip when x-forwarded-for holds several addresses", () => {
    expect(getIP(behindCloudflare(CLIENT_A), options)).toBe(CLIENT_A);
  });

  it("ignores a client-supplied leftmost x-forwarded-for", () => {
    expect(getIP(behindCloudflare(CLIENT_A, "192.0.2.99"), options)).toBe(
      CLIENT_A,
    );
  });

  it("falls back to a single-address x-forwarded-for without Cloudflare", () => {
    const headers = new Headers({ "x-forwarded-for": CLIENT_B });
    expect(getIP(headers, options)).toBe(CLIENT_B);
  });

  it("collapses an IPv6 cf-connecting-ip to its /64", () => {
    const headers = new Headers({
      "cf-connecting-ip": "2001:db8:0:1::42",
      "x-forwarded-for": `2001:db8:0:1::42, ${PROXY_HOP}`,
    });
    expect(getIP(headers, options)).toBe(
      "2001:0db8:0000:0001:0000:0000:0000:0000",
    );
  });

  it("is needed: the default header list can't resolve this client", () => {
    expect(getIP(behindCloudflare(CLIENT_A), {})).not.toBe(CLIENT_A);
  });
});

describe("Better Auth rate limit with AUTH_IP_ADDRESS_OPTIONS", () => {
  it("keeps a separate bucket per client IP", async () => {
    const table = (): Record<string, unknown>[] => [];
    const auth = betterAuth({
      baseURL: "http://localhost:3000",
      secret: "test-secret-test-secret-test-secret",
      database: memoryAdapter({
        user: table(),
        session: table(),
        account: table(),
        verification: table(),
      }),
      emailAndPassword: { enabled: true },
      advanced: { ipAddress: AUTH_IP_ADDRESS_OPTIONS },
      rateLimit: {
        enabled: true,
        customRules: { "/sign-in/email": { window: 60, max: 1 } },
      },
    });
    const signIn = (headers: Headers) => {
      headers.set("content-type", "application/json");
      headers.set("origin", "http://localhost:3000");
      return auth.handler(
        new Request("http://localhost:3000/api/auth/sign-in/email", {
          method: "POST",
          headers,
          body: JSON.stringify({
            email: "nobody@example.com",
            password: "wrong-password",
          }),
        }),
      );
    };

    expect((await signIn(behindCloudflare(CLIENT_A))).status).not.toBe(429);
    expect((await signIn(behindCloudflare(CLIENT_A))).status).toBe(429);
    // Another client behind the same proxies is not throttled by client A.
    expect((await signIn(behindCloudflare(CLIENT_B))).status).not.toBe(429);
  });
});

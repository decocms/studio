/**
 * Options of Better Auth's `jwt` plugin (auth/index.ts), in their own module
 * so tests can build the plugin exactly as Studio does. Its key pair also
 * signs app tokens (hosted/app-token-key.ts); the session JWT it attaches as
 * `set-auth-jwt` keeps the plugin's header (no `typ`) and Studio's base URL as
 * `aud`, so it never passes as an app token.
 */
import type { JwtOptions } from "better-auth/plugins";

export const JWT_PLUGIN_OPTIONS = {
  jwt: {
    // Short expiration for proxy tokens (5 minutes)
    expirationTime: "5m",
    // Only emit identity fields. The default payload is the entire user
    // row, and this plugin attaches the signed JWT to every /get-session
    // response via the `set-auth-jwt` header. A base64 `image` data URL
    // (avatars can be megabytes) blows the header past the edge's limit, so
    // the response is rejected and login breaks. Same class of bug as the
    // Header-token fix (#3716) — never put `image` in a header-bound JWT.
    definePayload: ({ user }) => ({
      id: user.id,
      email: user.email,
      name: user.name,
      role: (user as { role?: string }).role,
    }),
  },
} satisfies JwtOptions;

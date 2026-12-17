/**
 * Lifetimes for API keys minted through the API key tools.
 *
 * The Better Auth plugin has no `defaultExpiresIn` on purpose: internal
 * minters (org default-connection tokens, webhook trigger keys) create keys
 * that must not expire. The default below applies only where a caller asks
 * for a key and says nothing about its lifetime (API_KEY_CREATE).
 */

const SECONDS_PER_DAY = 86_400;

/** The plugin's `maxExpiresIn`; Better Auth refuses anything longer. */
export const API_KEY_MAX_EXPIRES_IN_DAYS = 365;
export const API_KEY_MAX_EXPIRES_IN_SECONDS =
  API_KEY_MAX_EXPIRES_IN_DAYS * SECONDS_PER_DAY;

/** What API_KEY_CREATE uses when `expiresIn` is omitted. */
export const API_KEY_DEFAULT_EXPIRES_IN_SECONDS = 90 * SECONDS_PER_DAY;

/** The plugin's `minExpiresIn`; Better Auth refuses anything shorter. */
export const API_KEY_MIN_EXPIRES_IN_SECONDS = 5 * 60;
export const API_KEY_MIN_EXPIRES_IN_DAYS =
  API_KEY_MIN_EXPIRES_IN_SECONDS / SECONDS_PER_DAY;

/**
 * Better Auth stamps `expiresAt` from its own clock, a little after ours:
 * this much comes off the cap so the child can't end after its parent.
 */
const PARENT_EXPIRY_MARGIN_SECONDS = 1;

/**
 * The lifetime for a key created by a key that expires at `parentExpiresAt`:
 * whatever was asked, cut to end no later than the parent. `undefined` is a
 * key that never expires. Throws when the parent has less time left than the
 * shortest lifetime Better Auth accepts.
 */
export function capExpiresInToParent(
  expiresIn: number | undefined,
  parentExpiresAt: Date | undefined,
  now = Date.now(),
): number | undefined {
  if (!parentExpiresAt) return expiresIn;
  const remaining =
    Math.floor((parentExpiresAt.getTime() - now) / 1000) -
    PARENT_EXPIRY_MARGIN_SECONDS;
  // Negated so an invalid date (NaN) refuses too.
  if (!(remaining >= API_KEY_MIN_EXPIRES_IN_SECONDS)) {
    throw new Error(
      "This API key expires in less than 5 minutes: a key it creates would outlive it. Use a key with more time left.",
    );
  }
  return expiresIn === undefined ? remaining : Math.min(expiresIn, remaining);
}

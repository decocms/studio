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

/** The plugin's `minExpiresIn`; Better Auth refuses anything shorter. */
export const API_KEY_MIN_EXPIRES_IN_SECONDS = 5 * 60;
export const API_KEY_MIN_EXPIRES_IN_DAYS =
  API_KEY_MIN_EXPIRES_IN_SECONDS / SECONDS_PER_DAY;

/** What API_KEY_CREATE uses when `expiresIn` is omitted. */
export const API_KEY_DEFAULT_EXPIRES_IN_SECONDS = 90 * SECONDS_PER_DAY;

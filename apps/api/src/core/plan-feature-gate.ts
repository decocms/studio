/**
 * The plan feature gate — server side.
 *
 * The client gates too (see `apps/web/src/hooks/use-entitlements.ts`), but that
 * is an upsell: it stops a button, not a request. This is the gate. It sits at
 * the same chokepoint as the block gate (`defineTool`'s execute wrapper), so a
 * tool is covered by DECLARING `requiresFeature`, never by remembering to call
 * something in its handler.
 *
 * Mesh hardcodes only the feature KEYS. Every value is the gateway's answer for
 * that org at that moment, which is what lets a gate move without a mesh deploy.
 */

import { ForbiddenError } from "./access-control";
import type { StudioContext } from "./studio-context";
import { getProviders } from "../ai-providers/registry";
import { EntitlementsFetchError } from "../ai-providers/adapters/deco-ai-gateway";
import { mintGatewayJwt } from "../auth/jwt";
import { getSettings } from "../settings";
import {
  evictExpiredTtlCacheEntries,
  refreshTtlCacheEntry,
} from "./ttl-lru-cache";

/** The gate-able surfaces. Mirrors FEATURE_KEYS in the gateway's plans-shape. */
export type PlanFeature =
  | "cms"
  | "chat"
  | "kanban"
  | "monitoring"
  | "model_choice"
  | "diagnostic"
  | "diagnostic_enriched"
  /** Per-org, not a plan surface: may move to a paid plan billed on deco's
   *  invoice instead of Stripe (`AI_PLAN_INVOICE_UPGRADE`). */
  | "invoice_upgrade"
  /** May buy AI credits on top of the allowance — every plan, Free included.
   *  What it buys is the wallet, a second pool: more work, never a bigger
   *  allowance. `isUsageBlocked` is what lets that wallet outlive a full
   *  bar. */
  | "credits";

/** Thrown when the org's plan does not include the feature. Serialized as 403. */
export class FeatureNotInPlanError extends ForbiddenError {
  readonly code = "feature_not_in_plan";

  constructor(
    message: string,
    readonly feature: PlanFeature,
  ) {
    super(message);
    this.name = "FeatureNotInPlanError";
  }
}

/**
 * A plan changes when a human changes it, and this is read on every gated tool
 * call, so a few minutes of staleness costs less than a gateway round trip per
 * call. Same trade as ORG_NOTICE_CACHE_TTL_MS, same reasoning.
 */
const FEATURES_CACHE_TTL_MS = 60_000;

/**
 * How long a STALE entry may still be served after refreshes start failing.
 *
 * Serving stale is the right answer to a blip — but a cached `features` map is
 * authoritative and an absent key DENIES, so serving stale is fail-CLOSED
 * whenever the stale value is a deny. Sequence that bites: an org is cached as
 * Free, an operator upgrades it through the gateway's admin route (which does
 * not invalidate this cache), the gateway then becomes unreachable, and the org
 * is locked out of the CMS it just paid for — with no ceiling, because the
 * failure path never advances `at`. After this, the entry is dropped and the
 * caller falls through to null, which fails OPEN.
 */
const MAX_STALE_MS = 10 * 60_000;

/**
 * What the gateway last said about an org: which surfaces its plan includes,
 * and how full its AI envelope is. One fetch answers both, so the budget stop
 * costs no extra round trip on top of the feature gate.
 */
interface OrgPlanState {
  features: Record<string, boolean>;
  /**
   * The deco-admin model pin per tier, or null when the gateway declined to
   * answer (it only answers mesh's server or an org that owns `model_choice`).
   * Bare OpenRouter model ids; an absent tier is not pinned.
   */
  modelPins: Record<string, string> | null;
  /**
   * The usage bar's state, or null when the gateway could not READ consumption
   * (`usage: null` on the wire). Null is "unknown", never "exhausted" — see
   * `isUsageBlocked`.
   */
  usageState: BarState | null;
  /**
   * Wallet dollars the org can still spend, or null when the gateway did not
   * say. Separate pool from the bar on purpose — money cannot move the bar —
   * but it IS spendable, so an exhausted bar with credits behind it must not
   * stop work. See `isUsageBlocked`.
   */
  creditsUsd: number | null;
}

type BarState = "ok" | "warn" | "exhausted";

const planStateCache = new Map<string, { value: OrgPlanState; at: number }>();

/** Cap: entries are only ever overwritten on their own next lookup, never
 *  dropped otherwise, and this is read on every gated tool call. Same bug and
 *  same bound as ARCHIVED_CACHE_MAX_SIZE in context-factory.ts. */
const PLAN_STATE_CACHE_MAX_SIZE = 10_000;

/** Write (or refresh) an entry. Exported for unit testing. */
export function refreshPlanStateCacheEntry(
  cache: Map<string, { value: OrgPlanState; at: number }>,
  organizationId: string,
  state: OrgPlanState,
): void {
  refreshTtlCacheEntry(cache, organizationId, state);
}

/** Exported for unit testing. */
export function evictExpiredPlanStateEntries(
  cache: Map<string, { value: OrgPlanState; at: number }>,
  maxSize: number,
  ttlMs: number,
): void {
  evictExpiredTtlCacheEntries(cache, maxSize, ttlMs);
}

/** Drop one org's cached plan, so a plan change lands on this instance now. */
export function invalidateOrgFeaturesCache(organizationId: string): void {
  planStateCache.delete(organizationId);
}

/**
 * The org's effective plan state, or null when this deployment has no
 * opinion — no gateway configured (self-hosted), no user to mint a JWT for, or
 * a gateway that could not be reached with nothing cached to fall back on.
 *
 * A refresh failure serves the STALE entry rather than denying: a gateway blip
 * must not take an org's CMS down. It is only when nothing was ever cached that
 * this returns null, and the caller then allows — see `orgHasFeature`.
 */
/**
 * One in-flight read per org, shared by every concurrent caller.
 *
 * Without it N concurrent gated requests for one org are N gateway round
 * trips, and the failure path never writes the cache — so a stalled gateway
 * meant every request paid the full 10s timeout, forever, with no
 * short-circuit. The map holds a promise only while the fetch is running, so
 * there is nothing to evict and no stale answer to serve from it.
 */
const inFlightPlanState = new Map<string, Promise<OrgPlanState | null>>();

async function getOrgPlanState(
  userId: string | undefined,
  organizationId: string,
): Promise<OrgPlanState | null> {
  // The whole feature is dormant unless switched on. Deco prod HAS a gateway,
  // so "no gateway configured" is not the off switch this needs — see
  // Settings.plansEnabled.
  if (!getSettings().plansEnabled) return null;
  if (!getSettings().aiGatewayEnabled) return null;

  const hit = planStateCache.get(organizationId);
  if (hit && Date.now() - hit.at < FEATURES_CACHE_TTL_MS) return hit.value;

  const existing = inFlightPlanState.get(organizationId);
  if (existing) return existing;

  const pending = fetchOrgPlanState(userId, organizationId, hit).finally(() => {
    inFlightPlanState.delete(organizationId);
  });
  inFlightPlanState.set(organizationId, pending);
  return pending;
}

async function fetchOrgPlanState(
  userId: string | undefined,
  organizationId: string,
  hit: { value: OrgPlanState; at: number } | undefined,
): Promise<OrgPlanState | null> {
  const adapter = getProviders().deco;
  if (!adapter?.getEntitlements) return null;

  // No user to mint a JWT for is a read that cannot be made, which is the same
  // position the catch block is in — so it gets the same ceiling. Without it
  // this path served the stale entry for ever: `at` is never advanced here, so
  // nothing ages the entry out, and an org cached as Free before an upgrade
  // stayed denied on every call that arrives without a user. MAX_STALE_MS is
  // documented as the ceiling on serving stale; it has to apply wherever stale
  // is served.
  if (!userId) return servedStaleOrNull(organizationId, hit);

  try {
    const jwt = await mintGatewayJwt(userId);
    const { features, usage, modelPins, credits } =
      await adapter.getEntitlements(jwt, organizationId);
    // The wire body is an unchecked cast, so a 200 whose `features` is absent
    // or not an object used to become `undefined` here — which
    // `isFeatureAllowed` reads as "no answer" and ALLOWS, and which was then
    // written to the cache, so every gate opened for the full TTL with no log
    // line at all. `{}` is a legitimate body (an org entitled to nothing); a
    // missing map is a broken one, and it is treated as a failed read.
    if (!features || typeof features !== "object") {
      throw new EntitlementsFetchError(502);
    }
    const state: OrgPlanState = {
      features,
      modelPins,
      usageState: usage?.state ?? null,
      creditsUsd: credits?.remainingUsd ?? null,
    };
    refreshPlanStateCacheEntry(planStateCache, organizationId, state);
    evictExpiredPlanStateEntries(
      planStateCache,
      PLAN_STATE_CACHE_MAX_SIZE,
      FEATURES_CACHE_TTL_MS,
    );
    return state;
  } catch (err) {
    // Deliberately still fails open (see the docblock) — but never SILENTLY,
    // and no longer indistinguishably. A 4xx is a DEFINITIVE answer from a
    // reachable gateway: a wrong service key, a wrong JWT secret, an identity
    // it will not accept. Retrying cannot fix it, it does not pass on its own,
    // and its blast radius is every org at once — so it is an error, not a
    // warning, and it says so. A 5xx or a network error is an outage: the same
    // fail-open, but the incident to page for is a different one.
    const definitive =
      err instanceof EntitlementsFetchError && err.isDefinitive;
    // `plans_disabled` is the gateway's own flag being off — a state the
    // rollout runbook creates deliberately (gateway deploys first, the flags
    // flip after) and the rollback lever returns to. Failing open is right;
    // logging it as an outage, per gated call per org, is not.
    const dormant = err instanceof EntitlementsFetchError && err.isDormant;
    const detail = {
      organizationId,
      servedStale: !!hit,
      status: err instanceof EntitlementsFetchError ? err.status : null,
      error: err instanceof Error ? err.message : String(err),
    };
    if (dormant) {
      // Nothing to page for, and nothing to say per request either.
    } else if (definitive) {
      console.error(
        "[Plans] entitlements REFUSED by the gateway — gates fail OPEN for every org until this is fixed (check STUDIO_JWT_SECRET and STUDIO_PROVISION_SECRET_KEY against the gateway's MESH_JWT_SECRET and STUDIO_PROVISION_KEY)",
        detail,
      );
    } else {
      console.warn(
        "[Plans] entitlements lookup failed (gateway unreachable) — gates fail OPEN",
        detail,
      );
    }
    return servedStaleOrNull(organizationId, hit);
  }
}

/** A stale entry has a ceiling. Past it, the honest answer is "no answer",
 *  which fails open — see MAX_STALE_MS. Shared by both paths that cannot get a
 *  fresh read, so the ceiling cannot apply to one and not the other. */
function servedStaleOrNull(
  organizationId: string,
  hit: { value: OrgPlanState; at: number } | undefined,
): OrgPlanState | null {
  if (hit && Date.now() - hit.at >= MAX_STALE_MS) {
    planStateCache.delete(organizationId);
    return null;
  }
  return hit?.value ?? null;
}

/**
 * Whether the org's plan includes `feature`.
 *
 * FAILS OPEN when the gateway has no answer at all (see `getOrgFeatures`).
 * That is deliberate: a gateway outage that locked every tenant out of its own
 * CMS would be a worse incident than a window of unbilled use, and the spend
 * itself is metered by the gateway regardless of what this returns.
 */
export async function orgHasFeature(
  ctx: StudioContext,
  organizationId: string,
  feature: PlanFeature,
): Promise<boolean> {
  const state = await getOrgPlanState(requestUserId(ctx), organizationId);
  return isFeatureAllowed(state?.features ?? null, feature);
}

/**
 * The gateway's answer behind `orgHasFeature`, without its fail-open: null
 * when there is no answer (plans off, gateway unreachable with nothing cached).
 */
export async function orgFeatureAnswer(
  ctx: StudioContext,
  organizationId: string,
  feature: PlanFeature,
): Promise<boolean | null> {
  const state = await getOrgPlanState(requestUserId(ctx), organizationId);
  return state ? isFeatureAllowed(state.features, feature) : null;
}

/**
 * `orgHasFeature` for a caller with no request user, such as a scheduled
 * sweep: the plan is read as `userId`, which the caller takes from the org's
 * own data (the install's `created_by`). Same fail-open as `orgHasFeature`.
 */
export async function orgHasFeatureAsUser(
  userId: string,
  organizationId: string,
  feature: PlanFeature,
): Promise<boolean> {
  const state = await getOrgPlanState(userId, organizationId);
  return isFeatureAllowed(state?.features ?? null, feature);
}

function requestUserId(ctx: StudioContext): string | undefined {
  return ctx.auth.user?.id ?? ctx.auth.apiKey?.userId;
}

/**
 * The allow/deny decision itself, pure.
 *
 * `null` features means "the gateway has no answer" and allows; a features map
 * is authoritative and an ABSENT key denies, exactly as the gateway's
 * `resolveFeatures` intends (absent = denied, never "unknown").
 */
export function isFeatureAllowed(
  features: Record<string, boolean> | null,
  feature: PlanFeature,
): boolean {
  if (!features) return true;
  return features[feature] === true;
}

/**
 * Thrown when the org's AI envelope is spent. Serialized as 403 like every
 * other ForbiddenError, and distinguished by `code` — the client turns this
 * into "your AI allowance is used up" rather than a permission error.
 */
export class AiBudgetExhaustedError extends ForbiddenError {
  readonly code = "ai_budget_exhausted";

  constructor(message: string) {
    super(message);
    this.name = "AiBudgetExhaustedError";
  }
}

/**
 * Whether an exhausted bar should stop AI work right now.
 *
 * Two conditions, and the second is what keeps the promise the UI makes.
 *
 * 1. A usage state the gateway actually READ. `null` means it could not read
 *    consumption, and the same reasoning as `isFeatureAllowed` applies — a
 *    gateway blip must not stop a paying org's work, and the spend is metered
 *    by the gateway regardless of what this returns.
 * 2. No wallet credit left. The bar is the plan's monthly envelope and money
 *    cannot move it — but credits are still SPENDABLE, and they fund the
 *    provider key directly (`keyFundingMicros` = baseline + allowance + net
 *    granted). Blocking an org that just topped up would refuse work the
 *    gateway would happily meter, while the exhausted copy tells that same
 *    org it may "upgrade or top up". `credits: null` is "the gateway didn't
 *    say", which is unknown, not zero — so it does not manufacture a block.
 *
 * There is deliberately no separate enforcement flag. `STUDIO_PLANS_ENABLED`
 * already governs the whole feature: with it off `getOrgPlanState` answers
 * null, so `usageState` is null and this is false anyway. A second switch for
 * the same feature only creates a state where the bar fills and nothing
 * happens, which is the confusing half-on configuration.
 *
 * Note this stops only the surfaces that declare it (`requiresAiBudget`, plus
 * the chat route). CMS and monitoring keep working on a full bar — that is the
 * promise the billing card makes: "CMS keeps working, chat pauses".
 */
export function isUsageBlocked(
  usageState: BarState | null,
  creditsUsd: number | null,
): boolean {
  if (usageState !== "exhausted") return false;
  return !(creditsUsd !== null && creditsUsd > 0);
}

/**
 * Refuse when the org has spent its monthly AI envelope. Call it at the point
 * that spends; tools declare `requiresAiBudget` instead (see `defineTool`).
 */
export async function assertAiBudget(
  ctx: StudioContext,
  organizationId: string,
  what: string,
): Promise<void> {
  const state = await getOrgPlanState(requestUserId(ctx), organizationId);
  if (!isUsageBlocked(state?.usageState ?? null, state?.creditsUsd ?? null)) {
    return;
  }
  throw new AiBudgetExhaustedError(
    `${what} is paused: this organization has used its monthly AI allowance`,
  );
}

/**
 * The boolean behind `assertAiBudget`: whether the org may spend AI right now
 * (its monthly envelope is not exhausted, or it has wallet credit behind it).
 * Same reasoning and same fail-open as `assertAiBudget` — for a gate that needs
 * a yes/no rather than a throw (see `orgCanUseBoardAi`).
 */
export async function orgAiBudgetAvailable(
  ctx: StudioContext,
  organizationId: string,
): Promise<boolean> {
  const state = await getOrgPlanState(requestUserId(ctx), organizationId);
  return !isUsageBlocked(state?.usageState ?? null, state?.creditsUsd ?? null);
}

/**
 * The model a deco admin pinned for this org's `tier`, or null.
 *
 * §6 of the pricing doc: model choice is an Ultra feature, so BELOW Ultra deco
 * decides the model and the org is not even told which one ran. The pin is
 * therefore honoured only when the org does NOT own `model_choice` — an Ultra
 * org that bought the right to choose must not have its choice overridden by a
 * leftover pin.
 *
 * Null covers every "no opinion" case and each of them means the same thing to
 * the caller — fall through to your own resolution: no gateway, no pin for this
 * tier, or a gateway that could not be reached. Same fail-open bias as
 * `orgHasFeature`, for the same reason: a blip must not stop an org's chat.
 */
export async function orgPinnedModel(
  ctx: StudioContext,
  organizationId: string,
  tier: string,
): Promise<string | null> {
  const state = await getOrgPlanState(requestUserId(ctx), organizationId);
  if (!state) return null;
  if (isFeatureAllowed(state.features, "model_choice")) return null;
  return state.modelPins?.[tier] ?? null;
}

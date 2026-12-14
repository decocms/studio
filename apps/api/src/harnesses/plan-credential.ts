import { CODEX_SUBSCRIPTION_PROVIDER_ID } from "@decocms/shared/harness/codex-models";
import type { StudioContext } from "@/core/studio-context";
import {
  CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  GITHUB_COPILOT_PROVIDER_ID,
} from "./claude-code-env";

/** A user's own plans: Claude before Copilot. */
const PLAN_PROVIDERS = [
  CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  GITHUB_COPILOT_PROVIDER_ID,
] as const;

const planTokens = (ctx: StudioContext, providerId: string) =>
  providerId === CLAUDE_SUBSCRIPTION_PROVIDER_ID
    ? ctx.storage.claudeSubscriptions
    : ctx.storage.githubCopilotSubscriptions;

/**
 * The plan a sandbox run bills, or null for the org's model key.
 *
 * The dispatcher's own plans come first, so a member who linked a plan bills
 * their own seat. A plan another member shared with the org (only Copilot can
 * be shared today) covers members who linked none, oldest share first. Every
 * shareable provider follows the same order.
 *
 * A token that is gone, expired, or fails to decrypt (a rotated key) is
 * skipped rather than failing the dispatch.
 */
export interface PlanCredential {
  providerId: string;
  apiKey: string;
  /** Set when the plan is another member's, shared with the org. */
  sharedBy?: { userId: string; userName: string | null };
}

export async function resolvePlanCredential(
  ctx: StudioContext,
  organizationId: string,
  userId: string,
  harnessId: string = "claude-code",
): Promise<PlanCredential | null> {
  if (harnessId === "codex") {
    const apiKey = await ctx.storage.codexSubscriptions
      .findLiveToken(userId)
      .catch(() => null);
    return apiKey
      ? { providerId: CODEX_SUBSCRIPTION_PROVIDER_ID, apiKey }
      : null;
  }
  const shared = await ctx.storage.orgSharedPlans.list(organizationId);
  const candidates: Array<{
    providerId: string;
    userId: string;
    sharedBy?: PlanCredential["sharedBy"];
  }> = [
    ...PLAN_PROVIDERS.map((providerId) => ({ providerId, userId })),
    ...shared
      .filter((plan) => plan.userId !== userId)
      .map((plan) => ({
        providerId: plan.providerId,
        userId: plan.userId,
        sharedBy: { userId: plan.userId, userName: plan.userName ?? null },
      })),
  ];
  for (const candidate of candidates) {
    const apiKey = await planTokens(ctx, candidate.providerId)
      .findLiveToken(candidate.userId)
      .catch((err) => {
        console.warn(`[plan] ${candidate.providerId} lookup failed`, err);
        return null;
      });
    if (apiKey) {
      const { providerId, sharedBy } = candidate;
      return sharedBy
        ? { providerId, apiKey, sharedBy }
        : { providerId, apiKey };
    }
  }
  return null;
}

/**
 * Marks a run error caused by a rejected plan token. Same convention as
 * `[CREDITS]`: the chat and `classifyRunFailure` read the prefix instead of
 * re-sniffing provider wording.
 */
export const PLAN_AUTH_PREFIX = "[PLAN_AUTH]";

const PLAN_LABELS: Record<string, string> = {
  [CLAUDE_SUBSCRIPTION_PROVIDER_ID]: "Claude",
  [GITHUB_COPILOT_PROVIDER_ID]: "GitHub Copilot",
};

/**
 * Whether a run's error text is the provider refusing the plan's token, as
 * opposed to any other failure. The shapes seen in production:
 *
 * - Copilot: `API Error: 401 unauthorized: token authentication failed`
 * - Claude: `API Error: 401 ... OAuth access token has been revoked`
 * - Anthropic's error body: `401 {"type":"authentication_error", ...}`
 *
 * A bare 401 is not enough (an MCP connection can 401 too), and neither is
 * the wording without the status.
 */
export function isPlanAuthRejection(errorText: string): boolean {
  return (
    /\b401\b/.test(errorText) &&
    /token authentication failed|OAuth access token has been revoked|authentication_error/i.test(
      errorText,
    )
  );
}

/** The error text a rejected plan's run reports instead of the bare 401. */
export function planAuthFailureText(
  plan: Pick<PlanCredential, "providerId" | "sharedBy">,
  errorText: string,
): string {
  const label = PLAN_LABELS[plan.providerId] ?? plan.providerId;
  const whose = plan.sharedBy
    ? `The ${label} plan ${plan.sharedBy.userName ?? "a member"} shares with this organization`
    : `Your linked ${label} plan`;
  const relink = plan.sharedBy
    ? "until its owner re-links it in Settings"
    : "until you re-link it in Settings";
  return (
    `${PLAN_AUTH_PREFIX} ${whose} was rejected: its token expired or was ` +
    `revoked. Studio stopped using it ${relink}; send your message again ` +
    `to continue without it. Provider error: ${errorText}`
  );
}

/**
 * Pass a sandbox run's chunks through, turning a rejected-plan failure into
 * {@link planAuthFailureText} and calling `onRejected` once, so the plan is
 * expired before the run's failure is recorded. Both shapes a failure takes
 * are rewritten: the harness's in-band `error` chunk and the error the stream
 * then throws for the daemon's terminal frame.
 */
export async function* withPlanAuthRejection<
  T extends { type: string; errorText?: string },
>(
  chunks: AsyncIterable<T>,
  plan: Pick<PlanCredential, "providerId" | "sharedBy">,
  onRejected: () => Promise<void>,
): AsyncIterable<T> {
  let rejected = false;
  const rewrite = async (text: string): Promise<string | null> => {
    if (text.includes(PLAN_AUTH_PREFIX) || !isPlanAuthRejection(text)) {
      return null;
    }
    if (!rejected) {
      rejected = true;
      await onRejected().catch((err) =>
        console.error("[plan] failed to expire a rejected plan token", err),
      );
    }
    return planAuthFailureText(plan, text);
  };
  try {
    for await (const chunk of chunks) {
      if (chunk.type === "error" && typeof chunk.errorText === "string") {
        const text = await rewrite(chunk.errorText);
        yield text ? { ...chunk, errorText: text } : chunk;
      } else {
        yield chunk;
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const text = await rewrite(message);
    if (text === null) throw err;
    if (err instanceof Error) {
      err.message = text;
      throw err;
    }
    throw new Error(text);
  }
}

/** Expire the token a run was rejected with. Codex plans refresh their own
 *  tokens and are not covered. */
export async function expireRejectedPlan(
  ctx: StudioContext,
  plan: Pick<PlanCredential, "providerId" | "sharedBy">,
  dispatcherId: string,
  resolvedAt: Date,
): Promise<void> {
  if (!(PLAN_PROVIDERS as readonly string[]).includes(plan.providerId)) return;
  const ownerId = plan.sharedBy?.userId ?? dispatcherId;
  const expired = await planTokens(ctx, plan.providerId).markRejected(
    ownerId,
    resolvedAt,
  );
  console.warn(
    `[plan] ${plan.providerId} token of user ${ownerId} rejected by the provider; ${expired ? "expired it" : "already re-linked, left as is"}`,
  );
}

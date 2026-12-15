import type { StudioContext } from "@/core/studio-context";
import { Cron } from "croner";

/**
 * With `apiKeyId` the context authorizes as that key, which must still be
 * live; null when the key or the membership is gone.
 */
export type StudioContextFactory = (
  orgId: string,
  userId: string,
  principal?: { apiKeyId?: string },
) => Promise<StudioContext | null>;

export function computeNextRunAt(
  cronExpression: string,
  after: Date,
): Date | null {
  try {
    return new Cron(cronExpression, { timezone: "UTC" }).nextRun(after) ?? null;
  } catch {
    return null;
  }
}

/**
 * Tells whoever waits for a permission request that it was decided on its
 * page: the channel conversation its link was sent to goes on
 * (`automations/channel-decided-requests.ts`). Set at boot, since the tools
 * can't import the automations.
 */

import type { PermissionRequestView } from "@/storage/permission-requests";

type DecidedListener = (
  organizationId: string,
  request: PermissionRequestView,
) => Promise<void>;

let listener: DecidedListener | null = null;

/** Set at boot (app.ts). Unset, nobody is told. */
export function setDecidedRequestListener(next: DecidedListener | null): void {
  listener = next;
}

/** Never throws: the decision stands. */
export async function announceDecided(
  ...decided: Parameters<DecidedListener>
): Promise<void> {
  try {
    await listener?.(...decided);
  } catch (err) {
    console.error(
      `[permission-requests] the conversation of ${decided[1].id} was not told of its decision`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

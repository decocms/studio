import { ALERTS_UPDATED_EVENT } from "@decocms/shared/alerts";
import { mapBounded } from "@decocms/shared/std";
import type { OpenedAlert } from "@/automations/automation-event-dispatcher";
import { getBaseUrl } from "@/core/server-constants";
import { sseHub } from "@/event-bus/sse-hub";
import type { Alert } from "@/storage/alerts";

/** Tell the org's views that an alert opened or was acked. */
export function emitAlertsUpdated(organizationId: string, alertId: string) {
  sseHub.emit(organizationId, {
    id: crypto.randomUUID(),
    type: ALERTS_UPDATED_EVENT,
    source: "alerts",
    subject: alertId,
    time: new Date().toISOString(),
  });
}

let fireAlertOpened: ((alert: OpenedAlert) => Promise<unknown>) | null = null;

/** Wire the automation dispatcher for `alert_opened` starters (app.ts). */
export function setAlertOpenedDispatcher(
  fire: (alert: OpenedAlert) => Promise<unknown>,
): void {
  fireAlertOpened = fire;
}

/** What an `alert_opened` run is told about `alert`. */
export function openedAlert(organizationId: string, alert: Alert): OpenedAlert {
  return {
    organizationId,
    id: alert.id,
    source: alert.source,
    subjectId: alert.subjectId,
    rule: alert.rule,
    title: alert.title,
    body: alert.body,
    // A run posts it outside Studio (a WhatsApp group): the full URL.
    link: alert.link && new URL(alert.link, getBaseUrl()).toString(),
    createdAt: alert.createdAt,
  };
}

/**
 * Start the `alert_opened` automations of the alerts a monitor opened. Runs as
 * its own DBOS step after the step that opened them and recorded them, so a
 * crash in between replays the recorded alerts into this step. Throws when an
 * enqueue failed, for DBOS to retry the step: a run's workflow id is its
 * alert's and trigger's, so a retried or replayed step starts no run twice.
 */
export async function dispatchAlertsOpened(
  alerts: OpenedAlert[],
): Promise<void> {
  if (alerts.length === 0) return;
  const fire = fireAlertOpened;
  if (!fire) throw new Error("[alerts] alert_opened dispatcher not wired");
  // Bounded: a platform-wide outage opens an alert on every store at once,
  // and each enqueue from a step opens its own system-database connection.
  const failed = (
    await mapBounded(alerts, 4, (alert) =>
      fire(alert).then(
        () => [],
        (err: unknown) => [err],
      ),
    )
  ).flat();
  if (failed.length > 0) {
    throw new AggregateError(
      failed,
      `[alerts] alert_opened dispatch failed for ${failed.length} of ${alerts.length} alerts`,
    );
  }
}

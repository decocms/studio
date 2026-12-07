import { ALERTS_UPDATED_EVENT } from "@decocms/shared/alerts";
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

/**
 * A new alert: update the org's views and start its `alert_opened`
 * automations. ponytail: best-effort, like the SSE emit; a pod that dies
 * between opening the alert and enqueueing the run drops that run. Add a
 * claim column like `emailed_at` if that loss matters.
 */
export function emitAlertOpened(organizationId: string, alert: Alert): void {
  emitAlertsUpdated(organizationId, alert.id);
  fireAlertOpened?.({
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
  }).catch((err) =>
    console.error(
      `[alerts] alert_opened dispatch failed for ${alert.id}:`,
      err,
    ),
  );
}

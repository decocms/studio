/**
 * Pure: an org's new alerts -> the email its subscribers get.
 */

import { alertSeverity } from "@decocms/shared/alerts";
import { emailTemplate } from "@/auth/email-template";

/** Whether a subscriber's filters let an alert through. */
export function subscriberWantsAlert(
  subscriber: { onlyCritical: boolean },
  alert: { rule: string },
): boolean {
  return !subscriber.onlyCritical || alertSeverity(alert.rule) === "critical";
}

export interface MailedAlert {
  title: string;
  body: string;
  /** A Studio path. */
  link: string | null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const P =
  "margin:0 0 12px 0;font-size:14px;color:#141413;line-height:1.6;font-family:Inter,system-ui,sans-serif;";

export function buildAlertEmail(
  alerts: MailedAlert[],
  opts: { orgName: string; orgSlug: string; baseUrl: string },
): { subject: string; html: string } {
  const subject =
    alerts.length === 1
      ? `${opts.orgName}: ${alerts[0]!.title}`
      : `${opts.orgName}: ${alerts.length} new alerts`;
  const body = alerts
    .map((a) => {
      const open = a.link
        ? ` <a href="${escapeHtml(`${opts.baseUrl}${a.link}`)}" style="color:#141413;">Open the chart</a>`
        : "";
      return `<p style="${P}"><strong>${escapeHtml(a.title)}</strong><br />${escapeHtml(a.body)}${open}</p>`;
    })
    .join("\n");
  const alertsTab = `${opts.baseUrl}/${encodeURIComponent(opts.orgSlug)}/monitoring?view=alerts`;
  return {
    subject,
    html: emailTemplate({
      preheader: escapeHtml(subject),
      heading:
        alerts.length === 1 ? "New alert" : `${alerts.length} new alerts`,
      body,
      footnote: `You get this because you subscribed to ${escapeHtml(opts.orgName)}'s alerts. To stop, turn off "Email me new alerts" on the <a href="${escapeHtml(alertsTab)}" style="color:inherit;">Alerts tab</a>.`,
    }),
  };
}

/**
 * DBOS scheduled sweep that emails new alerts: every minute, claim the alerts
 * not yet mailed (any source: the order monitor, the traffic monitor) and mail
 * each org's to the members who subscribed to its alerts, each getting the
 * ones their settings let through (all, or only critical).
 *
 * The claim is the first step, so a replayed tick mails what that step
 * returned and never claims twice; each email is its own step with retries.
 * Without an email provider nothing is claimed, so alerts wait for one, and an
 * alert older than STALE_MS when claimed is stamped rather than mailed late.
 */

import { DBOS, SchedulerMode } from "@dbos-inc/dbos-sdk";
import type { Kysely } from "kysely";
import { createEmailSender, findEmailProvider } from "@/auth/email-providers";
import { getConfig } from "@/core/config";
import { getBaseUrl } from "@/core/server-constants";
import { isValidEmail } from "@/notifications/dbos-digest";
import { AlertStorage } from "@/storage/alerts";
import type { Database } from "@/storage/types";
import { buildAlertEmail, subscriberWantsAlert } from "./alert-email";

const ALERT_EMAIL_CRONTAB = "* * * * *";

/** An alert this old when claimed is history, not news. */
const STALE_MS = 60 * 60_000;

interface AlertEmail {
  to: string;
  subject: string;
  html: string;
}

let runtime: { db: Kysely<Database> } | null = null;

/** Wire deps for the workflow body. Safe to call before `DBOS.launch()`. */
export function setAlertEmailRuntime(rt: { db: Kysely<Database> }): void {
  runtime = rt;
}

function requireDb(): Kysely<Database> {
  if (!runtime) {
    throw new Error(
      "[alert-emails] runtime not initialized — setAlertEmailRuntime() must run before the workflow fires",
    );
  }
  return runtime.db;
}

/**
 * Claims the unmailed alerts and builds every subscriber's email, in one
 * transaction: a read that fails after the claim un-claims them.
 */
async function claimAndBuild(now: Date): Promise<AlertEmail[]> {
  return requireDb()
    .transaction()
    .execute((db) => build(db, now));
}

async function build(db: Kysely<Database>, now: Date): Promise<AlertEmail[]> {
  const alerts = new AlertStorage(db);
  const fresh = await alerts.claimUnemailed(new Date(now.getTime() - STALE_MS));
  if (fresh.length === 0) return [];
  const orgIds = [...new Set(fresh.map((a) => a.organizationId))];
  const slugs = new Map(
    (
      await db
        .selectFrom("organization")
        .select(["id", "slug"])
        .where("id", "in", orgIds)
        .execute()
    ).map((o) => [o.id, o.slug]),
  );
  const subscribers = await alerts.listEmailSubscribers(orgIds);
  return orgIds.flatMap((orgId) => {
    const slug = slugs.get(orgId);
    if (!slug) return [];
    const own = fresh.filter((a) => a.organizationId === orgId);
    return subscribers
      .filter((s) => s.organizationId === orgId && isValidEmail(s.email))
      .flatMap((s) => {
        const wanted = own.filter((a) => subscriberWantsAlert(s, a));
        if (wanted.length === 0) return [];
        const email = buildAlertEmail(wanted, {
          orgName: own[0]!.orgName || slug,
          orgSlug: slug,
          baseUrl: getBaseUrl(),
        });
        return [{ to: s.email, ...email }];
      });
  });
}

/** The invitation provider, as the notification digest uses; null = no email on this deployment. */
function resolveSender() {
  const auth = getConfig().auth;
  const providers = auth.emailProviders ?? [];
  const provider = auth.inviteEmailProviderId
    ? findEmailProvider(providers, auth.inviteEmailProviderId)
    : providers[0];
  return provider ? createEmailSender(provider) : null;
}

async function alertEmailWorkflowFn(
  scheduledTime: Date,
  _currentTime: Date,
): Promise<void> {
  if (!resolveSender()) return;
  const emails = await DBOS.runStep(() => claimAndBuild(scheduledTime), {
    name: "claimAlertEmails",
  });
  for (const [i, email] of emails.entries()) {
    try {
      await DBOS.runStep(
        async () => {
          const send = resolveSender();
          if (!send) throw new Error("no email provider configured");
          await send(email);
        },
        { name: `sendAlertEmail:${i}`, retriesAllowed: true, maxAttempts: 3 },
      );
    } catch (err) {
      console.warn(
        `[alert-emails] email ${i} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

let registeredWorkflow: typeof alertEmailWorkflowFn | null = null;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerAlertEmailWorkflow(): void {
  if (registeredWorkflow) return;
  registeredWorkflow = DBOS.registerWorkflow(alertEmailWorkflowFn, {
    name: "alertEmailWorkflow",
  });
  DBOS.registerScheduled(registeredWorkflow, {
    name: "alertEmailWorkflow",
    crontab: ALERT_EMAIL_CRONTAB,
    mode: SchedulerMode.ExactlyOncePerIntervalWhenActive,
  });
}

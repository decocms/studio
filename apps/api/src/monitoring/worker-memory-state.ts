/**
 * One site's memory incident across the sweep's ticks, kept in
 * `worker_memory_state` as the order monitor keeps `order_monitor_state`.
 *
 * Each judged hour gets a status (ok, warning or critical) and the incident
 * gets one open card: the first hour judged over a threshold opens it, even
 * when the overflows were already on before the sweep first looked (no "hour
 * before" to compare against); every hour after that adds nothing while the
 * incident lasts. When a warning incident turns critical, a new critical card
 * opens (so it is emailed and dispatched like any new alert) and the warning
 * card is closed (acked by the monitor). An hour back under both thresholds
 * ends the incident; the next crossing is a new incident with a new card,
 * never an older card reused.
 */

import {
  WORKER_MEMORY_ALERT_SOURCE,
  type WorkerMemoryRule,
  type WorkerMemoryThresholds,
} from "@decocms/shared/alerts";
import { type Kysely, sql } from "kysely";
import { type Alert, AlertStorage } from "@/storage/alerts";
import type { Database } from "@/storage/types";
import {
  type MemoryVerdict,
  memoryAlertBody,
  memoryAlertTitle,
} from "./worker-memory-alerts";
import type { MemoryHour } from "./worker-memory-lake";

const HOUR_MS = 60 * 60 * 1000;

export type MemoryStatus = "ok" | "warning" | "critical";
type Incident = Exclude<MemoryStatus, "ok">;

const RULE_OF: Record<Incident, WorkerMemoryRule> = {
  warning: "memory_overflow",
  critical: "memory_overflow_critical",
};

const incidentOf = (rule: string): Incident =>
  rule === "memory_overflow_critical" ? "critical" : "warning";

const isStatus = (s: string | null | undefined): s is MemoryStatus =>
  s === "ok" || s === "warning" || s === "critical";

/** The hour's status: the worst rule it crosses, with enough requests. */
export function memoryStatus(
  hour: MemoryHour,
  thresholds: WorkerMemoryThresholds,
): MemoryStatus {
  const crosses = (rule: WorkerMemoryRule) =>
    hour.requests >= thresholds[rule].minVolume &&
    hour.overflows >= thresholds[rule].threshold;
  if (crosses("memory_overflow_critical")) return "critical";
  if (crosses("memory_overflow")) return "warning";
  return "ok";
}

/**
 * What the hour does to the incident's card (`card`: the status of the card
 * this incident already has, null when it has none yet):
 * - `open`: a new incident, or one whose card is gone: open its card;
 * - `escalate`: critical while the incident's card says warning: open a
 *   critical card and close the warning one;
 * - `none`: nothing new, including an incident still on after its card was acked.
 */
export function memoryAction(
  now: MemoryStatus,
  card: Incident | null,
): "none" | "open" | "escalate" {
  if (now === "ok") return "none";
  if (!card) return "open";
  if (now === "critical" && card === "warning") return "escalate";
  return "none";
}

/** Who closes a card the monitor replaced; no user, so the tab shows no name. */
export const MEMORY_MONITOR_ACTOR = "worker-memory-monitor";

export interface MemoryStateInput {
  organizationId: string;
  siteId: string;
  /** The judged hour's start (UTC instant). */
  hourStart: Date;
  status: MemoryStatus;
  verdict: MemoryVerdict;
  /** The site's name, for the card. */
  place: string;
  link: string;
}

export interface MemoryStateResult {
  /** The status this write replaced; null on a site's first hour or after a gap. */
  prev: MemoryStatus | null;
  /** The incident's card after the write, null when there is no incident. */
  alert: Alert | null;
  /** A card opened this write (a new incident, or its critical card). */
  opened: boolean;
  escalated: boolean;
  /** Cards the write closed: the escalated warning, or ended incidents' leftovers. */
  closed: string[];
}

/**
 * Writes the site's status for the judged hour and opens or escalates the
 * incident's card. Ticks for the same site take turns; an older tick that
 * lost the race to a newer hour writes nothing (null). A tick that re-judges
 * the same hour (the next tick, or a re-run after its write committed) sees
 * the card the first one attached and opens nothing new.
 *
 * A state more than an hour older than the judged hour (the site dropped out
 * of the sweep, or the lake stalled) doesn't carry its incident over: the
 * hour is judged as a new incident. Opening a new incident's card first
 * closes any card the site's ended incidents left open, so there is one open
 * card per site and the new one always notifies.
 */
export async function writeMemoryState(
  db: Kysely<Database>,
  input: MemoryStateInput,
): Promise<MemoryStateResult | null> {
  const { organizationId, siteId, hourStart, status } = input;
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtext(${`worker-memory:${organizationId}:${siteId}`})::bigint)`.execute(
      trx,
    );
    const row = await trx
      .selectFrom("worker_memory_state")
      .selectAll()
      .where("organization_id", "=", organizationId)
      .where("site_id", "=", siteId)
      .executeTakeFirst();
    if (row && row.hour.getTime() > hourStart.getTime()) return null;
    const rerun = row?.hour.getTime() === hourStart.getTime();
    const fresh = !!row && row.hour.getTime() >= hourStart.getTime() - HOUR_MS;
    const before = !row
      ? null
      : rerun
        ? row.prev_status
        : fresh
          ? row.status
          : null;
    const prev = isStatus(before) ? before : null;

    const alerts = new AlertStorage(trx);
    let card =
      fresh && row?.alert_id
        ? await alerts.get(organizationId, row.alert_id)
        : null;

    let opened = false;
    let escalated = false;
    const closed: string[] = [];
    const close = async (id: string, note: string) => {
      const done = await alerts.ack(organizationId, id, MEMORY_MONITOR_ACTOR, {
        note,
      });
      if (done) closed.push(id);
    };
    if (status !== "ok") {
      const action = memoryAction(status, card ? incidentOf(card.rule) : null);
      if (action !== "none") {
        // Whatever else the site has open belongs to this incident's warning
        // card (escalating) or to ended incidents: close it, so the new card
        // opens (one open card per site and rule) and is the one that shows.
        const open = await alerts.openSince(
          organizationId,
          WORKER_MEMORY_ALERT_SOURCE,
          siteId,
          new Date(0),
        );
        for (const a of open) {
          await close(
            a.id,
            action === "escalate" && a.id === card?.id
              ? "Escalated to critical: a critical alert opened for this incident."
              : "Superseded: a new memory incident on this site opened a new alert.",
          );
        }
        const next = await alerts.open({
          organizationId,
          source: WORKER_MEMORY_ALERT_SOURCE,
          subjectId: siteId,
          rule: RULE_OF[status],
          title: memoryAlertTitle(RULE_OF[status], input.place, input.verdict),
          body: memoryAlertBody(input.verdict),
          link: input.link,
          createdAt: hourStart,
        });
        if (next) {
          card = next;
          opened = true;
          escalated = action === "escalate";
        }
      }
    }

    const keep = fresh && row?.status === status;
    await trx
      .insertInto("worker_memory_state")
      .values({
        organization_id: organizationId,
        site_id: siteId,
        status,
        since: keep && row ? row.since : hourStart,
        hour: hourStart,
        prev_status: prev,
        alert_id: status === "ok" ? null : (card?.id ?? null),
      })
      .onConflict((oc) =>
        oc.columns(["organization_id", "site_id"]).doUpdateSet((eb) => ({
          status: eb.ref("excluded.status"),
          since: eb.ref("excluded.since"),
          hour: eb.ref("excluded.hour"),
          prev_status: eb.ref("excluded.prev_status"),
          alert_id: eb.ref("excluded.alert_id"),
        })),
      )
      .execute();

    return {
      prev,
      alert: status === "ok" ? null : card,
      opened,
      escalated,
      closed,
    };
  });
}

/**
 * The card the tick hands to the `alert_opened` automations: the one opened
 * for the judged hour (a new incident's, or its critical card), by this tick
 * or an earlier one in the hour; null for an incident whose card is older.
 * A run's workflow id is the alert's, so handing it again starts nothing twice.
 */
export function memoryDispatch(
  result: MemoryStateResult,
  hourStart: Date,
): Alert | null {
  const { alert } = result;
  return alert && alert.createdAt === hourStart.toISOString() ? alert : null;
}

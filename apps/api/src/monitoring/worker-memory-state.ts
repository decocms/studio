/**
 * One site's memory incident across the sweep's ticks, kept in
 * `worker_memory_state` as the order monitor keeps `order_monitor_state`.
 *
 * Each judged hour gets a status (ok, warning or critical) and the incident
 * gets one card: the first hour judged over a threshold opens it, even when
 * the overflows were already on before the sweep first looked (no "hour
 * before" to compare against); every hour after that adds nothing while the
 * incident lasts, except that a warning card turns critical in place when the
 * incident gets worse. An hour back under both thresholds ends the incident,
 * and the next crossing opens a new card.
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
 * What the hour does to the incident's card (`card`: the one the incident
 * already has, null when it has none yet):
 * - `open`: an incident without a card, or one that turned critical after its
 *   warning card was acked (the ack closed that card; critical needs eyes);
 * - `escalate`: critical while the open card says warning: the same card
 *   turns critical, no second card;
 * - `none`: nothing new, including an incident still on after its card was acked.
 */
export function memoryAction(
  now: MemoryStatus,
  card: { status: Incident; acked: boolean } | null,
): "none" | "open" | "escalate" {
  if (now === "ok") return "none";
  if (!card) return "open";
  if (now === "critical" && card.status === "warning") {
    return card.acked ? "open" : "escalate";
  }
  return "none";
}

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
  opened: boolean;
  escalated: boolean;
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
 * hour is judged afresh, and an open card the site still has is picked up
 * rather than duplicated.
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
    if (status !== "ok" && !card) {
      // An open card the site still has (from before a gap, or a state
      // lost): the incident's, worst first, rather than a second one.
      const open = await alerts.openSince(
        organizationId,
        WORKER_MEMORY_ALERT_SOURCE,
        siteId,
        new Date(0),
      );
      card =
        open.find((a) => a.rule === RULE_OF.critical) ??
        open.find((a) => a.rule === RULE_OF.warning) ??
        null;
    }

    let opened = false;
    let escalated = false;
    if (status !== "ok") {
      const action = memoryAction(
        status,
        card ? { status: incidentOf(card.rule), acked: !!card.ackedAt } : null,
      );
      const text = {
        rule: RULE_OF[status],
        title: memoryAlertTitle(RULE_OF[status], input.place, input.verdict),
        body: memoryAlertBody(input.verdict),
        link: input.link,
      };
      if (action === "open") {
        const next = await alerts.open({
          organizationId,
          source: WORKER_MEMORY_ALERT_SOURCE,
          subjectId: siteId,
          ...text,
          createdAt: hourStart,
        });
        if (next) {
          card = next;
          opened = true;
        }
      } else if (action === "escalate" && card) {
        card = await alerts.rewrite(organizationId, card.id, text);
        escalated = true;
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
    };
  });
}

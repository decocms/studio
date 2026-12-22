import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import { AlertStorage } from "../storage/alerts";
import {
  MEMORY_MONITOR_ACTOR,
  type MemoryStatus,
  memoryDispatch,
  writeMemoryState,
} from "./worker-memory-state";

const ORG = "org_memory_state";
const SITE = "site_1";
const HOUR = 3_600_000;
const H0 = new Date("2026-12-20T10:00:00.000Z");
const hourAt = (n: number) => new Date(H0.getTime() + n * HOUR);

describe("writeMemoryState", () => {
  let database: StudioDatabase;
  let alerts: AlertStorage;

  const judge = (n: number, status: MemoryStatus, overflows = 0) =>
    writeAt(hourAt(n), status, overflows);
  const writeAt = (hourStart: Date, status: MemoryStatus, overflows = 0) =>
    writeMemoryState(database.db, {
      organizationId: ORG,
      siteId: SITE,
      hourStart,
      status,
      verdict: { hour: hourStart.getUTCHours(), overflows, requests: 10_000 },
      place: "Shop",
      link: "/org/monitoring?date=2026-12-20",
    });

  const cards = async () =>
    (await alerts.list(ORG, { status: "all", limit: 100 })).alerts;
  const openCards = async () =>
    (await alerts.list(ORG, { status: "open", limit: 100 })).alerts;
  /** What the email sweep would send now (it claims what it returns). */
  const emailed = async () =>
    (await alerts.claimUnemailed(new Date(Date.now() - HOUR))).map(
      (a) => a.title,
    );

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    alerts = new AlertStorage(database.db);
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES (${ORG}, ${ORG}, ${ORG}, ${new Date().toISOString()})
    `.execute(database.db);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  test("alerts on the first hour judged, even if the incident was already on", async () => {
    const first = await judge(0, "warning", 30);
    expect(first).toMatchObject({ prev: null, opened: true });
    expect(first?.alert?.rule).toBe("memory_overflow");
    expect(first?.alert?.createdAt).toBe(H0.toISOString());
  });

  test("a sustained incident alerts once, also after an ack", async () => {
    await judge(0, "warning", 30);
    const [card] = await cards();
    await alerts.ack(ORG, card!.id, "someone");
    for (let n = 1; n <= 4; n++) {
      const r = await judge(n, "warning", 30);
      expect(r).toMatchObject({ prev: "warning", opened: false });
      expect(r?.alert?.id).toBe(card!.id);
    }
    expect(await cards()).toHaveLength(1);
  });

  test("a big spike opens one critical card, not a warning and a critical", async () => {
    const r = await judge(0, "critical", 60);
    expect(r?.opened).toBe(true);
    const all = await cards();
    expect(all.map((a) => a.rule)).toEqual(["memory_overflow_critical"]);
  });

  test("warning to critical in the same incident opens a critical card that is emailed and dispatched, and closes the warning", async () => {
    const warning = await judge(0, "warning", 30);
    expect(memoryDispatch(warning!, hourAt(0))?.id).toBe(warning!.alert!.id);
    expect(await emailed()).toEqual([
      "30 memory overflows on Shop since 10:00",
    ]);

    const up = await judge(1, "critical", 900);
    expect(up).toMatchObject({ opened: true, escalated: true });
    expect(up?.closed).toEqual([warning!.alert!.id]);
    const critical = up!.alert!;
    expect(critical.id).not.toBe(warning!.alert!.id);
    expect(critical).toMatchObject({
      rule: "memory_overflow_critical",
      title: "900 critical memory overflows on Shop since 11:00",
      createdAt: hourAt(1).toISOString(),
      ackedAt: null,
    });
    // Automation: the critical card is the one handed to alert_opened.
    expect(memoryDispatch(up!, hourAt(1))?.id).toBe(critical.id);
    // Email: the critical card goes out like any new alert.
    expect(await emailed()).toEqual([
      "900 critical memory overflows on Shop since 11:00",
    ]);
    // One open card: the warning was closed by the monitor, with a note.
    const open = await openCards();
    expect(open.map((a) => a.id)).toEqual([critical.id]);
    const closed = await alerts.get(ORG, warning!.alert!.id);
    expect(closed?.ackedBy).toBe(MEMORY_MONITOR_ACTOR);
    expect(closed?.ackNote).toContain("Escalated to critical");

    // Back to warning, then critical again: still the same incident, nothing new.
    expect(await judge(2, "warning", 30)).toMatchObject({ opened: false });
    expect(await judge(3, "critical", 900)).toMatchObject({ opened: false });
    expect(await cards()).toHaveLength(2);
    expect(await emailed()).toEqual([]);
  });

  test("an old ended warning left unacked never takes a new incident's critical: a fresh card opens and notifies", async () => {
    const tenDaysAgo = new Date(H0.getTime() - 10 * 24 * HOUR);
    const old = await writeAt(tenDaysAgo, "warning", 30);
    await writeAt(new Date(tenDaysAgo.getTime() + HOUR), "ok");
    await emailed(); // the old card's email went out back then

    const today = await judge(0, "critical", 900);
    expect(today).toMatchObject({ opened: true });
    const fresh = today!.alert!;
    expect(fresh.id).not.toBe(old!.alert!.id);
    expect(fresh).toMatchObject({
      rule: "memory_overflow_critical",
      createdAt: H0.toISOString(),
      ackedAt: null,
    });
    expect(memoryDispatch(today!, H0)?.id).toBe(fresh.id);
    expect(await emailed()).toEqual([
      "900 critical memory overflows on Shop since 10:00",
    ]);
    // The ended incident's card is closed, so one card is open.
    expect((await openCards()).map((a) => a.id)).toEqual([fresh.id]);
    expect(today?.closed).toEqual([old!.alert!.id]);
  });

  test("a new warning incident after a gap opens its own card, not the old open one", async () => {
    const first = await judge(0, "warning", 30);
    const later = await judge(5, "warning", 40);
    expect(later).toMatchObject({ prev: null, opened: true });
    expect(later?.alert?.id).not.toBe(first!.alert!.id);
    expect((await openCards()).map((a) => a.id)).toEqual([later!.alert!.id]);
  });

  test("re-judging the same hour opens nothing new, even after an ack", async () => {
    const first = await judge(0, "warning", 30);
    await alerts.ack(ORG, first!.alert!.id, "someone");
    const again = await judge(0, "warning", 30);
    expect(again).toMatchObject({ prev: null, opened: false });
    expect(again?.alert?.id).toBe(first!.alert!.id);
    expect(await cards()).toHaveLength(1);
  });

  test("an older hour than the one written is dropped", async () => {
    await judge(1, "ok");
    expect(await judge(0, "critical", 90)).toBeNull();
    expect(await cards()).toHaveLength(0);
  });

  test("an ok hour ends the incident; the next crossing opens a new card", async () => {
    const first = await judge(0, "warning", 30);
    await alerts.ack(ORG, first!.alert!.id, "someone");
    expect(await judge(1, "ok")).toMatchObject({
      prev: "warning",
      alert: null,
    });
    const next = await judge(2, "warning", 25);
    expect(next?.opened).toBe(true);
    expect(next?.alert?.id).not.toBe(first!.alert!.id);
    expect(await cards()).toHaveLength(2);
  });
});

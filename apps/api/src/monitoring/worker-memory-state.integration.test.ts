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
import { type MemoryStatus, writeMemoryState } from "./worker-memory-state";

const ORG = "org_memory_state";
const SITE = "site_1";
const HOUR = 3_600_000;
const H0 = new Date("2026-12-20T10:00:00.000Z");
const hourAt = (n: number) => new Date(H0.getTime() + n * HOUR);

describe("writeMemoryState", () => {
  let database: StudioDatabase;
  let alerts: AlertStorage;

  const judge = (n: number, status: MemoryStatus, overflows = 0) =>
    writeMemoryState(database.db, {
      organizationId: ORG,
      siteId: SITE,
      hourStart: hourAt(n),
      status,
      verdict: { hour: (10 + n) % 24, overflows, requests: 10_000 },
      place: "Shop",
      link: "/org/monitoring?date=2026-12-20",
    });

  const cards = async () =>
    (await alerts.list(ORG, { status: "all", limit: 100 })).alerts;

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

  test("warning to critical rewrites the same card in place", async () => {
    const opened = await judge(0, "warning", 30);
    const up = await judge(1, "critical", 70);
    expect(up).toMatchObject({ opened: false, escalated: true });
    expect(up?.alert?.id).toBe(opened!.alert!.id);
    const all = await cards();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      rule: "memory_overflow_critical",
      title: "70 critical memory overflows on Shop since 11:00",
      createdAt: H0.toISOString(),
    });
    // Back to warning keeps the card critical; nothing new opens.
    const down = await judge(2, "warning", 30);
    expect(down).toMatchObject({ opened: false, escalated: false });
    expect(await cards()).toHaveLength(1);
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

  test("after a gap, the site's open card is picked up, not duplicated", async () => {
    const first = await judge(0, "warning", 30);
    const later = await judge(5, "critical", 80);
    expect(later).toMatchObject({ prev: null, opened: false, escalated: true });
    expect(later?.alert?.id).toBe(first!.alert!.id);
    expect(await cards()).toHaveLength(1);
  });

  test("critical after the warning card was acked opens a critical card", async () => {
    const first = await judge(0, "warning", 30);
    await alerts.ack(ORG, first!.alert!.id, "someone");
    const up = await judge(1, "critical", 90);
    expect(up).toMatchObject({ opened: true, escalated: false });
    expect(up?.alert?.rule).toBe("memory_overflow_critical");
    expect(await cards()).toHaveLength(2);
  });
});

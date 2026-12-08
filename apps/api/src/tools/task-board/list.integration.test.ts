/**
 * TASK_BOARD_ITEM_LIST's filters against real Postgres: `parentId` and
 * `status` narrow the query itself, `fields: "compact"` shortens each card,
 * and a call without them answers as it always did.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { ConnectionStorage } from "../../storage/connection";
import { DemoBoardStorage } from "../../storage/demo-board";
import { RepositoryStorage } from "../../storage/repositories";
import { TaskBoardStorage } from "../../storage/task-board";
import { TASK_BOARD_ITEM_LIST } from "./list";

type ListInput = Parameters<typeof TASK_BOARD_ITEM_LIST.handler>[0];

describe("TASK_BOARD_ITEM_LIST filters", () => {
  let database: StudioDatabase;
  let taskBoard: TaskBoardStorage;
  let ctx: StudioContext;
  const suffix = randomUUID().slice(0, 8);
  const userId = `user_${suffix}`;
  const orgId = `org_${suffix}`;
  const orgSlug = `list-filters-${suffix}`;
  const otherOrgId = `org_other_${suffix}`;

  const ids = {} as Record<
    "epic" | "empty" | "todo" | "doing" | "done" | "grandchild" | "top",
    string
  >;

  const list = (input: Record<string, unknown>) =>
    TASK_BOARD_ITEM_LIST.handler(
      TASK_BOARD_ITEM_LIST.inputSchema.parse(input) as ListInput,
      ctx,
    );
  const idsOf = (items: { id: string }[]) => items.map((i) => i.id).sort();

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    taskBoard = new TaskBoardStorage(database.db);
    const now = new Date().toISOString();
    await sql`INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${userId}, ${`${userId}@example.test`}, false, 'List test', ${now}, ${now})`.execute(
      database.db,
    );
    await database.db
      .insertInto("organization")
      .values([
        { id: orgId, name: "List test", slug: orgSlug, createdAt: now },
        { id: otherOrgId, name: "Other", slug: otherOrgId, createdAt: now },
      ])
      .execute();

    const card = (
      title: string,
      extra: { status?: string; parentId?: string; isEpic?: boolean } = {},
      organizationId = orgId,
    ) =>
      taskBoard
        .create({ organizationId, title, by: userId, ...extra })
        .then((item) => item.id);
    ids.epic = await card("Epic", { isEpic: true });
    ids.empty = await card("Epic without cards", { isEpic: true });
    ids.todo = await card("To do", { parentId: ids.epic, status: "todo" });
    ids.doing = await card("Doing", {
      parentId: ids.epic,
      status: "in_progress",
    });
    ids.done = await card("Done", { parentId: ids.epic, status: "done" });
    ids.grandchild = await card("Under to do", {
      parentId: ids.todo,
      status: "in_progress",
    });
    ids.top = await card("Top level", { status: "in_progress" });
    await card("Another org's card", { status: "in_progress" }, otherOrgId);

    ctx = {
      auth: { user: { id: userId, email: `${userId}@example.test` } },
      organization: { id: orgId, slug: orgSlug, name: "List test" },
      db: database.db,
      storage: {
        taskBoard,
        connections: new ConnectionStorage(
          database.db,
          new CredentialVault("task-board-list-test"),
        ),
        repositories: new RepositoryStorage(database.db),
        demoBoard: new DemoBoardStorage(database.db),
      },
      access: {
        check: async () => {},
        getRole: () => "owner",
      },
    } as unknown as StudioContext;
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("validates its inputs", () => {
    const parse = (input: unknown) =>
      TASK_BOARD_ITEM_LIST.inputSchema.safeParse(input);
    expect(parse({}).success).toBe(true);
    expect(parse({}).data).toMatchObject({ fields: "full" });
    expect(parse({ status: [] }).success).toBe(false);
    expect(parse({ status: ["not_a_lane"] }).success).toBe(false);
    expect(parse({ status: "todo" }).success).toBe(false);
    expect(parse({ parentId: "" }).success).toBe(false);
    expect(parse({ fields: "short" }).success).toBe(false);
    expect(
      parse({ parentId: "x", status: ["todo", "done"], fields: "compact" })
        .success,
    ).toBe(true);
  });

  it("without filters, answers with the whole board in full", async () => {
    const out = await list({});
    expect(idsOf(out.items)).toEqual(idsOf(await taskBoard.list(orgId)));
    expect(idsOf(out.items)).toHaveLength(7);
    expect("compactItems" in out).toBe(false);
    expect(out.items[0]).toHaveProperty("threads");
  });

  it("parentId reads only the cards filed directly under it", async () => {
    const out = await list({ parentId: ids.epic });
    expect(idsOf(out.items)).toEqual([ids.todo, ids.doing, ids.done].sort());
  });

  it("a parent with no cards, or one that doesn't exist, reads nothing", async () => {
    expect((await list({ parentId: ids.empty })).items).toEqual([]);
    expect((await list({ parentId: ids.top })).items).toEqual([]);
    expect((await list({ parentId: "tbi_missing" })).items).toEqual([]);
  });

  it("status reads cards in any of the lanes named", async () => {
    expect(idsOf((await list({ status: ["in_progress"] })).items)).toEqual(
      [ids.doing, ids.grandchild, ids.top].sort(),
    );
    expect(idsOf((await list({ status: ["todo", "done"] })).items)).toEqual(
      [ids.todo, ids.done].sort(),
    );
    expect((await list({ status: ["qa"] })).items).toEqual([]);
    // A lane named twice is the same lane.
    expect(idsOf((await list({ status: ["done", "done"] })).items)).toEqual([
      ids.done,
    ]);
  });

  it("parentId and status combine", async () => {
    expect(
      idsOf(
        (await list({ parentId: ids.epic, status: ["in_progress", "todo"] }))
          .items,
      ),
    ).toEqual([ids.todo, ids.doing].sort());
    expect(
      (await list({ parentId: ids.epic, status: ["archived"] })).items,
    ).toEqual([]);
  });

  it("never reads another organization's cards", async () => {
    const out = await list({ status: ["in_progress"] });
    expect(out.items.every((i) => i.organizationId === orgId)).toBe(true);
  });

  it("compact returns each card in a few fields, items empty", async () => {
    const out = await list({ parentId: ids.epic, fields: "compact" });
    expect(out.items).toEqual([]);
    const doing = out.compactItems?.find((i) => i.id === ids.doing);
    const stored = await taskBoard.getById(ids.doing, orgId);
    expect(doing).toEqual({
      id: ids.doing,
      key: expect.stringMatching(/^LIST-\d{2,}$/),
      title: "Doing",
      status: "in_progress",
      assigneeId: null,
      parentId: ids.epic,
      isEpic: false,
      updatedAt: stored?.updatedAt ?? "",
    });
    expect(idsOf(out.compactItems ?? [])).toEqual(
      [ids.todo, ids.doing, ids.done].sort(),
    );
    expect(
      (await list({ parentId: ids.empty, fields: "compact" })).compactItems,
    ).toEqual([]);
  });

  it("storage reads no lane when handed none", async () => {
    expect(await taskBoard.list(orgId, { statuses: [] })).toEqual([]);
  });
});

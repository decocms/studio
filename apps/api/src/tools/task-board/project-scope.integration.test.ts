/**
 * A custom role can be limited to some projects, and so can the address of a
 * request (`/api/:org/mcp/board/<id>`): the board's list leaves out the cards
 * of the others. The tools that take a card's id, or a comment's, answer for
 * such a card as for one that doesn't exist, and change nothing.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "kysely";
import { TASK_BOARD_ITEM_PRS_UPDATED_EVENT } from "@decocms/shared/task-board";
import type { StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { type SSEEvent, sseHub } from "../../event-bus";
import { AlertStorage } from "../../storage/alerts";
import { createAutomationsStorage } from "../../storage/automations";
import { ConnectionStorage } from "../../storage/connection";
import { DemoBoardStorage } from "../../storage/demo-board";
import { NotificationStorage } from "../../storage/notifications";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import { RepositoryStorage } from "../../storage/repositories";
import { TaskBoardStorage } from "../../storage/task-board";
import {
  OrgScopedThreadStorage,
  SqlThreadStorage,
} from "../../storage/threads";
import { VirtualMCPStorage } from "../../storage/virtual";
import { ALERT_ACK } from "../alerts/ack";
import {
  NOTIFICATION_SUBSCRIPTION_LIST,
  NOTIFICATION_SUBSCRIPTION_SET,
} from "../notifications/subscriptions";
import { TASK_BOARD_ACTIVITY_LIST } from "./activity";
import { findChangeRequestIn } from "./change-request-extract";
import {
  TASK_BOARD_COMMENT_CREATE,
  TASK_BOARD_COMMENT_DELETE,
  TASK_BOARD_COMMENT_LIST,
  TASK_BOARD_COMMENT_UPDATE,
} from "./comments";
import { TASK_BOARD_ITEM_CREATE } from "./create";
import { TASK_BOARD_ITEM_DELETE } from "./delete";
import { findDuplicateTask } from "./duplicate-check";
import { TASK_BOARD_PROMOTE_TO_PRODUCTION } from "./promote-to-production";
import { refreshItemPrCards, TASK_BOARD_ITEM_PRS_GET } from "./prs-get";
import { TASK_BOARD_ITEM_RERUN } from "./rerun";
import { TASK_BOARD_RESOLVE_CONFLICT } from "./resolve-conflict";
import { TASK_BOARD_REVIEW_DECISION } from "./review-decision";
import { TASK_BOARD_RUN_REVIEWER } from "./run-reviewer";
import { taskRunContextStore } from "./task-run-context";
import { TASK_BOARD_ITEM_UPDATE } from "./update";

const ORG = "org_card_scope";
/** Its only card is in the hidden project. */
const HIDDEN_ONLY_ORG = "org_card_scope_hidden_only";
const USER = "user_card_scope";
const OPEN = "vir_card_scope_open";
const HIDDEN = "vir_card_scope_hidden";
const PR = findChangeRequestIn("https://github.com/acme/site/pull/7")!;

/** What the board attributes a card to a project by. */
type Attribution = "stamp" | "repo" | "chat";

interface Card {
  id: string;
  commentId: string;
}
const NO_CARD: Card = { id: "board_none", commentId: "cmt_none" };

interface CardTool {
  call: (card: Card, ctx: StudioContext) => Promise<unknown>;
  /** Its answer when there is no such card. */
  missing: (card: Card) => unknown;
  /** Part of its answer for a card the member may see. A tool that would start
   *  a run or a merge stops at its next rule. */
  found: object;
  /** That answer needs a pull request on the card. */
  pr?: boolean;
}

const answer = (call: Promise<unknown>) =>
  call.catch((error: unknown) => ({ error: String(error) }));

const notFound = ({ id }: Card) => ({
  error: `Error: Task board item not found: ${id}`,
});
const notFoundWithoutId = () => ({ error: "Error: Task board item not found" });
const refusal = (message: string) => ({
  error: expect.stringContaining(message),
});

describe("a caller limited to some projects, on the card tools", () => {
  let database: StudioDatabase;
  let taskBoard: TaskBoardStorage;
  let threads: SqlThreadStorage;
  let notifications: NotificationStorage;
  let alerts: AlertStorage;
  let storage: Record<string, unknown>;
  let ownChatId: string;

  /** A member of `role`, read from the database as for a browser session. */
  const as = (role: "limited" | "unlimited", organizationId = ORG) =>
    ({
      auth: { user: { id: USER, email: "scope@board.test", name: USER } },
      organization: {
        id: organizationId,
        slug: organizationId,
        name: organizationId,
      },
      db: database.db,
      storage,
      access: { check: async () => {}, getRole: () => role },
    }) as unknown as StudioContext;

  /** Who doesn't see the hidden project. */
  const limitedBy: Record<string, () => StudioContext> = {
    "their role": () => as("limited"),
    "the address": () => ({
      ...as("unlimited"),
      addressedProjects: [OPEN],
    }),
  };

  const newCard = async (
    project: string,
    by: Attribution,
    pr = false,
  ): Promise<Card> => {
    const { id } = await taskBoard.create({
      organizationId: ORG,
      title: "a card",
      status: "todo",
      virtualMcpId: by === "stamp" ? project : null,
      repo: by === "repo" ? project : null,
      by: USER,
    });
    if (by === "chat") {
      const chat = await threads.create({
        organization_id: ORG,
        created_by: USER,
        title: "a chat",
        virtual_mcp_id: project,
      });
      await taskBoard.linkThread(id, chat.id, ORG);
    }
    if (pr) {
      await taskBoard.linkPr({
        taskBoardItemId: id,
        organizationId: ORG,
        url: PR.url,
        prNumber: PR.number,
        repo: PR.repo,
      });
    }
    await taskBoard.recordActivity({
      taskBoardItemId: id,
      action: "created",
      actorId: USER,
    });
    await notifications.setSubscribed(USER, id, true);
    const comment = await taskBoard.createComment({
      taskBoardItemId: id,
      organizationId: ORG,
      authorId: USER,
      body: "first",
    });
    return { id, commentId: comment!.id };
  };

  const stateOf = ({ id }: Card) =>
    Promise.all([
      taskBoard.getById(id, ORG),
      taskBoard.listComments(id, ORG),
      taskBoard.listActivity(id, ORG),
      taskBoard.listPrs(id, ORG),
      notifications.listSubscribers(id),
    ]);

  const tools: Record<string, CardTool> = {
    TASK_BOARD_ITEM_UPDATE: {
      call: ({ id }, ctx) =>
        TASK_BOARD_ITEM_UPDATE.handler({ id, title: "renamed" }, ctx),
      missing: notFound,
      found: { item: { title: "renamed" } },
    },
    "TASK_BOARD_ITEM_UPDATE, linking a chat": {
      call: ({ id }, ctx) =>
        TASK_BOARD_ITEM_UPDATE.handler({ id, linkThreadId: ownChatId }, ctx),
      missing: notFound,
      found: { item: { threads: [{ title: "own chat" }] } },
    },
    "TASK_BOARD_ITEM_UPDATE, linking a pull request": {
      call: ({ id }, ctx) =>
        TASK_BOARD_ITEM_UPDATE.handler({ id, prUrl: PR.url }, ctx),
      missing: notFound,
      found: { item: { title: "a card" } },
    },
    TASK_BOARD_ITEM_DELETE: {
      call: ({ id }, ctx) => TASK_BOARD_ITEM_DELETE.handler({ id }, ctx),
      missing: notFound,
      found: { success: true },
    },
    TASK_BOARD_ITEM_RERUN: {
      call: ({ id }, ctx) => TASK_BOARD_ITEM_RERUN.handler({ id }, ctx),
      missing: notFound,
      found: refusal("Only a task assigned to the Super Agent"),
    },
    TASK_BOARD_RUN_REVIEWER: {
      call: ({ id }, ctx) => TASK_BOARD_RUN_REVIEWER.handler({ id }, ctx),
      missing: notFound,
      found: refusal("no pull request to review"),
    },
    TASK_BOARD_RESOLVE_CONFLICT: {
      call: ({ id }, ctx) =>
        TASK_BOARD_RESOLVE_CONFLICT.handler({ id, prNumber: 7 }, ctx),
      missing: notFound,
      found: refusal("Pull request #7 is not linked"),
    },
    TASK_BOARD_PROMOTE_TO_PRODUCTION: {
      call: ({ id }, ctx) =>
        TASK_BOARD_PROMOTE_TO_PRODUCTION.handler({ taskBoardItemId: id }, ctx),
      missing: notFound,
      found: refusal("not ready to ship"),
    },
    TASK_BOARD_REVIEW_DECISION: {
      call: ({ id }, ctx) =>
        TASK_BOARD_REVIEW_DECISION.handler(
          {
            taskBoardItemId: id,
            reviewer: "reviewer",
            decision: "approve",
            notes: "checked",
          },
          ctx,
        ),
      missing: notFound,
      found: { status: "todo" },
    },
    TASK_BOARD_ITEM_PRS_GET: {
      call: ({ id }, ctx) =>
        TASK_BOARD_ITEM_PRS_GET.handler({ taskBoardItemId: id }, ctx),
      missing: () => ({ prs: [] }),
      found: { prs: [{ number: 7 }] },
      pr: true,
    },
    TASK_BOARD_ACTIVITY_LIST: {
      call: ({ id }, ctx) =>
        TASK_BOARD_ACTIVITY_LIST.handler({ taskBoardItemId: id }, ctx),
      missing: () => ({ activity: [] }),
      found: { activity: [{ action: "created" }] },
    },
    TASK_BOARD_COMMENT_LIST: {
      call: ({ id }, ctx) =>
        TASK_BOARD_COMMENT_LIST.handler({ taskBoardItemId: id }, ctx),
      missing: () => ({ comments: [] }),
      found: { comments: [{ body: "first" }] },
    },
    TASK_BOARD_COMMENT_CREATE: {
      call: ({ id }, ctx) =>
        TASK_BOARD_COMMENT_CREATE.handler(
          { taskBoardItemId: id, body: "second" },
          ctx,
        ),
      missing: notFoundWithoutId,
      found: { comment: { body: "second" } },
    },
    TASK_BOARD_COMMENT_UPDATE: {
      call: ({ commentId }, ctx) =>
        TASK_BOARD_COMMENT_UPDATE.handler(
          { id: commentId, body: "edited" },
          ctx,
        ),
      missing: () => ({
        error:
          "Error: Comment not found, or you can only edit your own comments",
      }),
      found: { comment: { body: "edited" } },
    },
    TASK_BOARD_COMMENT_DELETE: {
      call: ({ commentId }, ctx) =>
        TASK_BOARD_COMMENT_DELETE.handler({ id: commentId }, ctx),
      missing: () => ({ success: false }),
      found: { success: true },
    },
    NOTIFICATION_SUBSCRIPTION_SET: {
      call: ({ id }, ctx) =>
        NOTIFICATION_SUBSCRIPTION_SET.handler(
          { taskBoardItemId: id, subscribed: false },
          ctx,
        ),
      missing: notFoundWithoutId,
      found: { subscribed: false },
    },
    NOTIFICATION_SUBSCRIPTION_LIST: {
      call: ({ id }, ctx) =>
        NOTIFICATION_SUBSCRIPTION_LIST.handler({ taskBoardItemId: id }, ctx),
      missing: notFoundWithoutId,
      found: { userIds: [USER] },
    },
    ALERT_ACK: {
      call: async ({ id }, ctx) => {
        const alert = await alerts.open({
          organizationId: ORG,
          source: "card-scope",
          subjectId: crypto.randomUUID(),
          rule: "errors",
          title: "Errors went up",
        });
        return ALERT_ACK.handler({ id: alert!.id, taskBoardItemId: id }, ctx);
      },
      missing: notFoundWithoutId,
      found: { alert: { ackedBy: USER } },
    },
  };

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    const { db } = database;
    taskBoard = new TaskBoardStorage(db);
    threads = new SqlThreadStorage(db);
    notifications = new NotificationStorage(db);
    alerts = new AlertStorage(db);
    const virtualMcps = new VirtualMCPStorage(db);
    storage = {
      taskBoard,
      notifications,
      alerts,
      virtualMcps,
      threads: new OrgScopedThreadStorage(threads, ORG),
      automations: createAutomationsStorage(db),
      connections: new ConnectionStorage(
        db,
        new CredentialVault("card-scope-test"),
      ),
      demoBoard: new DemoBoardStorage(db),
      organizationSettings: new OrganizationSettingsStorage(db),
      repositories: new RepositoryStorage(db),
    };

    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${USER}, 'scope@board.test', false, ${USER}, ${now}, ${now})
    `.execute(db);
    const addProject = (organizationId: string, id: string) =>
      virtualMcps.create(
        organizationId,
        USER,
        { title: id, connections: [], status: "active", pinned: false },
        { id },
      );
    for (const org of [ORG, HIDDEN_ONLY_ORG]) {
      await sql`
        INSERT INTO "organization" (id, name, slug, "createdAt")
        VALUES (${org}, ${org}, ${org}, ${now})
      `.execute(db);
      for (const [role, permission] of [
        ["limited", { projects: [OPEN] }],
        ["unlimited", {}],
      ] as const) {
        await sql`
          INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
          VALUES (${crypto.randomUUID()}, ${org}, ${role}, ${JSON.stringify(permission)}, ${now})
        `.execute(db);
      }
    }
    await addProject(ORG, OPEN);
    await addProject(ORG, HIDDEN);
    await addProject(HIDDEN_ONLY_ORG, "vir_card_scope_other");
    const ownChat = await threads.create({
      organization_id: ORG,
      created_by: USER,
      title: "own chat",
    });
    ownChatId = ownChat.id;
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  for (const [name, { call, missing, found, pr }] of Object.entries(tools)) {
    for (const [limit, context] of Object.entries(limitedBy)) {
      it(`${name}: a card hidden by ${limit} answers as a missing one and stays as it was`, async () => {
        const limited = context();
        expect(await answer(call(NO_CARD, limited))).toEqual(missing(NO_CARD));
        for (const by of ["stamp", "repo", "chat"] as const) {
          const hidden = await newCard(HIDDEN, by, pr);
          const before = await stateOf(hidden);
          expect(await answer(call(hidden, limited))).toEqual(missing(hidden));
          expect(await stateOf(hidden)).toEqual(before);
        }
      });
    }

    it(`${name}: works on the cards a member may see`, async () => {
      for (const context of Object.values(limitedBy)) {
        const open = await newCard(OPEN, "stamp", pr);
        expect(await answer(call(open, context()))).toMatchObject(found);
      }
      for (const project of [OPEN, HIDDEN]) {
        const card = await newCard(project, "stamp", pr);
        expect(await answer(call(card, as("unlimited")))).toMatchObject(found);
      }
    });
  }

  it("a hidden card is no parent, for a new card or an existing one", async () => {
    const limited = as("limited");
    const parent = await newCard(HIDDEN, "stamp");
    const { id } = await newCard(OPEN, "stamp");
    for (const parentId of [parent.id, NO_CARD.id]) {
      const refused = {
        error: `TaskBoardHierarchyError: Parent card not found: ${parentId}`,
      };
      expect(
        await answer(
          TASK_BOARD_ITEM_CREATE.handler({ title: "child", parentId }, limited),
        ),
      ).toEqual(refused);
      expect(
        await answer(TASK_BOARD_ITEM_UPDATE.handler({ id, parentId }, limited)),
      ).toEqual(refused);

      const epic = { parentId, isEpic: true };
      const refusedEpic = {
        error: "TaskBoardHierarchyError: An epic can't have a parent.",
      };
      expect(
        await answer(
          TASK_BOARD_ITEM_CREATE.handler({ title: "epic", ...epic }, limited),
        ),
      ).toEqual(refusedEpic);
      expect(
        await answer(TASK_BOARD_ITEM_UPDATE.handler({ id, ...epic }, limited)),
      ).toEqual(refusedEpic);
    }

    const { item } = await TASK_BOARD_ITEM_UPDATE.handler(
      { id, parentId: parent.id },
      as("unlimited"),
    );
    expect(item.parentId).toBe(parent.id);
    // The dialog resends the parent with every autosave.
    const renamed = await TASK_BOARD_ITEM_UPDATE.handler(
      { id, parentId: parent.id, title: "renamed" },
      limited,
    );
    expect(renamed.item).toMatchObject({
      title: "renamed",
      parentId: parent.id,
    });
  });

  it("the duplicate check compares a draft only with the cards a member may see", async () => {
    await taskBoard.create({
      organizationId: HIDDEN_ONLY_ORG,
      title: "Fix the checkout button",
      virtualMcpId: "vir_card_scope_other",
      by: USER,
    });
    const check = (role: "limited" | "unlimited") =>
      findDuplicateTask(as(role, HIDDEN_ONLY_ORG), HIDDEN_ONLY_ORG, {
        title: "Fix the checkout button",
      });
    expect(await check("limited")).toEqual({ status: "no_match" });
    // It has a card to compare, and no model to ask.
    expect(await check("unlimited")).toMatchObject({ status: "skipped" });
  });

  it("a run's key comments on its card and moves it whatever its member's role", async () => {
    const { id } = await newCard(HIDDEN, "stamp");
    const run = await threads.create({
      organization_id: ORG,
      created_by: USER,
      title: "a run",
      virtual_mcp_id: HIDDEN,
    });
    const member = as("limited");
    const ctx = {
      ...member,
      auth: {
        ...member.auth,
        apiKey: { id: "key_run", name: "run", userId: USER },
      },
    } as unknown as StudioContext;
    await taskRunContextStore.run({ threadId: run.id }, async () => {
      const { comment } = await TASK_BOARD_COMMENT_CREATE.handler(
        { taskBoardItemId: id, body: "done" },
        ctx,
      );
      expect(comment.threadId).toBe(run.id);
      const { item } = await TASK_BOARD_ITEM_UPDATE.handler(
        { id, status: "in_progress" },
        ctx,
      );
      expect(item.status).toBe("in_progress");
    });
  });

  it("a pull request update says which projects its card belongs to", async () => {
    const events: SSEEvent[] = [];
    const listener = sseHub.add({
      id: "card-scope",
      organizationId: ORG,
      typePatterns: [TASK_BOARD_ITEM_PRS_UPDATED_EVENT],
      push: (event) => events.push(event),
    });
    try {
      const { id } = await newCard(HIDDEN, "chat", true);
      const card = await taskBoard.getById(id, ORG);
      await refreshItemPrCards(as("unlimited"), ORG, card!);
      expect(events.map((event) => event.data)).toMatchObject([
        {
          id,
          prs: [{ number: 7 }],
          card: {
            virtualMcpId: null,
            repo: null,
            threads: [{ virtualMcpId: HIDDEN }],
          },
        },
      ]);
    } finally {
      sseHub.remove(ORG, listener!);
    }
  });
});

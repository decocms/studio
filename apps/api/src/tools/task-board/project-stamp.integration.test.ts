/**
 * Real-Postgres coverage for stamping a card with its project
 * (`task_board_items.virtual_mcp_id`): the project must be this org's and
 * within the caller's project scope, the card takes the project's repository
 * when it names none, the built-in automations run the card as the project when
 * the member they act as may use it and the card keeps its repository, and
 * deleting the project releases the card and its runs.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { getDecopilotId } from "@decocms/shared/sdk";
import { sql } from "kysely";
import { agentForCard } from "../../automations/card-agent";
import {
  ensureBuiltinAutomations,
  IMPLEMENTER_SYSTEM_KEY,
} from "../../automations/builtin";
import type { StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { getSettings, setGlobalSettings } from "../../settings";
import { createAutomationsStorage } from "../../storage/automations";
import { ConnectionStorage } from "../../storage/connection";
import { GitProviderAccountStorage } from "../../storage/git-provider-accounts";
import { RepositoryStorage } from "../../storage/repositories";
import { TaskBoardStorage } from "../../storage/task-board";
import { SqlThreadStorage } from "../../storage/threads";
import { VirtualMCPStorage } from "../../storage/virtual";
import { TASK_BOARD_ITEM_CREATE } from "./create";
import { TASK_BOARD_ITEM_UPDATE } from "./update";

const ORG = "org_stamp_1";
const OTHER_ORG = "org_stamp_2";
const USER = "user_stamp_1";

const BUILTIN = {
  system_key: IMPLEMENTER_SYSTEM_KEY,
  virtual_mcp_id: getDecopilotId(ORG),
};

const SHARED_REPO = {
  url: "https://github.com/acme/storefront",
  owner: "acme",
  name: "storefront",
};

describe("project stamp on task board cards", () => {
  let database: StudioDatabase;
  let taskBoard: TaskBoardStorage;
  let virtualMcps: VirtualMCPStorage;
  let connections: ConnectionStorage;
  let repositories: RepositoryStorage;
  let gitProviderAccounts: GitProviderAccountStorage;
  let repositoryId: string;
  let role = "owner";
  let permissions: Record<string, string[]> | undefined;

  const insertProject = async (
    id: string,
    organizationId: string,
    repository: typeof SHARED_REPO | null,
    status: "active" | "inactive" = "active",
  ) => {
    const now = new Date().toISOString();
    await database.db
      .insertInto("connections")
      .values({
        id,
        organization_id: organizationId,
        created_by: USER,
        updated_by: null,
        title: id,
        description: null,
        icon: null,
        app_name: null,
        app_id: null,
        slug: null,
        connection_type: "VIRTUAL",
        connection_url: `virtual://${id}`,
        connection_token: null,
        connection_headers: null,
        oauth_config: null,
        configuration_state: null,
        configuration_scopes: null,
        metadata: JSON.stringify(
          repository ? { githubRepo: { ...repository, repositoryId } } : {},
        ),
        bindings: null,
        status,
        pinned: false,
        created_at: now,
        updated_at: now,
      })
      .execute();
  };

  /** Someone in ORG; a role other than the built-in ones needs its row. */
  const insertMember = async (userId: string, role: string) => {
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${userId}, ${`${userId}@test.com`}, false, ${userId}, ${now}, ${now})
      ON CONFLICT (id) DO NOTHING
    `.execute(database.db);
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES (${`member_${userId}`}, ${userId}, ${ORG}, ${role}, ${now})
    `.execute(database.db);
  };

  const ctx = () =>
    ({
      db: database.db,
      timings: {
        measure: async <T>(_name: string, cb: () => Promise<T>) => await cb(),
      },
      auth: {
        user: { id: USER, email: "stamp@test.com", name: USER },
        permissions,
        permissionsOrganizationId: ORG,
      },
      organization: { id: ORG, slug: ORG, name: ORG },
      storage: {
        taskBoard,
        virtualMcps,
        connections,
        repositories,
        gitProviderAccounts,
        notifications: { notifyMentions: async () => {} },
      },
      access: {
        granted: () => true,
        check: async () => {},
        grant: () => {},
        setToolName: () => {},
        getRole: () => role,
      },
      metadata: { requestId: "req_test", timestamp: new Date() },
    }) as unknown as StudioContext;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    const now = new Date().toISOString();
    for (const org of [ORG, OTHER_ORG]) {
      await sql`
        INSERT INTO "organization" (id, name, slug, "createdAt")
        VALUES (${org}, ${org}, ${org}, ${now})
      `.execute(database.db);
    }
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${USER}, 'stamp@test.com', false, ${USER}, ${now}, ${now})
    `.execute(database.db);
    await insertMember(USER, "owner");
    taskBoard = new TaskBoardStorage(database.db);
    virtualMcps = new VirtualMCPStorage(database.db);
    connections = new ConnectionStorage(
      database.db,
      new CredentialVault(CredentialVault.generateKey()),
    );
    repositories = new RepositoryStorage(database.db);
    gitProviderAccounts = new GitProviderAccountStorage(database.db);
    ({ id: repositoryId } = await database.db
      .insertInto("repositories")
      .values({
        organization_id: ORG,
        provider: "github",
        host: "github.com",
        path: "acme/storefront",
        web_url: SHARED_REPO.url,
      })
      .returning("id")
      .executeTakeFirstOrThrow());
    await insertProject("vir_north", ORG, SHARED_REPO);
    await insertProject("vir_south", ORG, SHARED_REPO);
    await insertProject("vir_ideas", ORG, null);
    await insertProject("vir_foreign", OTHER_ORG, SHARED_REPO);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("stamps the project and takes its repository when none is named", async () => {
    const { item } = await TASK_BOARD_ITEM_CREATE.handler(
      { title: "north card", virtualMcpId: "vir_north" },
      ctx(),
    );
    expect(item).toMatchObject({
      virtualMcpId: "vir_north",
      repo: "acme/storefront",
      repositoryId,
    });
    const reread = await taskBoard.getById(item.id, ORG);
    expect(reread?.virtualMcpId).toBe("vir_north");
  });

  it("keeps an explicit repository and drops an id that names another", async () => {
    const { item } = await TASK_BOARD_ITEM_CREATE.handler(
      { title: "elsewhere", virtualMcpId: "vir_north", repo: "acme/other" },
      ctx(),
    );
    expect(item).toMatchObject({
      virtualMcpId: "vir_north",
      repo: "acme/other",
      repositoryId: null,
    });
  });

  it("stamps a project with no repository", async () => {
    const { item } = await TASK_BOARD_ITEM_CREATE.handler(
      { title: "idea", virtualMcpId: "vir_ideas" },
      ctx(),
    );
    expect(item).toMatchObject({ virtualMcpId: "vir_ideas", repo: null });
  });

  it("refuses another org's project and an unknown one", async () => {
    for (const virtualMcpId of ["vir_foreign", "vir_missing"]) {
      await expect(
        TASK_BOARD_ITEM_CREATE.handler({ title: "nope", virtualMcpId }, ctx()),
      ).rejects.toThrow(`Project not found: ${virtualMcpId}`);
    }
  });

  it("refuses a project outside the caller's role scope", async () => {
    role = "project-scoped";
    permissions = { projects: ["vir_north"] };
    try {
      await expect(
        TASK_BOARD_ITEM_CREATE.handler(
          { title: "nope", virtualMcpId: "vir_south" },
          ctx(),
        ),
      ).rejects.toThrow("Project not found: vir_south");
      const { item } = await TASK_BOARD_ITEM_CREATE.handler(
        { title: "allowed", virtualMcpId: "vir_north" },
        ctx(),
      );
      expect(item.virtualMcpId).toBe("vir_north");
    } finally {
      role = "owner";
      permissions = undefined;
    }
  });

  it("moves a card between projects and clears it", async () => {
    const { item } = await TASK_BOARD_ITEM_CREATE.handler(
      { title: "mover", repo: "acme/storefront" },
      ctx(),
    );
    expect(item.virtualMcpId).toBeNull();

    const moved = await TASK_BOARD_ITEM_UPDATE.handler(
      { id: item.id, virtualMcpId: "vir_south" },
      ctx(),
    );
    expect(moved.item).toMatchObject({
      virtualMcpId: "vir_south",
      repo: "acme/storefront",
      repositoryId,
    });

    await expect(
      TASK_BOARD_ITEM_UPDATE.handler(
        { id: item.id, virtualMcpId: "vir_foreign" },
        ctx(),
      ),
    ).rejects.toThrow("Project not found: vir_foreign");

    // The dialog resends the unchanged project with every autosave.
    const renamed = await TASK_BOARD_ITEM_UPDATE.handler(
      {
        id: item.id,
        title: "renamed",
        virtualMcpId: "vir_south",
        repo: "acme/storefront",
      },
      ctx(),
    );
    expect(renamed.item).toMatchObject({
      virtualMcpId: "vir_south",
      repositoryId,
    });

    const cleared = await TASK_BOARD_ITEM_UPDATE.handler(
      { id: item.id, virtualMcpId: null, repo: null },
      ctx(),
    );
    expect(cleared.item).toMatchObject({
      virtualMcpId: null,
      repo: null,
      repositoryId: null,
    });
  });

  /** A card in `project`, as a run on it reads it. */
  const cardIn = async (project: string | null, repo?: string) => {
    const { item } = await TASK_BOARD_ITEM_CREATE.handler(
      {
        title: "to run",
        ...(project ? { virtualMcpId: project } : {}),
        ...(repo ? { repo } : {}),
      },
      ctx(),
    );
    return (await taskBoard.getById(item.id, ORG))!;
  };

  it("runs a built-in as the card's project", async () => {
    const card = await cardIn("vir_north");
    const run = await agentForCard(ctx(), BUILTIN, card);
    expect(run.agentId).toBe("vir_north");
    expect(run.project?.id).toBe("vir_north");
    expect(run.card).toBe(card);
  });

  it("runs a built-in as the project on another repository only when that one is linked", async () => {
    const settings = getSettings();
    setGlobalSettings({ ...settings, agentSandboxEnabled: true });
    try {
      const card = await cardIn("vir_north", "acme/other");
      expect(await agentForCard(ctx(), BUILTIN, card)).toEqual({
        agentId: BUILTIN.virtual_mcp_id,
        card,
        project: null,
      });
      // A project with no repository has none to clone in its place.
      const idea = await cardIn("vir_ideas", "acme/other");
      expect((await agentForCard(ctx(), BUILTIN, idea)).agentId).toBe(
        "vir_ideas",
      );

      const account = await gitProviderAccounts.upsert({
        organizationId: ORG,
        type: "github",
        host: "github.com",
        authKind: "token",
        externalAccountId: "1",
        login: "acme",
      });
      await repositories.upsert({
        organizationId: ORG,
        ref: { provider: "github", host: "github.com", path: "acme/other" },
        accountId: account.id,
      });
      const run = await agentForCard(ctx(), BUILTIN, card);
      expect(run.agentId).toBe("vir_north");
      expect(run.card).toBe(card);
    } finally {
      setGlobalSettings(settings);
    }
  });

  it("runs a card that names no repository on its project's", async () => {
    const card = await cardIn("vir_north");
    const run = await agentForCard(ctx(), BUILTIN, {
      ...card,
      repo: null,
      repositoryId: null,
    });
    expect(run.card).toEqual(card);
    expect(run.card).toMatchObject({ repo: "acme/storefront", repositoryId });

    const idea = await cardIn("vir_ideas");
    expect(await agentForCard(ctx(), BUILTIN, idea)).toMatchObject({
      agentId: "vir_ideas",
      card: { repo: null, repositoryId: null },
    });
  });

  it("runs a built-in as the Super Agent when the card has no usable project", async () => {
    await insertProject("vir_paused", ORG, SHARED_REPO, "inactive");
    const card = await cardIn(null);
    for (const virtualMcpId of [
      null,
      "vir_paused",
      "vir_foreign",
      "vir_missing",
    ]) {
      const stamped = { ...card, virtualMcpId };
      expect(await agentForCard(ctx(), BUILTIN, stamped)).toEqual({
        agentId: BUILTIN.virtual_mcp_id,
        card: stamped,
        project: null,
      });
    }
  });

  it("runs a built-in as the project only for a member whose role covers it", async () => {
    const now = new Date().toISOString();
    for (const [role, permission] of [
      ["north-only", { projects: ["vir_north"] }],
      ["south-only", { projects: ["vir_south"] }],
      ["no-projects", { projects: [] }],
      ["unscoped", { self: ["TASK_BOARD_ITEM_LIST"] }],
    ] as const) {
      await sql`
        INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
        VALUES (${`role_${role}`}, ${ORG}, ${role}, ${JSON.stringify(permission)}, ${now})
      `.execute(database.db);
      await insertMember(`user_${role}`, role);
    }
    await insertMember("user_builtin", "user");
    await insertMember("user_both", "south-only,north-only");

    // Made by an owner: who the run acts as is who the card is assigned by.
    const card = await cardIn("vir_north");
    const runFor = async (assignedBy: string | null) => {
      const assigned = { ...card, assignedBy };
      const run = await agentForCard(ctx(), BUILTIN, assigned);
      if (!run.project) {
        expect(run).toEqual({
          agentId: BUILTIN.virtual_mcp_id,
          card: assigned,
          project: null,
        });
      }
      return run.agentId;
    };
    for (const member of [
      null,
      USER,
      "user_builtin",
      "user_unscoped",
      "user_north-only",
      "user_both",
    ]) {
      expect(await runFor(member)).toBe("vir_north");
    }
    for (const member of [
      "user_south-only",
      "user_no-projects",
      "user_not_in_the_org",
    ]) {
      expect(await runFor(member)).toBe(BUILTIN.virtual_mcp_id);
    }
  });

  it("runs an automation someone made as the agent they gave it", async () => {
    const card = await cardIn("vir_north");
    const automation = { system_key: null, virtual_mcp_id: "vir_south" };
    expect(await agentForCard(ctx(), automation, card)).toEqual({
      agentId: "vir_south",
      card,
      project: null,
    });
  });

  /** The trigger of the org's built-in Implementer. */
  const implementerTrigger = async () => {
    await ensureBuiltinAutomations(database.db, { id: ORG, createdBy: USER });
    const found = await createAutomationsStorage(
      database.db,
    ).findBuiltinTrigger(ORG, IMPLEMENTER_SYSTEM_KEY);
    return found!.triggerId;
  };

  /** A thread in `project`: a run `triggerId` started, or a person's chat. */
  const threadIn = async (project: string, triggerId?: string) => {
    const { id } = await new SqlThreadStorage(database.db).create({
      organization_id: ORG,
      title: "work",
      virtual_mcp_id: project,
      created_by: USER,
      ...(triggerId ? { trigger_id: triggerId } : {}),
    });
    return id;
  };

  it("knows a built-in's run from another automation's and from a chat", async () => {
    const automations = createAutomationsStorage(database.db);
    const automation = await automations.create({
      organization_id: ORG,
      name: "Made by someone",
      created_by: USER,
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_north",
    });
    const trigger = await automations.addTrigger({
      automation_id: automation.id,
      type: "cron",
      cron_expression: "0 0 * * *",
    });
    const run = await threadIn("vir_north", await implementerTrigger());

    expect(await taskBoard.isBuiltinRun(run, ORG)).toBe(true);
    expect(await taskBoard.isBuiltinRun(run, OTHER_ORG)).toBe(false);
    const others = [
      await threadIn("vir_north", trigger.id),
      await threadIn("vir_north"),
    ];
    for (const id of others) {
      expect(await taskBoard.isBuiltinRun(id, ORG)).toBe(false);
    }
  });

  it("releases its cards when the project is deleted", async () => {
    await insertProject("vir_doomed", ORG, null);
    const { item } = await TASK_BOARD_ITEM_CREATE.handler(
      { title: "orphan-to-be", virtualMcpId: "vir_doomed" },
      ctx(),
    );
    await virtualMcps.delete("vir_doomed");
    const reread = await taskBoard.getById(item.id, ORG);
    expect(reread?.virtualMcpId).toBeNull();
  });

  it("keeps a card's runs when the project they ran as is deleted, not its chats", async () => {
    await insertProject("vir_closing", ORG, null);
    const card = await cardIn("vir_closing");
    const trigger = await implementerTrigger();
    const run = await threadIn("vir_closing", trigger);
    const chat = await threadIn("vir_closing");
    const runOnNoCard = await threadIn("vir_closing", trigger);
    await taskBoard.linkThread(card.id, run, ORG);
    await taskBoard.linkThread(card.id, chat, ORG);

    await virtualMcps.delete("vir_closing");

    const left = await database.db
      .selectFrom("threads")
      .select(["id", "virtual_mcp_id"])
      .where("id", "in", [run, chat, runOnNoCard])
      .execute();
    expect(left).toEqual([{ id: run, virtual_mcp_id: getDecopilotId(ORG) }]);
  });
});

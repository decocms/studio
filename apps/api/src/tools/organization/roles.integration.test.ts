import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import { sql } from "kysely";
import { API_KEY_CREATE } from "../apiKeys/create";
import { AccessControl } from "../../core/access-control";
import { createBoundAuthClient } from "../../core/context-factory";
import { InvalidInputError } from "../../core/invalid-input-error";
import type {
  BetterAuthInstance,
  StudioContext,
} from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { OrganizationRoleStorage } from "../../storage/organization-roles";
import type { Permission } from "../../storage/types";
import {
  ORGANIZATION_ROLE_CREATE,
  ORGANIZATION_ROLE_GET,
  ORGANIZATION_ROLE_UPDATE,
} from "./roles";

/**
 * Custom role editing through the tools, against real Postgres and the real
 * bound auth client. None of these principals reach Better Auth: owner/admin
 * bypass, API keys and stored custom roles are decided in-process.
 */

const ORG_ID = "org_123";
const OTHER_ORG_ID = "org_456";

const CHANNELS_READ = [
  "CHANNELS_ACTION_LIST",
  "CHANNELS_CONNECTION_GET",
  "CHANNELS_CONNECTION_LIST",
  "CHANNELS_CONVERSATION_LIST",
  "CHANNELS_LABEL_LIST",
  "CHANNELS_MESSAGE_FEED",
  "CHANNELS_MESSAGE_LIST",
  "CHANNELS_MESSAGE_SEARCH",
];
const EXTRAS_START: Permission = { self: ["MONITORING_STATS"], conn_a: ["X"] };
const MEMBERS_MANAGE_ROLE = "people-ops";

type Caller = {
  userId: string;
  role: string;
  method: "session" | "mcpOAuth" | "apiKey" | "studioJwt";
  /** An API key's allowlist. */
  allowlist?: Permission;
  /** Tool names from an MCP OAuth token's `self:` scopes. */
  scopes?: string[];
};

const cliOwner: Caller = {
  userId: "user_1",
  role: "owner",
  method: "mcpOAuth",
};
const cliAdmin: Caller = {
  userId: "user_123",
  role: "admin",
  method: "mcpOAuth",
};
const member: Caller = { userId: "user_test", role: "user", method: "session" };
const peopleOps: Caller = {
  userId: "test_user",
  role: MEMBERS_MANAGE_ROLE,
  method: "session",
};
const ownerKey = (allowlist: Permission): Caller => ({
  userId: "user_1",
  role: "owner",
  method: "apiKey",
  allowlist,
});

describe("custom roles through the tools", () => {
  let database: StudioDatabase;
  let organizationRoles: OrganizationRoleStorage;
  /** `userId@organizationId` of each cached member role invalidated. */
  let invalidated: string[] = [];

  function makeCtx(toolName: string, caller: Caller): StudioContext {
    const boundAuth = createBoundAuthClient({
      auth: { api: {} } as unknown as BetterAuthInstance,
      db: database.db,
      authMethod: caller.method,
      headers: new Headers(),
      role: caller.role,
      permissions: caller.allowlist,
      userId: caller.userId,
      apiKeyId: caller.method === "apiKey" ? "key_1" : undefined,
      oauthToolScopes: caller.scopes ? new Set(caller.scopes) : undefined,
      organizationId: ORG_ID,
    });
    return {
      auth: {
        user: { id: caller.userId, role: caller.role },
        method: caller.method,
      },
      organization: { id: ORG_ID, slug: ORG_ID, name: ORG_ID },
      access: new AccessControl(
        caller.userId,
        toolName,
        boundAuth,
        caller.role,
        "self",
        undefined,
        ORG_ID,
      ),
      boundAuth,
      storage: { organizationRoles },
      invalidateMemberRole: (userId: string, organizationId: string) => {
        invalidated.push(`${userId}@${organizationId}`);
      },
    } as unknown as StudioContext;
  }

  const update = (
    input: Parameters<typeof ORGANIZATION_ROLE_UPDATE.handler>[0],
    caller: Caller,
  ) =>
    ORGANIZATION_ROLE_UPDATE.handler(
      ORGANIZATION_ROLE_UPDATE.inputSchema.parse(input),
      makeCtx("ORGANIZATION_ROLE_UPDATE", caller),
    );

  const create = (
    input: Parameters<typeof ORGANIZATION_ROLE_CREATE.handler>[0],
    caller: Caller,
  ) =>
    ORGANIZATION_ROLE_CREATE.handler(
      ORGANIZATION_ROLE_CREATE.inputSchema.parse(input),
      makeCtx("ORGANIZATION_ROLE_CREATE", caller),
    );

  const stored = async (organizationId = ORG_ID, role = "bot-extras") => {
    const row = await database.db
      .selectFrom("organizationRole")
      .select("permission")
      .where("organizationId", "=", organizationId)
      .where("role", "=", role)
      .executeTakeFirstOrThrow();
    return JSON.parse(row.permission) as Permission;
  };

  const setRole = async (
    organizationId: string,
    role: string,
    permission: Permission,
  ) => {
    await sql`
      DELETE FROM "organizationRole"
      WHERE "organizationId" = ${organizationId} AND role = ${role}
    `.execute(database.db);
    await sql`
      INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
      VALUES (${crypto.randomUUID()}, ${organizationId}, ${role},
        ${JSON.stringify(permission)}, ${new Date().toISOString()})
    `.execute(database.db);
  };

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    organizationRoles = new OrganizationRoleStorage(database.db);
  });

  beforeEach(async () => {
    invalidated = [];
    await sql`
      DELETE FROM "organizationRole"
      WHERE role NOT IN ('bot-extras', ${MEMBERS_MANAGE_ROLE})
    `.execute(database.db);
    await setRole(ORG_ID, "bot-extras", EXTRAS_START);
    await setRole(OTHER_ORG_ID, "bot-extras", EXTRAS_START);
    await setRole(ORG_ID, MEMBERS_MANAGE_ROLE, {
      self: [
        "ORGANIZATION_MEMBER_LIST",
        "ORGANIZATION_MEMBER_UPDATE_ROLE",
        "ORGANIZATION_ROLE_GET",
        "ORGANIZATION_ROLE_CREATE",
        "ORGANIZATION_ROLE_UPDATE",
      ],
    });
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("an owner on the CLI adds channel capabilities to a custom role", async () => {
    const { role } = await update(
      {
        role: "bot-extras",
        add_capabilities: ["channels:read", "channels:send"],
      },
      cliOwner,
    );
    const expected = {
      self: [
        ...CHANNELS_READ,
        "CHANNELS_ACTION_SEND",
        "MONITORING_STATS",
      ].sort(),
      conn_a: ["X"],
    };
    expect(await stored()).toEqual(expected);
    expect(role.permission).toEqual(expected);
    expect(role.capabilities).toEqual(
      expect.arrayContaining(["channels:read", "channels:send"]),
    );
    // Another organization's role of the same name is not touched.
    expect(await stored(OTHER_ORG_ID)).toEqual(EXTRAS_START);

    const read = await ORGANIZATION_ROLE_GET.handler(
      { role: "bot-extras" },
      makeCtx("ORGANIZATION_ROLE_GET", cliAdmin),
    );
    expect(read.role.permission).toEqual(expected);
  });

  it("adds and removes tools by name", async () => {
    await update(
      {
        role: "bot-extras",
        add_tools: { self: ["CHANNELS_ACTION_SEND"], conn_b: ["Y"] },
        remove_tools: { conn_a: ["X"] },
      },
      cliAdmin,
    );
    expect(await stored()).toEqual({
      self: ["CHANNELS_ACTION_SEND", "MONITORING_STATS"],
      conn_b: ["Y"],
    });
    await update(
      { role: "bot-extras", remove_capabilities: ["channels:send"] },
      cliAdmin,
    );
    expect((await stored()).self).toEqual(["MONITORING_STATS"]);
  });

  it("takes off a tool name Studio no longer has", async () => {
    await setRole(ORG_ID, "bot-extras", {
      self: ["MONITORING_STATS", "OLD_TOOL"],
    });
    const result = await update(
      { role: "bot-extras", remove_tools: { self: ["OLD_TOOL"] } },
      cliAdmin,
    );
    expect(await stored()).toEqual({ self: ["MONITORING_STATS"] });
    expect(result.removed_unknown_tools).toEqual([]);
  });

  it("drops tools Studio no longer has on any change and reports them", async () => {
    await setRole(ORG_ID, "bot-extras", {
      self: ["MONITORING_STATS", "OLD_TOOL"],
      conn_a: ["X"],
    });
    const result = await update(
      { role: "bot-extras", add_tools: { self: ["CHANNELS_ACTION_SEND"] } },
      cliAdmin,
    );
    expect(result.removed_unknown_tools).toEqual(["OLD_TOOL"]);
    expect(await stored()).toEqual({
      self: ["CHANNELS_ACTION_SEND", "MONITORING_STATS"],
      conn_a: ["X"],
    });
  });

  it("an API key can't grant more than its own allowlist", async () => {
    const key = ownerKey({
      self: ["ORGANIZATION_ROLE_UPDATE", ...CHANNELS_READ],
    });
    await expect(
      update({ role: "bot-extras", add_capabilities: ["channels:send"] }, key),
    ).rejects.toThrow("Insufficient privileges");
    expect(await stored()).toEqual(EXTRAS_START);

    await update(
      { role: "bot-extras", add_capabilities: ["channels:read"] },
      key,
    );
    expect((await stored()).self).toContain("CHANNELS_MESSAGE_LIST");
  });

  it("an API key needs the tool in its allowlist", async () => {
    await expect(
      update(
        { role: "bot-extras", add_capabilities: ["channels:read"] },
        ownerKey({ self: CHANNELS_READ }),
      ),
    ).rejects.toThrow("Access denied");
  });

  it("refuses anyone but an owner or admin, even with the tool granted", async () => {
    await expect(
      update(
        { role: "bot-extras", add_tools: { self: ["MONITORING_LOGS_LIST"] } },
        peopleOps,
      ),
    ).rejects.toThrow("Only an owner or admin");
    await expect(
      update(
        { role: "bot-extras", add_tools: { self: ["MONITORING_LOGS_LIST"] } },
        { ...ownerKey({ "*": ["*"] }), role: "user", userId: "user_test" },
      ),
    ).rejects.toThrow("Only an owner or admin");
    await expect(
      update(
        { role: "bot-extras", add_tools: { self: ["MONITORING_LOGS_LIST"] } },
        member,
      ),
    ).rejects.toThrow("Access denied");
    expect(await stored()).toEqual(EXTRAS_START);
  });

  it("refuses built-in roles, unknown roles, capabilities and tools", async () => {
    await expect(
      update({ role: "admin", add_capabilities: ["channels:read"] }, cliOwner),
    ).rejects.toThrow("built-in role");
    // `bot` is static even with a leftover row; its extras role is not.
    await setRole(ORG_ID, "bot", EXTRAS_START);
    await expect(
      update({ role: "bot", add_capabilities: ["channels:read"] }, cliOwner),
    ).rejects.toThrow("built-in role");
    await expect(
      ORGANIZATION_ROLE_GET.handler(
        { role: "bot" },
        makeCtx("ORGANIZATION_ROLE_GET", cliOwner),
      ),
    ).rejects.toThrow("built-in role");
    await expect(
      update(
        { role: "missing", add_capabilities: ["channels:read"] },
        cliOwner,
      ),
    ).rejects.toThrow('Role "missing" not found');
    await expect(
      update(
        { role: "bot-extras", add_capabilities: ["channels:everything"] },
        cliOwner,
      ),
    ).rejects.toThrow("Unknown capability");
    await expect(
      update(
        { role: "bot-extras", add_tools: { self: ["NOT_A_TOOL"] } },
        cliOwner,
      ),
    ).rejects.toThrow("Unknown Studio tool");
    await expect(
      update(
        {
          role: "bot-extras",
          add_tools: { self: ["CHANNELS_ACTION_SEND"] },
          remove_capabilities: ["channels:send"],
        },
        cliOwner,
      ),
    ).rejects.toThrow("Both added and removed");
    expect(await stored()).toEqual(EXTRAS_START);
  });

  it("an owner's scoped OAuth token grants only tools within its scopes", async () => {
    const scopedOwner: Caller = {
      ...cliOwner,
      scopes: ["ORGANIZATION_ROLE_UPDATE", "CHANNELS_ACTION_SEND"],
    };
    await expect(
      update(
        { role: "bot-extras", add_capabilities: ["channels:read"] },
        scopedOwner,
      ),
    ).rejects.toThrow("Insufficient privileges");
    await expect(
      update({ role: "bot-extras", add_tools: { conn_b: ["Y"] } }, scopedOwner),
    ).rejects.toThrow("Insufficient privileges");
    expect(await stored()).toEqual(EXTRAS_START);

    await update(
      { role: "bot-extras", add_tools: { self: ["CHANNELS_ACTION_SEND"] } },
      scopedOwner,
    );
    expect((await stored()).self).toEqual([
      "CHANNELS_ACTION_SEND",
      "MONITORING_STATS",
    ]);
  });

  it("an owner's scoped OAuth token can't mint an API key beyond its scopes", async () => {
    await expect(
      API_KEY_CREATE.handler(
        { name: "k", permissions: { self: ["MONITORING_LOGS_LIST"] } },
        makeCtx("API_KEY_CREATE", {
          ...cliOwner,
          scopes: ["API_KEY_CREATE", "MONITORING_STATS"],
        }),
      ),
    ).rejects.toThrow("Insufficient privileges");
  });

  it("refuses a Studio JWT", async () => {
    await expect(
      update(
        { role: "bot-extras", add_tools: { self: ["MONITORING_LOGS_LIST"] } },
        { ...cliOwner, method: "studioJwt" },
      ),
    ).rejects.toThrow("Studio-issued connection token");
    expect(await stored()).toEqual(EXTRAS_START);
  });

  it("refuses to take a tool off a connection the role grants whole", async () => {
    await setRole(ORG_ID, "bot-extras", {
      conn_a: ["X"],
      connections: ["conn_a"],
    });
    await expect(
      update({ role: "bot-extras", remove_tools: { conn_a: ["X"] } }, cliOwner),
    ).rejects.toThrow("grants every tool");
    expect(await stored()).toEqual({ conn_a: ["X"], connections: ["conn_a"] });
  });

  it("keeps empty project and model scopes", async () => {
    await setRole(ORG_ID, "bot-extras", {
      self: ["MONITORING_STATS"],
      projects: [],
      models: [],
    });
    await update(
      { role: "bot-extras", remove_tools: { self: ["MONITORING_STATS"] } },
      cliOwner,
    );
    expect(await stored()).toEqual({ projects: [], models: [] });
  });

  it("writes the permission before and after to the audit log", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      await update(
        { role: "bot-extras", add_tools: { self: ["CHANNELS_ACTION_SEND"] } },
        cliOwner,
      );
      const entry = info.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('"organization_role_updated"'))
        .map((line) => JSON.parse(line))[0];
      expect(entry).toMatchObject({
        role: "bot-extras",
        permission_before: EXTRAS_START,
        permission_after: {
          self: ["CHANNELS_ACTION_SEND", "MONITORING_STATS"],
          conn_a: ["X"],
        },
      });
    } finally {
      info.mockRestore();
    }
  });

  it("rejects wildcards, denials and an empty change in the input", () => {
    const parse = (input: unknown) =>
      ORGANIZATION_ROLE_UPDATE.inputSchema.safeParse(input).success;
    expect(parse({ role: "bot-extras", add_tools: { self: ["*"] } })).toBe(
      false,
    );
    expect(parse({ role: "bot-extras", add_tools: { self: ["!X"] } })).toBe(
      false,
    );
    expect(parse({ role: "bot-extras", add_tools: { "*": ["X"] } })).toBe(
      false,
    );
    expect(parse({ role: "bot-extras" })).toBe(false);
    expect(
      parse({ role: "bot-extras", add_capabilities: ["channels:read"] }),
    ).toBe(true);
  });
  // Settings → Roles saves whole maps with resources Better Auth's own
  // create-role/update-role refuse: connections, `models`, `projects`.
  const FULL_MAP: Permission = {
    self: ["CHANNELS_MESSAGE_LIST", "MONITORING_STATS"],
    conn_a: ["*"],
    models: ["*:*"],
    projects: [],
    connections: ["*", "!conn_b"],
  };

  it("an owner creates a role with connection, model and project scopes", async () => {
    const { role } = await create(
      { role: "  Support-Agents ", permission: FULL_MAP },
      cliOwner,
    );
    expect(role.role).toBe("support-agents");
    expect(await stored(ORG_ID, "support-agents")).toEqual(FULL_MAP);
    await expect(
      create({ role: "support-agents", permission: {} }, cliAdmin),
    ).rejects.toThrow('A role named "support-agents" already exists');
  });

  it("creates only as an owner or admin, never a built-in name, within the caller's grants", async () => {
    await expect(
      create({ role: "user", permission: {} }, cliOwner),
    ).rejects.toThrow("built-in role name");
    await expect(
      create({ role: "bot", permission: {} }, cliOwner),
    ).rejects.toThrow("built-in role name");
    await expect(
      create({ role: "ops", permission: {} }, peopleOps),
    ).rejects.toThrow("Only an owner or admin");
    await expect(
      create(
        { role: "ops", permission: {} },
        { ...cliOwner, method: "studioJwt" },
      ),
    ).rejects.toThrow("Studio-issued connection token");
    await expect(
      create({ role: "ops", permission: { self: ["NOT_A_TOOL"] } }, cliOwner),
    ).rejects.toThrow("Unknown Studio tool");
    const key = ownerKey({
      self: ["ORGANIZATION_ROLE_CREATE", ...CHANNELS_READ],
    });
    await expect(
      create({ role: "ops", permission: { conn_a: ["X"] } }, key),
    ).rejects.toThrow("Insufficient privileges");
    // A denial grants nothing, so it needs no grant.
    await create(
      {
        role: "ops",
        permission: { self: ["CHANNELS_MESSAGE_LIST", "!CHANNELS_LABEL_LIST"] },
      },
      key,
    );
    expect(await stored(ORG_ID, "ops")).toEqual({
      self: ["CHANNELS_MESSAGE_LIST", "!CHANNELS_LABEL_LIST"],
    });
  });

  it("lets a key with a wildcard and denials grant the same, never the bare wildcard", async () => {
    const key = ownerKey({ self: ["*", "!API_KEY_CREATE"] });
    await expect(
      create({ role: "ops", permission: { self: ["*"] } }, key),
    ).rejects.toThrow("Insufficient privileges");
    await create(
      {
        role: "ops",
        permission: { self: ["*", "!API_KEY_CREATE", "!CHANNELS_LABEL_LIST"] },
      },
      key,
    );
    expect(await stored(ORG_ID, "ops")).toEqual({
      self: ["*", "!API_KEY_CREATE", "!CHANNELS_LABEL_LIST"],
    });
  });

  it("rejects resource names outside letters, digits, hyphens and underscores", () => {
    const parse = (permission: unknown) =>
      ORGANIZATION_ROLE_CREATE.inputSchema.safeParse({ role: "r", permission })
        .success;
    expect(parse({ "*": ["X"] })).toBe(false);
    expect(parse({ "conn a": ["X"] })).toBe(false);
    expect(parse({ conn_a: [""] })).toBe(false);
    expect(parse(FULL_MAP)).toBe(true);
  });

  it("replaces a role's whole permission map", async () => {
    await setRole(ORG_ID, "support", {
      self: ["MONITORING_STATS", "OLD_TOOL", "!OLD_DENIED"],
    });
    const { role, removed_unknown_tools } = await update(
      {
        role: "support",
        permission: {
          ...FULL_MAP,
          self: [...(FULL_MAP.self ?? []), "OLD_TOOL", "!OLD_DENIED"],
        },
      },
      cliOwner,
    );
    // Tools already on the role that Studio no longer has are dropped and
    // reported instead of blocking the save.
    expect(removed_unknown_tools).toEqual(["OLD_TOOL", "!OLD_DENIED"]);
    expect(role.permission).toEqual(FULL_MAP);
    expect(await stored(ORG_ID, "support")).toEqual(FULL_MAP);

    // A role left with only stale tools loses its self list.
    await setRole(ORG_ID, "support", { self: ["OLD_TOOL"], models: ["*:*"] });
    const onlyStale = await update(
      { role: "support", permission: { self: ["OLD_TOOL"], models: ["*:*"] } },
      cliOwner,
    );
    expect(onlyStale.removed_unknown_tools).toEqual(["OLD_TOOL"]);
    expect(await stored(ORG_ID, "support")).toEqual({ models: ["*:*"] });

    // An unknown tool the role didn't hold is refused, and nothing changes.
    await setRole(ORG_ID, "support", { self: ["OLD_TOOL"] });
    await expect(
      update(
        { role: "support", permission: { self: ["OLD_TOOL", "NEW_UNKNOWN"] } },
        cliOwner,
      ),
    ).rejects.toThrow("Unknown Studio tool: NEW_UNKNOWN.");
    // The REST route answers 400 for it, not 500.
    await expect(
      update(
        { role: "support", permission: { self: ["NEW_UNKNOWN"] } },
        cliOwner,
      ),
    ).rejects.toBeInstanceOf(InvalidInputError);
    expect(await stored(ORG_ID, "support")).toEqual({ self: ["OLD_TOOL"] });
    expect(
      ORGANIZATION_ROLE_UPDATE.inputSchema.safeParse({
        role: "support",
        permission: {},
        add_capabilities: ["channels:read"],
      }).success,
    ).toBe(false);
  });

  it("saves the resource keys stored roles use, empty lists included", async () => {
    // Virtual MCP ids, org-prefixed connection ids and Better Auth's own
    // statements sit next to `conn_…` keys in stored roles; only `self`
    // names are checked against Studio's tools.
    const shapes: Permission = {
      self: ["*", "!API_KEY_CREATE"],
      conn_a: ["*"],
      vir_example: ["*"],
      org_example_self: ["*"],
      "org_example_community-registry": ["SOME_TOOL"],
      organization: [],
      member: [],
      invitation: [],
      team: [],
      ac: ["read"],
      connections: ["*"],
      projects: ["*"],
      models: ["*:*"],
    };
    await create({ role: "legacy", permission: shapes }, cliOwner);
    expect(await stored(ORG_ID, "legacy")).toEqual(shapes);
    const { role, removed_unknown_tools } = await update(
      { role: "legacy", permission: shapes },
      cliAdmin,
    );
    expect(removed_unknown_tools).toEqual([]);
    expect(role.permission).toEqual(shapes);
    expect(await stored(ORG_ID, "legacy")).toEqual(shapes);
  });

  it("edits a bot-extras role stored as an empty map", async () => {
    await setRole(ORG_ID, "bot-extras", {});
    expect(
      (
        await ORGANIZATION_ROLE_GET.handler(
          { role: "bot-extras" },
          makeCtx("ORGANIZATION_ROLE_GET", cliOwner),
        )
      ).role.permission,
    ).toEqual({});
    await update(
      { role: "bot-extras", add_tools: { self: ["MONITORING_STATS"] } },
      cliOwner,
    );
    expect(await stored()).toEqual({ self: ["MONITORING_STATS"] });
    await update({ role: "bot-extras", permission: {} }, cliOwner);
    expect(await stored()).toEqual({});
    await expect(
      create({ role: "bot-extras", permission: {} }, cliOwner),
    ).rejects.toThrow("already exists");
  });

  it("renames a role and the members holding it", async () => {
    await setRole(ORG_ID, "support", { self: ["MONITORING_STATS"] });
    const now = new Date().toISOString();
    for (const [id, userId, role] of [
      ["m_1", "user_test", "support"],
      ["m_2", "test_user", "support,billing"],
      ["m_3", "user_123", "supporters"],
    ]) {
      await sql`
        INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
        VALUES (${id}, ${userId}, ${ORG_ID}, ${role}, ${now})
        ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role
      `.execute(database.db);
    }
    await sql`
      INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId", "createdAt")
      VALUES
        ('inv_pending', ${ORG_ID}, 'pending@example.com', 'support', 'pending', ${now}, 'user_1', ${now}),
        ('inv_accepted', ${ORG_ID}, 'accepted@example.com', 'support', 'accepted', ${now}, 'user_1', ${now}),
        ('inv_other_org', ${OTHER_ORG_ID}, 'other@example.com', 'support', 'pending', ${now}, 'user_1', ${now})
    `.execute(database.db);
    await database.db
      .insertInto("organization_invite_links")
      .values(
        ["oil_support", "oil_other_org"].map((id) => ({
          id,
          organization_id: id === "oil_support" ? ORG_ID : OTHER_ORG_ID,
          token_hash: `hash_${id}`,
          role: "support",
          redirect_path: null,
          created_by: null,
          expires_at: new Date(Date.now() + 86_400_000),
        })),
      )
      .execute();
    try {
      const { role } = await update(
        { role: "support", rename_to: "Help-Desk" },
        cliAdmin,
      );
      expect(role.role).toBe("help-desk");
      expect(await stored(ORG_ID, "help-desk")).toEqual({
        self: ["MONITORING_STATS"],
      });
      const members = await database.db
        .selectFrom("member")
        .select(["id", "role"])
        .where("id", "in", ["m_1", "m_2", "m_3"])
        .orderBy("id")
        .execute();
      expect(members).toEqual([
        { id: "m_1", role: "help-desk" },
        { id: "m_2", role: "help-desk,billing" },
        { id: "m_3", role: "supporters" },
      ]);
      // Renamed members' cached roles go; m_3 never held the role.
      expect(invalidated.sort()).toEqual(
        [`test_user@${ORG_ID}`, `user_test@${ORG_ID}`].sort(),
      );
      // Pending invitations and invite links follow the rename; an accepted
      // invitation and other organizations keep their role.
      const { rows: invitations } = await sql<{ id: string; role: string }>`
        SELECT id, role FROM invitation
        WHERE id IN ('inv_pending', 'inv_accepted', 'inv_other_org')
        ORDER BY id
      `.execute(database.db);
      expect(invitations).toEqual([
        { id: "inv_accepted", role: "support" },
        { id: "inv_other_org", role: "support" },
        { id: "inv_pending", role: "help-desk" },
      ]);
      const links = await database.db
        .selectFrom("organization_invite_links")
        .select(["id", "role"])
        .where("id", "in", ["oil_support", "oil_other_org"])
        .orderBy("id")
        .execute();
      expect(links).toEqual([
        { id: "oil_other_org", role: "support" },
        { id: "oil_support", role: "help-desk" },
      ]);

      await expect(
        update({ role: "help-desk", rename_to: MEMBERS_MANAGE_ROLE }, cliOwner),
      ).rejects.toThrow("already exists");
      await expect(
        update({ role: "help-desk", rename_to: "admin" }, cliOwner),
      ).rejects.toThrow("built-in role name");
      await expect(
        update({ role: "bot-extras", rename_to: "bot-more" }, cliOwner),
      ).rejects.toThrow("can't be renamed");
    } finally {
      await sql`DELETE FROM "member" WHERE id IN ('m_1', 'm_2', 'm_3')`.execute(
        database.db,
      );
      await sql`
        DELETE FROM invitation
        WHERE id IN ('inv_pending', 'inv_accepted', 'inv_other_org')
      `.execute(database.db);
      await sql`
        DELETE FROM organization_invite_links
        WHERE id IN ('oil_support', 'oil_other_org')
      `.execute(database.db);
    }
  });

  it("refuses to rename a role onto a name a member already holds", async () => {
    await setRole(ORG_ID, "support", { self: ["MONITORING_STATS"] });
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('m_ghost', 'user_test', ${ORG_ID}, 'user,ghost', ${new Date().toISOString()})
      ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role
    `.execute(database.db);
    try {
      await expect(
        update({ role: "support", rename_to: "ghost" }, cliOwner),
      ).rejects.toThrow("still held");
      expect(await stored(ORG_ID, "support")).toEqual({
        self: ["MONITORING_STATS"],
      });
    } finally {
      await sql`DELETE FROM "member" WHERE id = 'm_ghost'`.execute(database.db);
    }
  });

  it("accepts only one lower-case role name on create and rename", () => {
    const createName = (role: string) =>
      ORGANIZATION_ROLE_CREATE.inputSchema.safeParse({ role, permission: {} });
    const renameTo = (rename_to: string) =>
      ORGANIZATION_ROLE_UPDATE.inputSchema.safeParse({
        role: "support",
        rename_to,
      }).success;
    for (const name of [
      "x,owner",
      "support,admin",
      "constructor",
      "__proto__",
      "support agents",
      "-support",
      "suporte técnico",
      "a".repeat(101),
    ]) {
      expect(createName(name).success).toBe(false);
      expect(renameTo(name)).toBe(false);
    }
    // Upper case and surrounding spaces are normalized, not refused.
    expect(createName("  Support-Agents ").data?.role).toBe("support-agents");
    expect(createName("TIER_2").data?.role).toBe("tier_2");
    expect(renameTo("Help-Desk")).toBe(true);
    // An existing role's name may predate the pattern, but never names
    // several roles or an Object.prototype member.
    const existing = (role: string) =>
      ORGANIZATION_ROLE_GET.inputSchema.safeParse({ role }).success;
    expect(existing("x,owner")).toBe(false);
    expect(existing("constructor")).toBe(false);
    expect(existing("Legacy Name")).toBe(true);
  });

  it("never grants Better Auth org actions beyond the caller's built-in role", async () => {
    for (const caller of [cliAdmin, cliOwner]) {
      await expect(
        create(
          { role: "org-deleters", permission: { organization: ["delete"] } },
          caller,
        ),
      ).rejects.toThrow("organization:delete");
      await expect(
        create(
          { role: "org-deleters", permission: { organization: ["*"] } },
          caller,
        ),
      ).rejects.toThrow("organization:*");
    }
    await setRole(ORG_ID, "support", { self: ["MONITORING_STATS"] });
    await expect(
      update(
        {
          role: "support",
          permission: { self: ["MONITORING_STATS"], organization: ["delete"] },
        },
        cliAdmin,
      ),
    ).rejects.toThrow("organization:delete");
    expect(await stored(ORG_ID, "support")).toEqual({
      self: ["MONITORING_STATS"],
    });
    // A custom role the caller also holds doesn't widen what they can grant.
    await expect(
      create(
        { role: "org-deleters", permission: { organization: ["delete"] } },
        { ...cliAdmin, role: `admin,${MEMBERS_MANAGE_ROLE}` },
      ),
    ).rejects.toThrow("organization:delete");

    // What the built-in admin statement holds can still be granted.
    const orgManagers: Permission = {
      organization: ["update"],
      member: ["create", "update", "delete"],
      invitation: ["create", "cancel"],
      ac: ["read"],
    };
    await create({ role: "org-managers", permission: orgManagers }, cliAdmin);
    expect(await stored(ORG_ID, "org-managers")).toEqual(orgManagers);
  });
});

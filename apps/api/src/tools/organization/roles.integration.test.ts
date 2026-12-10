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
import { ORGANIZATION_ROLE_GET, ORGANIZATION_ROLE_UPDATE } from "./roles";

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
    } as unknown as StudioContext;
  }

  const update = (
    input: Parameters<typeof ORGANIZATION_ROLE_UPDATE.handler>[0],
    caller: Caller,
  ) =>
    ORGANIZATION_ROLE_UPDATE.handler(
      input,
      makeCtx("ORGANIZATION_ROLE_UPDATE", caller),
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
    await setRole(ORG_ID, "bot-extras", EXTRAS_START);
    await setRole(OTHER_ORG_ID, "bot-extras", EXTRAS_START);
    await setRole(ORG_ID, MEMBERS_MANAGE_ROLE, {
      self: [
        "ORGANIZATION_MEMBER_LIST",
        "ORGANIZATION_MEMBER_UPDATE_ROLE",
        "ORGANIZATION_ROLE_GET",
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
    await update(
      { role: "bot-extras", remove_tools: { self: ["OLD_TOOL"] } },
      cliAdmin,
    );
    expect(await stored()).toEqual({ self: ["MONITORING_STATS"] });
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
});

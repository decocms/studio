import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  getCachedBuiltinRoleStatements,
  resolveBuiltinRolePermission,
} from "../../auth/builtin-role-permission";
import { AccessControl } from "../../core/access-control";
import type { BoundAuthClient, StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { ChannelsStorage } from "../../storage/channels";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import type { Permission } from "../../storage/types";
import {
  CHANNELS_CONVERSATION_DISPATCHER_SET,
  CHANNELS_CONVERSATION_LIST,
} from "./index";

const ORG_ID = "org_123";
const OTHER_ORG = "org_456";
const USER_ID = "user_1";

describe("CHANNELS_CONVERSATION_DISPATCHER_SET", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let organizationSettings: OrganizationSettingsStorage;
  let mine: string;
  let theirs: string;

  /** A member of `org` with a built-in role, as access control sees them. */
  function asMember(toolName: string, role: string, org = ORG_ID) {
    const boundAuth = {
      isApiKeyPrincipal: false,
      hasPermission: async (requested: Permission) =>
        resolveBuiltinRolePermission(
          role,
          requested,
          getCachedBuiltinRoleStatements(),
        ) === "grant",
    } as unknown as BoundAuthClient;
    return {
      auth: { user: { id: USER_ID, role } },
      organization: { id: org, slug: org, name: org },
      access: new AccessControl(
        USER_ID,
        toolName,
        boundAuth,
        role,
        "self",
        undefined,
        org,
      ),
      boundAuth,
      storage: { channels, organizationSettings },
    } as unknown as StudioContext;
  }

  const set = (enabled: boolean, role = "owner", connectionId = mine) =>
    CHANNELS_CONVERSATION_DISPATCHER_SET.handler(
      { connection_id: connectionId, conversation_id: "group-1", enabled },
      asMember("CHANNELS_CONVERSATION_DISPATCHER_SET", role),
    );

  const listed = async () =>
    (
      await CHANNELS_CONVERSATION_LIST.handler(
        { connection_id: mine, limit: 10 },
        asMember("CHANNELS_CONVERSATION_LIST", "owner"),
      )
    ).conversations.map((c) => [c.id, c.dispatcher_enabled]);

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    channels = new ChannelsStorage(database.db);
    organizationSettings = new OrganizationSettingsStorage(database.db);
    for (const org of [ORG_ID, OTHER_ORG]) {
      await organizationSettings.upsert(org, {
        flags: { channels_enabled: true },
      });
    }
    const connect = async (org: string) => {
      const created = await channels.createConnection({
        organizationId: org,
        source: "whatsapp",
        externalId: org === ORG_ID ? "+5500000009101" : "+5500000009102",
      });
      if (!created) throw new Error("connection not created");
      await channels.ingest(org, created.connection.id, [
        {
          type: "conversation.upsert",
          conversation: { id: "group-1", kind: "group" },
        },
      ]);
      return created.connection.id;
    };
    mine = await connect(ORG_ID);
    theirs = await connect(OTHER_ORG);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("turns a conversation's dispatcher on and off, as the list shows", async () => {
    expect(await listed()).toEqual([["group-1", false]]);
    expect(await set(true)).toEqual({ dispatcher_enabled: true });
    expect(await listed()).toEqual([["group-1", true]]);
    expect(await set(true)).toEqual({ dispatcher_enabled: true });
    expect(await set(false)).toEqual({ dispatcher_enabled: false });
    expect(await listed()).toEqual([["group-1", false]]);
  });

  it("refuses a member without channels:manage", async () => {
    await expect(set(true, "user")).rejects.toThrow(
      "Access denied to: CHANNELS_CONVERSATION_DISPATCHER_SET",
    );
    expect(await listed()).toEqual([["group-1", false]]);
  });

  it("refuses another organization's conversation", async () => {
    await expect(set(true, "owner", theirs)).rejects.toThrow(
      "Conversation not found",
    );
    const row = await database.db
      .selectFrom("channels.conversations")
      .select("dispatcher_enabled")
      .where("connection_id", "=", theirs)
      .executeTakeFirstOrThrow();
    expect(row.dispatcher_enabled).toBe(false);
  });
});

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
  CHANNELS_CONNECTION_POLICY_GET,
  CHANNELS_CONNECTION_POLICY_SET,
} from "./index";
import type { ChannelPolicy } from "./policy";

const ORG_ID = "org_123";
const OTHER_ORG = "org_456";
const USER_ID = "user_1";

describe("the connection policy tools", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let organizationSettings: OrganizationSettingsStorage;
  let mine: string;
  let theirs: string;

  function asMember(toolName: string, role: string) {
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
      organization: { id: ORG_ID, slug: ORG_ID, name: ORG_ID },
      access: new AccessControl(
        USER_ID,
        toolName,
        boundAuth,
        role,
        "self",
        undefined,
        ORG_ID,
      ),
      boundAuth,
      storage: { channels, organizationSettings },
    } as unknown as StudioContext;
  }

  const set = (policy: ChannelPolicy | null, id = mine, role = "owner") =>
    CHANNELS_CONNECTION_POLICY_SET.handler(
      { id, policy },
      asMember("CHANNELS_CONNECTION_POLICY_SET", role),
    );
  const get = (id = mine) =>
    CHANNELS_CONNECTION_POLICY_GET.handler(
      { id },
      asMember("CHANNELS_CONNECTION_POLICY_GET", "owner"),
    );

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    channels = new ChannelsStorage(database.db);
    organizationSettings = new OrganizationSettingsStorage(database.db);
    const connect = async (org: string) => {
      await organizationSettings.upsert(org, {
        flags: { channels_enabled: true },
      });
      const created = await channels.createConnection({
        organizationId: org,
        source: "chat",
        externalId: `bot-of-${org}`,
      });
      if (!created) throw new Error("connection not created");
      return created.connection.id;
    };
    mine = await connect(ORG_ID);
    theirs = await connect(OTHER_ORG);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("reads back the policy that was set, and an empty one after null", async () => {
    expect(await get()).toEqual({ policy: {} });

    const policy = {
      allow: { email_domains: ["example.com"], scope: "author" as const },
      block: { emails: ["someone@example.com"] },
    };
    expect(await set(policy)).toEqual({ policy });
    expect(await get()).toEqual({ policy });

    expect(await set(null)).toEqual({ policy: {} });
    expect(await get()).toEqual({ policy: {} });
  });

  it("refuses a member without channels:manage, and another organization's connection", async () => {
    const policy = { addressed_only: true };
    await expect(set(policy, mine, "user")).rejects.toThrow(
      "Access denied to: CHANNELS_CONNECTION_POLICY_SET",
    );
    await expect(set(policy, theirs)).rejects.toThrow();
    expect((await channels.connectionPolicy(theirs))?.policy).toBeNull();
  });
});
